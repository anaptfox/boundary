use std::{
    fmt,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use super::{
    Installation, InstallationAvailability, InstallationCatalog, InstalledInteraction,
    InteractionMode, PinnedInstallation, ProjectedInteraction, Projection,
};

mod caller;
mod coordination;
mod description;
mod manifest;
mod outcome;
mod prepared;
pub(super) use prepared::PreparedSlot;
mod resolve;
mod restriction;
mod revocation;
mod seam_hooks;
mod unrealized;

use resolve::{
    actual_catalog, actual_program, artifact_report, resolve_interactions,
    revoked_installation_report,
};

pub(crate) use caller::PortableInvocationOutcome;
pub use caller::{
    Admission, AdmissionDecision, AdmissionRequest, AdmitAll, Caller, CallerError, RequestError,
    admit_all,
};
pub use coordination::{
    CoordinatedInvocation, CoordinationError, CoordinationFuture, InvocationContinuation,
    InvocationCoordinator, coordinate_binding,
};
pub use description::{
    BindingDescription, BindingDescriptionError, DescribedBindingInteraction, describe_binding,
};
pub use manifest::{BindingManifest, BoundInteraction, BoundRequest};
pub use outcome::{InvocationCertainty, InvocationResultKind};
pub use restriction::{RestrictedAdmission, restrict_binding, restrict_binding_with_revocation};
pub use revocation::{BindingRevocation, FallibleBindingRevocation, bind_with_revocation};
pub use seam_hooks::{audit_binding, tap_binding};
pub use unrealized::{UnrealizedIssue, UnrealizedReason, UnrealizedReport};

/// Atomic binding result: a complete caller capability or durable unrealized data.
pub enum BindResult<C: Sync + ?Sized, A> {
    /// Every selected alias and mode is pinned to one live installation.
    Bound(Box<Bound<C, A>>),
    /// At least one selection could not be realized; nothing is callable.
    Unrealized(UnrealizedReport),
}

/// One binding together with the host-only authority that controls it.
pub struct Bound<C: Sync + ?Sized, A> {
    /// Revocation-free execution and artifact view.
    pub binding: Binding<C, A>,
    /// Host-held lifecycle authority. Do not pass this to execution adapters.
    pub controller: BindingController,
}

/// Complete live binding. It never owns invocation context.
pub struct Binding<C: Sync + ?Sized, A> {
    pub(super) manifest: BindingManifest,
    pub(super) installation: Arc<PinnedInstallation<C>>,
    pub(super) admission: Arc<A>,
    revoked: Arc<AtomicBool>,
    ancestors: Vec<Arc<AtomicBool>>,
    revocation_checks: Vec<Arc<dyn BindingRevocation<C>>>,
    coordinators: Vec<Arc<dyn InvocationCoordinator<C>>>,
    seam: seam_hooks::SeamHooks<C>,
}

impl<C: Sync + ?Sized, A> Binding<C, A> {
    /// Returns the data-only exact binding manifest.
    #[must_use]
    pub const fn manifest(&self) -> &BindingManifest {
        &self.manifest
    }

    /// Borrows a stateless caller. Context is supplied only to each invocation.
    #[must_use]
    pub const fn caller(&self) -> Caller<'_, C, A> {
        Caller { binding: self }
    }

    pub(crate) fn is_revoked(&self) -> bool {
        self.revoked.load(Ordering::Acquire)
            || self
                .ancestors
                .iter()
                .any(|state| state.load(Ordering::Acquire))
            || self.installation.is_revoked()
    }
}

impl<C: Sync + ?Sized + 'static, A> Binding<C, A> {
    pub(crate) fn is_revoked_for(&self, context: &C) -> bool {
        self.is_revoked()
            || self
                .revocation_checks
                .iter()
                .any(|check| revocation::eval_revocation(check.as_ref(), context))
    }
}

impl<C: Sync + ?Sized, A> fmt::Debug for Binding<C, A> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Binding")
            .field("manifest", &self.manifest)
            .finish_non_exhaustive()
    }
}

/// Host-held authority for one binding's lifecycle.
pub struct BindingController {
    revoked: Arc<AtomicBool>,
}

impl BindingController {
    /// Returns whether this binding has been revoked.
    #[must_use]
    pub fn revoked(&self) -> bool {
        self.revoked.load(Ordering::Acquire)
    }

    /// Revokes this binding without revoking its installation.
    ///
    /// Returns `true` only for the transition from live to revoked.
    #[must_use]
    pub fn revoke(&self) -> bool {
        !self.revoked.swap(true, Ordering::AcqRel)
    }
}

impl fmt::Debug for BindingController {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("BindingController")
            .field("revoked", &self.revoked())
            .finish_non_exhaustive()
    }
}

/// Tries to realize an entire durable projection against one installation.
///
/// The returned value is never partially callable. Admission is retained only
/// when every selected interaction and mode is available with exact identity.
#[must_use]
pub fn bind<C, A>(
    projection: &Projection,
    installation: &Installation<C>,
    admission: A,
) -> BindResult<C, A>
where
    C: Sync + ?Sized + 'static,
    A: Admission<C>,
{
    bind_with_checks(projection, installation, admission, Vec::new())
}

pub(super) fn bind_with_checks<C, A>(
    projection: &Projection,
    installation: &Installation<C>,
    admission: A,
    revocation_checks: Vec<Arc<dyn BindingRevocation<C>>>,
) -> BindResult<C, A>
where
    C: Sync + ?Sized + 'static,
    A: Admission<C>,
{
    if installation.is_revoked() {
        return BindResult::Unrealized(revoked_installation_report(projection, installation));
    }
    let manifest = if let Some(prepared) = installation.prepared.get(projection) {
        prepared
    } else {
        let projection_manifest = projection.manifest();
        let installation_manifest = installation.manifest();
        let (interactions, issues) = resolve_interactions(projection, installation);
        if !issues.is_empty() {
            return BindResult::Unrealized(UnrealizedReport::new(
                projection_manifest.clone(),
                installation_manifest.installation_id().clone(),
                issues,
            ));
        }

        let actual_program = match actual_program(projection, installation) {
            Ok(program) => program,
            Err(message) => {
                return BindResult::Unrealized(artifact_report(projection, installation, message));
            }
        };
        let actual_catalog = match actual_catalog(projection, installation, &actual_program) {
            Ok(catalog) => catalog,
            Err(message) => {
                return BindResult::Unrealized(artifact_report(projection, installation, message));
            }
        };
        let manifest = match BindingManifest::new(
            projection_manifest.projection_digest().clone(),
            installation_manifest.installation_id().clone(),
            installation_manifest.installation_digest().clone(),
            projection_manifest.program().clone(),
            actual_program,
            actual_catalog,
            interactions,
        ) {
            Ok(manifest) => manifest,
            Err(error) => {
                return BindResult::Unrealized(artifact_report(
                    projection,
                    installation,
                    error.to_string(),
                ));
            }
        };
        installation.prepared.remember(projection, &manifest);
        manifest
    };
    if installation.is_revoked() {
        return BindResult::Unrealized(revoked_installation_report(projection, installation));
    }
    let seam = seam_hooks::SeamHooks::new(&manifest);
    finish_binding(
        manifest,
        installation.pin(),
        Arc::new(admission),
        Vec::new(),
        Arc::new(AtomicBool::new(false)),
        revocation_checks,
        Vec::new(),
        seam,
    )
}

#[allow(clippy::too_many_arguments)]
fn finish_binding<C: Sync + ?Sized, A>(
    manifest: BindingManifest,
    installation: Arc<PinnedInstallation<C>>,
    admission: Arc<A>,
    ancestors: Vec<Arc<AtomicBool>>,
    revoked: Arc<AtomicBool>,
    revocation_checks: Vec<Arc<dyn BindingRevocation<C>>>,
    coordinators: Vec<Arc<dyn InvocationCoordinator<C>>>,
    seam: seam_hooks::SeamHooks<C>,
) -> BindResult<C, A> {
    BindResult::Bound(Box::new(Bound {
        binding: Binding {
            manifest,
            installation,
            admission,
            revoked: Arc::clone(&revoked),
            ancestors,
            revocation_checks,
            coordinators,
            seam,
        },
        controller: BindingController { revoked },
    }))
}
