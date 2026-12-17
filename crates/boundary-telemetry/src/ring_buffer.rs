//! Non-blocking fixed-capacity ring buffer tap for zero-payload [`SeamFact`]s.

use std::{
    collections::{BTreeMap, VecDeque},
    sync::{
        Arc, Mutex, PoisonError, TryLockError,
        atomic::{AtomicU64, Ordering},
    },
};

use boundary_core::lifecycle::{OwnedSeamFact, SeamFact, SeamTap, TrustTier};
use serde::{Deserialize, Serialize};

/// Default capacity for [`RingBufferTap`] when constructed via [`Default`].
pub const DEFAULT_RING_CAPACITY: usize = 4096;

/// Upper bound on eager initial `VecDeque` allocation to avoid upfront OOM on large caps.
const MAX_EAGER_PREALLOC: usize = 1024;

/// Conservation-checked counters reported by [`RingBufferTap::stats`].
///
/// Always satisfies `observed == drained + buffered + dropped`.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RingBufferStats {
    /// Maximum number of facts the ring buffer retains before overwriting the oldest.
    pub capacity: usize,
    /// Total seam facts delivered to [`SeamTap::on_fact`].
    pub observed: u64,
    /// Total seam facts moved out via [`RingBufferTap::drain`].
    pub drained: u64,
    /// Seam facts currently waiting in the ring buffer.
    pub buffered: u64,
    /// Total seam facts dropped due to ring overflow, zero capacity, or lock contention.
    pub dropped: u64,
}

impl RingBufferStats {
    /// Returns whether the ring buffer conservation law holds:
    /// `observed == drained + buffered + dropped`.
    #[must_use]
    pub const fn is_conserved(&self) -> bool {
        self.observed
            == self
                .drained
                .saturating_add(self.buffered)
                .saturating_add(self.dropped)
    }
}

/// One external drain batch produced by [`RingBufferTap::drain`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct RingDrainBatch {
    /// Owned seam facts drained in FIFO order, sharing `Arc<SeamIdentityHeader>` without cloning header strings.
    pub facts: Vec<OwnedSeamFact>,
    /// Number of facts dropped since the previous drain due to ring overflow, zero capacity, or contention.
    pub dropped: u64,
    /// Per-trust-tier breakdown of attributed drops since the previous drain.
    pub dropped_by_tier: BTreeMap<TrustTier, u64>,
    /// Total facts accounted for in this drain window (`facts.len() + dropped`).
    pub observed: u64,
}

impl RingDrainBatch {
    /// Returns the number of drained facts in this batch.
    #[must_use]
    pub fn len(&self) -> usize {
        self.facts.len()
    }

    /// Returns `true` when this batch contains no drained facts.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.facts.is_empty()
    }
}

#[derive(Debug)]
struct RingState {
    buf: VecDeque<OwnedSeamFact>,
    observed: u64,
    drained: u64,
    dropped: u64,
    dropped_since_drain: u64,
    dropped_by_tier_since_drain: BTreeMap<TrustTier, u64>,
}

#[derive(Debug)]
struct RingBufferInner {
    capacity: usize,
    state: Mutex<RingState>,
    contention_dropped_internal: AtomicU64,
    contention_dropped_authenticated: AtomicU64,
    contention_dropped_untrusted: AtomicU64,
}

fn fact_tier(fact: &SeamFact<'_>) -> TrustTier {
    match fact {
        SeamFact::Invoked { header, .. } => header.trust_tier(),
        SeamFact::SeamMiss { trust_tier, .. } => *trust_tier,
    }
}

fn owned_fact_tier(fact: &OwnedSeamFact) -> TrustTier {
    match fact {
        OwnedSeamFact::Invoked { header, .. } => header.trust_tier(),
        OwnedSeamFact::SeamMiss { trust_tier, .. } => *trust_tier,
    }
}

impl RingBufferInner {
    fn fold_tier_contention(guard: &mut RingState, tier: TrustTier, extra: u64) {
        if extra > 0 {
            guard.observed = guard.observed.saturating_add(extra);
            guard.dropped = guard.dropped.saturating_add(extra);
            guard.dropped_since_drain = guard.dropped_since_drain.saturating_add(extra);
            let entry = guard.dropped_by_tier_since_drain.entry(tier).or_insert(0);
            *entry = entry.saturating_add(extra);
        }
    }

    fn fold_contention_locked(&self, guard: &mut RingState) {
        Self::fold_tier_contention(
            guard,
            TrustTier::Internal,
            self.contention_dropped_internal.swap(0, Ordering::AcqRel),
        );
        Self::fold_tier_contention(
            guard,
            TrustTier::Authenticated,
            self.contention_dropped_authenticated
                .swap(0, Ordering::AcqRel),
        );
        Self::fold_tier_contention(
            guard,
            TrustTier::Untrusted,
            self.contention_dropped_untrusted.swap(0, Ordering::AcqRel),
        );
    }

    fn record_tier_drop(guard: &mut RingState, tier: TrustTier) {
        guard.dropped = guard.dropped.saturating_add(1);
        guard.dropped_since_drain = guard.dropped_since_drain.saturating_add(1);
        let entry = guard.dropped_by_tier_since_drain.entry(tier).or_insert(0);
        *entry = entry.saturating_add(1);
    }

    fn push_locked(&self, guard: &mut RingState, fact: &SeamFact<'_>) {
        self.fold_contention_locked(guard);
        guard.observed = guard.observed.saturating_add(1);
        if self.capacity == 0 {
            Self::record_tier_drop(guard, fact_tier(fact));
            return;
        }
        if guard.buf.len() >= self.capacity {
            // Drop-newest when untrusted would otherwise evict a trusted slot;
            // otherwise drop-oldest and attribute to the evicted fact's tier.
            let incoming_tier = fact_tier(fact);
            if incoming_tier.is_untrusted()
                && guard
                    .buf
                    .front()
                    .is_some_and(|oldest| !owned_fact_tier(oldest).is_untrusted())
            {
                Self::record_tier_drop(guard, incoming_tier);
                return;
            }
            if let Some(evicted) = guard.buf.pop_front() {
                Self::record_tier_drop(guard, owned_fact_tier(&evicted));
            } else {
                Self::record_tier_drop(guard, incoming_tier);
            }
        }
        guard.buf.push_back(fact.to_owned());
    }
}

/// Fixed-capacity, non-blocking [`SeamTap`] backed by a shared ring buffer.
///
/// Cloning a `RingBufferTap` returns a cheap handle to the same underlying ring
/// buffer so hosts can attach one clone to a `boundary-core` binding via
/// `with_tap` / `tap_binding` and externally call [`Self::drain`] and
/// [`Self::stats`] on another handle.
///
/// [`SeamTap::on_fact`] uses non-blocking `try_lock`, recovers poisoned locks
/// without panicking or silently dropping, accounts lock-contention drops
/// atomically, and never drains inline.
#[derive(Clone, Debug)]
pub struct RingBufferTap {
    inner: Arc<RingBufferInner>,
}

impl RingBufferTap {
    /// Creates a new ring buffer tap retaining at most `capacity` facts at a time.
    ///
    /// A `capacity` of `0` records every observed fact as dropped while preserving
    /// the conservation law `observed == drained + buffered + dropped`.
    #[must_use]
    pub fn new(capacity: usize) -> Self {
        let initial = capacity.min(MAX_EAGER_PREALLOC);
        Self {
            inner: Arc::new(RingBufferInner {
                capacity,
                state: Mutex::new(RingState {
                    buf: VecDeque::with_capacity(initial),
                    observed: 0,
                    drained: 0,
                    dropped: 0,
                    dropped_since_drain: 0,
                    dropped_by_tier_since_drain: BTreeMap::new(),
                }),
                contention_dropped_internal: AtomicU64::new(0),
                contention_dropped_authenticated: AtomicU64::new(0),
                contention_dropped_untrusted: AtomicU64::new(0),
            }),
        }
    }

    /// Returns the configured maximum number of buffered facts.
    #[must_use]
    pub fn capacity(&self) -> usize {
        self.inner.capacity
    }

    /// Externally drains all currently buffered facts and the dropped count since
    /// the previous drain.
    ///
    /// Never panics, including after lock poisoning.
    #[must_use]
    pub fn drain(&self) -> RingDrainBatch {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        self.inner.fold_contention_locked(&mut guard);

        let facts: Vec<OwnedSeamFact> = guard.buf.drain(..).collect();
        let drained_now = usize_to_u64(facts.len());
        guard.drained = guard.drained.saturating_add(drained_now);

        let dropped = guard.dropped_since_drain;
        guard.dropped_since_drain = 0;
        let dropped_by_tier = std::mem::take(&mut guard.dropped_by_tier_since_drain);

        let observed = drained_now.saturating_add(dropped);
        RingDrainBatch {
            facts,
            dropped,
            dropped_by_tier,
            observed,
        }
    }

    /// Returns a consistent snapshot of the ring buffer conservation counters.
    ///
    /// Always satisfies `stats.observed == stats.drained + stats.buffered + stats.dropped`.
    #[must_use]
    pub fn stats(&self) -> RingBufferStats {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        self.inner.fold_contention_locked(&mut guard);

        RingBufferStats {
            capacity: self.inner.capacity,
            observed: guard.observed,
            drained: guard.drained,
            buffered: usize_to_u64(guard.buf.len()),
            dropped: guard.dropped,
        }
    }
}

impl Default for RingBufferTap {
    fn default() -> Self {
        Self::new(DEFAULT_RING_CAPACITY)
    }
}

impl SeamTap for RingBufferTap {
    fn on_fact(&self, fact: &SeamFact<'_>) {
        match self.inner.state.try_lock() {
            Ok(mut guard) => self.inner.push_locked(&mut guard, fact),
            Err(TryLockError::Poisoned(poisoned)) => {
                let mut guard = poisoned.into_inner();
                self.inner.push_locked(&mut guard, fact);
            }
            Err(TryLockError::WouldBlock) => match fact_tier(fact) {
                TrustTier::Internal => {
                    self.inner
                        .contention_dropped_internal
                        .fetch_add(1, Ordering::AcqRel);
                }
                TrustTier::Authenticated => {
                    self.inner
                        .contention_dropped_authenticated
                        .fetch_add(1, Ordering::AcqRel);
                }
                _ => {
                    self.inner
                        .contention_dropped_untrusted
                        .fetch_add(1, Ordering::AcqRel);
                }
            },
        }
    }
}

fn usize_to_u64(value: usize) -> u64 {
    u64::try_from(value).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use std::thread;

    use boundary_core::lifecycle::{
        BindingDigest, InstallationId, ProjectionDigest, SeamFact, SeamMissReason, SeamTap,
        TrustTier,
    };

    use super::RingBufferTap;

    #[test]
    #[allow(clippy::panic)]
    fn recovers_from_poisoned_mutex_without_panicking_or_dropping() {
        let tap = RingBufferTap::new(4);
        let poisoned_clone = tap.clone();
        let _ = thread::spawn(move || {
            let _guard = poisoned_clone.inner.state.lock();
            panic!("intentional test poison");
        })
        .join();

        let binding_digest = BindingDigest::parse(format!("sha256:{}", "a".repeat(64)));
        let projection_digest = ProjectionDigest::parse(format!("sha256:{}", "b".repeat(64)));
        let installation_id = InstallationId::new("inst-poison");
        assert!(binding_digest.is_ok());
        assert!(projection_digest.is_ok());
        assert!(installation_id.is_ok());
        if let (Ok(binding_digest), Ok(projection_digest), Ok(installation_id)) =
            (binding_digest, projection_digest, installation_id)
        {
            let fact = SeamFact::SeamMiss {
                binding_digest: &binding_digest,
                projection_digest: &projection_digest,
                installation_id: &installation_id,
                trust_tier: TrustTier::Internal,
                caller_name: None,
                reason: SeamMissReason::UnknownInteraction,
                elapsed: None,
            };
            tap.on_fact(&fact);
            let stats = tap.stats();
            assert!(stats.is_conserved());
            assert_eq!(stats.observed, 1);
            assert_eq!(stats.buffered, 1);
            assert_eq!(stats.dropped, 0);

            let batch = tap.drain();
            assert_eq!(batch.len(), 1);
            assert_eq!(batch.dropped, 0);
            assert!(tap.stats().is_conserved());
        }
    }
}
