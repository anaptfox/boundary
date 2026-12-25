use std::{
    future::Future,
    panic::{AssertUnwindSafe, catch_unwind},
    pin::Pin,
    sync::Arc,
    task::{Context as TaskContext, Poll},
    time::Duration,
};

use super::{Binding, BindingManifest, Bound, BoundInteraction, InvocationCertainty};
use crate::lifecycle::{
    AuditError, AuditFuture, AuditSink, AuditWhen, InteractionMode, MonotonicClock, SeamFact,
    SeamIdentityHeader, SeamMissReason, SeamOutcome, SeamTap, SystemMonotonicClock, TrustTier,
    seam::{build_seam_headers, elapsed_duration},
};

struct GuardedAuditFuture<'a>(AuditFuture<'a>);

impl Future for GuardedAuditFuture<'_> {
    type Output = Result<(), AuditError>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<Self::Output> {
        catch_unwind(AssertUnwindSafe(|| self.0.as_mut().poll(cx)))
            .unwrap_or_else(|_| Poll::Ready(Err(AuditError::new("audit sink panicked"))))
    }
}

pub(super) struct SeamHooks<C: Sync + ?Sized> {
    headers: Vec<Arc<SeamIdentityHeader>>,
    taps: Vec<Arc<dyn SeamTap>>,
    audit_sinks: Vec<Arc<dyn AuditSink<C>>>,
    clock: Arc<dyn MonotonicClock>,
    trust_tier: TrustTier,
    caller_name: Option<String>,
}

impl<C: Sync + ?Sized> SeamHooks<C> {
    pub(super) fn new(manifest: &BindingManifest) -> Self {
        let trust_tier = TrustTier::default();
        Self {
            headers: build_seam_headers(manifest, trust_tier, None),
            taps: Vec::new(),
            audit_sinks: Vec::new(),
            clock: Arc::new(SystemMonotonicClock::new()),
            trust_tier,
            caller_name: None,
        }
    }

    pub(super) fn inherit_for(&self, manifest: &BindingManifest) -> Self {
        Self {
            headers: build_seam_headers(manifest, self.trust_tier, self.caller_name.as_deref()),
            taps: self.taps.clone(),
            audit_sinks: self.audit_sinks.clone(),
            clock: Arc::clone(&self.clock),
            trust_tier: self.trust_tier,
            caller_name: self.caller_name.clone(),
        }
    }

    pub(super) fn rebuild_headers(&mut self, manifest: &BindingManifest) {
        self.headers = build_seam_headers(manifest, self.trust_tier, self.caller_name.as_deref());
    }

    pub(super) fn is_active(&self) -> bool {
        !self.taps.is_empty() || !self.audit_sinks.is_empty()
    }

    pub(super) fn start_timer(&self) -> Option<u128> {
        self.is_active().then(|| self.clock.now_nanos()).flatten()
    }

    fn elapsed(&self, start: Option<u128>) -> Option<Duration> {
        elapsed_duration(start, self.clock.now_nanos())
    }

    pub(super) fn header(
        &self,
        alias: &str,
        mode: InteractionMode,
    ) -> Option<&Arc<SeamIdentityHeader>> {
        self.headers
            .binary_search_by(|header| {
                header
                    .alias()
                    .cmp(alias)
                    .then_with(|| header.mode().cmp(&mode))
            })
            .ok()
            .and_then(|index| self.headers.get(index))
    }
}

impl<C: Sync + ?Sized + 'static> SeamHooks<C> {
    pub(super) async fn emit(&self, fact: SeamFact<'_>, context: &C) {
        for tap in &self.taps {
            let _ = catch_unwind(AssertUnwindSafe(|| tap.on_fact(&fact)));
        }
        for sink in &self.audit_sinks {
            let should_record = match sink.when() {
                AuditWhen::All => true,
                AuditWhen::Consequential => fact.is_consequential(),
            };
            if !should_record {
                continue;
            }
            let result = match catch_unwind(AssertUnwindSafe(|| sink.record(fact, context))) {
                Ok(future) => GuardedAuditFuture(future).await,
                Err(_) => Err(AuditError::new("audit sink panicked")),
            };
            if let Err(error) = result {
                let _ = catch_unwind(AssertUnwindSafe(|| sink.on_error(&error, &fact)));
            }
        }
    }
}

/// Attaches a synchronous, zero-context [`SeamTap`] to a bound host capability
/// without changing its portable Binding identity.
///
/// Attached taps are inherited by restricted child bindings.
#[must_use]
pub fn tap_binding<C: Sync + ?Sized + 'static, A, T: SeamTap>(
    mut bound: Bound<C, A>,
    tap: T,
) -> Bound<C, A> {
    bound.binding.seam.taps.push(Arc::new(tap));
    bound
}

/// Attaches a sovereign [`AuditSink`] to a bound host capability without
/// changing its portable Binding identity.
///
/// Attached audit sinks are inherited by restricted child bindings.
#[must_use]
pub fn audit_binding<C: Sync + ?Sized + 'static, A, S: AuditSink<C>>(
    mut bound: Bound<C, A>,
    sink: S,
) -> Bound<C, A> {
    bound.binding.seam.audit_sinks.push(Arc::new(sink));
    bound
}

impl<C: Sync + ?Sized + 'static, A> Bound<C, A> {
    /// Stamps the host-owned trust tier onto this binding's immutable seam headers.
    #[must_use]
    pub fn with_trust_tier(mut self, trust_tier: TrustTier) -> Self {
        self.binding.seam.trust_tier = trust_tier;
        self.binding.seam.rebuild_headers(&self.binding.manifest);
        self
    }

    /// Stamps an optional host-owned caller surface name onto this binding's
    /// immutable seam headers.
    #[must_use]
    pub fn with_caller_name(mut self, caller_name: impl Into<String>) -> Self {
        self.binding.seam.caller_name = Some(caller_name.into());
        self.binding.seam.rebuild_headers(&self.binding.manifest);
        self
    }

    /// Replaces the binding's monotonic clock used for seam elapsed timings.
    #[must_use]
    pub fn with_clock<K: MonotonicClock>(mut self, clock: K) -> Self {
        self.binding.seam.clock = Arc::new(clock);
        self
    }

    /// Attaches a synchronous, zero-context [`SeamTap`] to this binding.
    #[must_use]
    pub fn with_tap<T: SeamTap>(self, tap: T) -> Self {
        tap_binding(self, tap)
    }

    /// Attaches a sovereign [`AuditSink`] to this binding.
    #[must_use]
    pub fn with_audit_sink<S: AuditSink<C>>(self, sink: S) -> Self {
        audit_binding(self, sink)
    }
}

impl<C: Sync + ?Sized, A> Binding<C, A> {
    /// Returns the unforgeable host-stamped trust tier for this binding.
    #[must_use]
    pub const fn trust_tier(&self) -> TrustTier {
        self.seam.trust_tier
    }

    /// Returns the optional host-stamped caller surface name for this binding.
    #[must_use]
    pub fn caller_name(&self) -> Option<&str> {
        self.seam.caller_name.as_deref()
    }

    pub(super) fn seam_start(&self) -> Option<u128> {
        self.seam.start_timer()
    }
}

impl<C: Sync + ?Sized + 'static, A> Binding<C, A> {
    pub(super) async fn emit_seam_miss(
        &self,
        reason: SeamMissReason,
        start: Option<u128>,
        context: &C,
    ) {
        if !self.seam.is_active() {
            return;
        }
        let elapsed = self.seam.elapsed(start);
        let fact = SeamFact::SeamMiss {
            binding_digest: self.manifest.binding_digest(),
            projection_digest: self.manifest.projection_digest(),
            installation_id: self.manifest.installation_id(),
            trust_tier: self.seam.trust_tier,
            caller_name: self.seam.caller_name.as_deref(),
            reason,
            elapsed,
        };
        self.seam.emit(fact, context).await;
    }

    pub(super) async fn emit_seam_invoked(
        &self,
        bound: &BoundInteraction,
        certainty: InvocationCertainty,
        outcome: SeamOutcome<'_>,
        start: Option<u128>,
        context: &C,
    ) {
        if !self.seam.is_active() {
            return;
        }
        let Some(header) = self.seam.header(bound.alias(), bound.mode()) else {
            return;
        };
        let elapsed = self.seam.elapsed(start);
        let fact = SeamFact::Invoked {
            header,
            certainty,
            outcome,
            elapsed,
            wire_input_bytes: None,
            wire_output_bytes: None,
        };
        self.seam.emit(fact, context).await;
    }
}
