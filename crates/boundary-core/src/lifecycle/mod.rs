//! Durable projections, immutable installations, and atomic caller bindings.

mod artifact;
mod authorized;
mod binding;
mod builder;
mod compiled;
mod drafts;
mod identity;
mod installation;
mod projection;
mod rebind;

pub use authorized::{
    AuthorizationDecision, AuthorizationRequest, AuthorizedBindResult, AuthorizedBinding,
    AuthorizedBound, AuthorizedCaller, Authorizer, AuthorizerFn, authorize_fn, bind_authorized,
};
pub(crate) use binding::PortableInvocationOutcome;
pub use builder::{HostBuildError, HostBuilder, Module, NativeHost, handle, selected_interactions};
// Shared between sibling lifecycle modules; not public API.
pub use binding::{
    Admission, AdmissionDecision, AdmissionRequest, AdmitAll, BindResult, Binding,
    BindingController, BindingDescription, BindingDescriptionError, BindingManifest,
    BindingRevocation, Bound, BoundInteraction, BoundRequest, Caller, CallerError,
    CoordinatedInvocation, CoordinationError, CoordinationFuture, DescribedBindingInteraction,
    FallibleBindingRevocation, InvocationCertainty, InvocationContinuation, InvocationCoordinator,
    InvocationResultKind, RequestError, RestrictedAdmission, UnrealizedIssue, UnrealizedReason,
    UnrealizedReport, admit_all, audit_binding, bind, bind_with_revocation, coordinate_binding,
    describe_binding, restrict_binding, restrict_binding_with_revocation, tap_binding,
};
use compiled::ErasedInteraction;
pub use compiled::{CompiledInteraction, NativeInteraction, compile_interaction};
pub use drafts::{
    AcceptOutcome, DraftAuthor, DraftDecision, DraftFault, DraftProposer, DraftRejectReason,
    DraftRunner, DraftStore, ProposeOutcome, RejectOutcome, accept, propose, reject,
};
pub use identity::{
    BindingDigest, InstallationDigest, InstallationId, LifecycleDigestError,
    LifecycleIdentityError, ProjectionDigest, RealizationId, RequestControlDigest,
};
use installation::PinnedInstallation;
pub use installation::native::{
    NativeValueDispatcher, NativeValueFault, NativeValueOutcome, native_declared_interaction,
    native_direct_realization, native_request_realization,
};
pub use installation::{
    InstallError, Installation, InstallationAvailability, InstallationCatalog,
    InstallationContribution, InstallationController, InstallationManifest,
    InstallationRequestAvailability, Installed, InstalledInteraction, InteractionArity,
    InteractionMode, ModeAvailability, NativeDispatchFault, NativeDispatchOutcome,
    NativeDispatchRequest, NativeDispatcher, RequestCapability, RequestCapabilityFault,
    RequestIdentity, declared_interaction, direct_realization, dispatch_realization,
    identified_request_realization, install, observed_read_realization, request_realization,
};
pub use projection::{
    ProjectError, ProjectedInteraction, Projection, ProjectionHandle, ProjectionHandleError,
    ProjectionHandles, ProjectionManifest, ProjectionModes, ProjectionSelection, project, select,
    select_native,
};
pub use rebind::{BindingSlot, RebindResult, RebindTransition, Rebound, rebind};

mod observation;
mod presentation;
mod seam;
pub(crate) use observation::build_observation;
pub use observation::{InvocationObservation, ObservationError};
pub use presentation::{
    InteractionPresentationOverride, PresentationError, ProjectionPresentation, present_projection,
};
pub use seam::{
    AuditError, AuditFuture, AuditSink, AuditWhen, DeclaredEffectClass, InvalidInputDiag,
    InvalidInputRule, MonotonicClock, OwnedInvalidInputDiag, OwnedSeamFact, OwnedSeamOutcome,
    SeamFact, SeamIdentityHeader, SeamMissReason, SeamOutcome, SeamTap, SystemMonotonicClock,
    TrustTier,
};
