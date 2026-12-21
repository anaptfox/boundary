//! Small native builders over the checked Projection, Installation, and Binding lifecycle.

use super::{
    Admission, AuditSink, BindResult, Binding, BindingController, Bound, CompiledInteraction,
    InstallError, InstallationContribution, InstallationController, InstallationId, MonotonicClock,
    ProjectError, ProjectedInteraction, Projection, ProjectionHandle, ProjectionModes, SeamTap,
    TrustTier, UnrealizedReport, bind, install, project, select,
};
use crate::Interaction;
use thiserror::Error;

/// A typed collection of audience selections that compiles to one Projection.
#[derive(Default)]
pub struct Module {
    selections: Vec<super::ProjectionSelection>,
}

impl Module {
    /// Starts an empty selection module.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            selections: Vec::new(),
        }
    }

    /// Adds one direct-only interaction under a caller-facing alias.
    ///
    /// # Errors
    /// Returns a projection error for an invalid alias.
    pub fn direct<O>(
        mut self,
        alias: impl Into<String>,
        interaction: &CompiledInteraction<O>,
    ) -> Result<Self, ProjectError>
    where
        O: Interaction,
    {
        self.selections
            .push(select(alias, interaction, ProjectionModes::Direct)?);
        Ok(self)
    }

    /// Adds one request-only interaction under a caller-facing alias.
    ///
    /// # Errors
    /// Returns a projection error for an invalid alias.
    pub fn request<O>(
        mut self,
        alias: impl Into<String>,
        interaction: &CompiledInteraction<O>,
    ) -> Result<Self, ProjectError>
    where
        O: Interaction,
    {
        self.selections
            .push(select(alias, interaction, ProjectionModes::Request)?);
        Ok(self)
    }

    /// Adds one interaction with independently selected direct and request modes.
    ///
    /// # Errors
    /// Returns a projection error for an invalid alias.
    pub fn both<O>(
        mut self,
        alias: impl Into<String>,
        interaction: &CompiledInteraction<O>,
    ) -> Result<Self, ProjectError>
    where
        O: Interaction,
    {
        self.selections.push(select(
            alias,
            interaction,
            ProjectionModes::DirectAndRequest,
        )?);
        Ok(self)
    }

    /// Finishes the immutable, data-only Projection.
    ///
    /// # Errors
    /// Returns a projection error for conflicting or invalid selections.
    pub fn project(self) -> Result<Projection, ProjectError> {
        project(self.selections)
    }
}

/// Errors while assembling a native host around a selected Projection.
#[derive(Debug, Error)]
pub enum HostBuildError {
    /// Contributions did not form a valid immutable Installation.
    #[error(transparent)]
    Installation(#[from] InstallError),
    /// At least one selected mode could not be realized; no caller was created.
    #[error("selection is not fully realized: {0:?}")]
    Unrealized(Box<UnrealizedReport>),
}

/// Builder for immutable host realizations and their checked caller Binding.
pub struct HostBuilder<C: Sync + ?Sized = ()> {
    installation_id: InstallationId,
    contributions: Vec<InstallationContribution<C>>,
}

impl<C: Sync + ?Sized + 'static> HostBuilder<C> {
    /// Starts a host installation with its host-issued identity.
    #[must_use]
    pub fn new(installation_id: InstallationId) -> Self {
        Self {
            installation_id,
            contributions: Vec::new(),
        }
    }

    /// Adds one direct or request realization to the installation.
    #[must_use]
    pub fn contribute(mut self, contribution: InstallationContribution<C>) -> Self {
        self.contributions.push(contribution);
        self
    }

    /// Installs contributions and atomically binds the complete selection.
    ///
    /// # Errors
    /// Returns the installation error or a report of unrealized selections.
    pub fn build<A>(
        self,
        projection: &Projection,
        admission: A,
    ) -> Result<NativeHost<C, A>, HostBuildError>
    where
        A: Admission<C>,
    {
        let installed = install(self.installation_id, self.contributions)?;
        match bind(projection, &installed.installation, admission) {
            BindResult::Bound(bound) => Ok(NativeHost {
                binding: bound.binding,
                binding_controller: bound.controller,
                installation_controller: installed.controller,
            }),
            BindResult::Unrealized(report) => Err(HostBuildError::Unrealized(Box::new(report))),
        }
    }
}

/// Fully assembled native host. Controllers remain available to host lifecycle code.
pub struct NativeHost<C: Sync + ?Sized, A> {
    binding: Binding<C, A>,
    binding_controller: BindingController,
    installation_controller: InstallationController<C>,
}

impl<C: Sync + ?Sized, A> NativeHost<C, A> {
    /// Borrows the checked Binding for typed direct and request calls.
    #[must_use]
    pub const fn binding(&self) -> &Binding<C, A> {
        &self.binding
    }

    /// Borrows the host-only Binding revocation authority.
    #[must_use]
    pub const fn binding_controller(&self) -> &BindingController {
        &self.binding_controller
    }

    /// Borrows the host-only Installation revocation authority.
    #[must_use]
    pub const fn installation_controller(&self) -> &InstallationController<C> {
        &self.installation_controller
    }
}

impl<C: Sync + ?Sized + 'static, A> NativeHost<C, A> {
    fn map_bound(self, map: impl FnOnce(Bound<C, A>) -> Bound<C, A>) -> Self {
        let bound = map(Bound {
            binding: self.binding,
            controller: self.binding_controller,
        });
        Self {
            binding: bound.binding,
            binding_controller: bound.controller,
            installation_controller: self.installation_controller,
        }
    }

    /// Stamps the host-owned trust tier onto this host's binding headers.
    #[must_use]
    pub fn with_trust_tier(self, trust_tier: TrustTier) -> Self {
        self.map_bound(|bound| bound.with_trust_tier(trust_tier))
    }

    /// Stamps an optional host-owned caller name onto this host's binding headers.
    #[must_use]
    pub fn with_caller_name(self, caller_name: impl Into<String>) -> Self {
        let name = caller_name.into();
        self.map_bound(|bound| bound.with_caller_name(name))
    }

    /// Replaces the monotonic clock used for seam timings on this host.
    #[must_use]
    pub fn with_clock<K: MonotonicClock>(self, clock: K) -> Self {
        self.map_bound(|bound| bound.with_clock(clock))
    }

    /// Attaches a synchronous, zero-context [`SeamTap`] to this host's binding.
    #[must_use]
    pub fn with_tap<T: SeamTap>(self, tap: T) -> Self {
        self.map_bound(|bound| bound.with_tap(tap))
    }

    /// Attaches a sovereign [`AuditSink`] to this host's binding.
    #[must_use]
    pub fn with_audit_sink<S: AuditSink<C>>(self, sink: S) -> Self {
        self.map_bound(|bound| bound.with_audit_sink(sink))
    }
}

/// Recovers a typed handle from a module and its exact compiled interaction.
///
/// # Errors
/// Fails if the alias is absent or its contract differs from the supplied interaction.
pub fn handle<O>(
    projection: &Projection,
    alias: &str,
    interaction: &CompiledInteraction<O>,
) -> Result<ProjectionHandle<O>, super::ProjectionHandleError>
where
    O: Interaction,
{
    projection.handles().get(alias, interaction)
}

/// Returns the selected interaction descriptions from a Projection.
#[must_use]
pub fn selected_interactions(projection: &Projection) -> &[ProjectedInteraction] {
    projection.manifest().interactions()
}
