#![allow(clippy::missing_errors_doc)]

use std::{
    collections::{BTreeMap, BTreeSet},
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Arc, Mutex},
};

use super::idempotency::validate_revocation_key;
use super::{AttemptId, ControlError, ExecutionJournal};

/// Stateless host-supplied authority-root revocation seam checked across
/// `request`, `approve`, `grant`, and `execute` (and bypassed on `reconcile`
/// and existing-attempt replay).
pub trait ControlRevocation: Send + Sync + 'static {
    /// Returns `true` when the authority root `key` is revoked.
    ///
    /// Returning `Err(_)` or panicking is treated fail-closed as revoked.
    fn check_revoked(&self, key: Option<&str>) -> Result<bool, ControlError>;

    /// Optional host notification when a new attempt is persisted.
    fn on_attempt_started(&self, _attempt_id: &AttemptId, _key: Option<&str>) {}

    /// Optional host notification when an attempt reaches a terminal state.
    fn on_attempt_settled(&self, _attempt_id: &AttemptId) {}
}

/// Default revocation seam that never revokes any authority root.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoRevocation;

impl ControlRevocation for NoRevocation {
    fn check_revoked(&self, _key: Option<&str>) -> Result<bool, ControlError> {
        Ok(false)
    }
}

impl<F> ControlRevocation for F
where
    F: Fn(Option<&str>) -> bool + Send + Sync + 'static,
{
    fn check_revoked(&self, key: Option<&str>) -> Result<bool, ControlError> {
        Ok((self)(key))
    }
}

/// Adapter for fallible `isRevoked` predicates; any `Err` fails closed as revoked.
#[derive(Clone, Copy, Debug)]
pub struct FallibleControlRevocation<F>(pub F);

impl<F, E> ControlRevocation for FallibleControlRevocation<F>
where
    F: Fn(Option<&str>) -> Result<bool, E> + Send + Sync + 'static,
{
    fn check_revoked(&self, key: Option<&str>) -> Result<bool, ControlError> {
        (self.0)(key).map_err(|_| ControlError::Revoked("revocation check failed"))
    }
}

/// Evaluates a [`ControlRevocation`] seam fail-closed (errors and panics return `true`).
#[must_use]
pub(super) fn eval_is_revoked<R: ControlRevocation>(revocation: &R, key: Option<&str>) -> bool {
    match catch_unwind(AssertUnwindSafe(|| revocation.check_revoked(key))) {
        Ok(Ok(revoked)) => revoked,
        Ok(Err(_)) | Err(_) => true,
    }
}

/// Finite upper bound of pre-fence in-flight [`AttemptId`]s persisted for a
/// revoked authority-root key when `revoke(key)` closed new admissions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FenceBound {
    revocation_key: String,
    upper_bound_attempt_ids: Vec<AttemptId>,
}

impl FenceBound {
    /// Returns the revoked authority-root key.
    #[must_use]
    pub fn revocation_key(&self) -> &str {
        &self.revocation_key
    }

    /// Returns the deterministic sorted upper-bound set of pre-fence in-flight
    /// attempt IDs whose residual commits may still resolve.
    #[must_use]
    pub fn upper_bound_attempt_ids(&self) -> &[AttemptId] {
        &self.upper_bound_attempt_ids
    }
}

#[derive(Debug, Default)]
struct FenceState {
    positive_active_mode: bool,
    active_roots: BTreeSet<String>,
    revoked_keys: BTreeSet<String>,
    in_flight: BTreeMap<String, BTreeSet<AttemptId>>,
}

/// Host-owned authority-root revocation fence tracking durable monotone
/// revocation state, optional positive active-root membership, and
/// pre-fence in-flight attempt IDs (`FenceBound`).
#[derive(Clone, Debug, Default)]
pub struct RevocationFence {
    state: Arc<Mutex<FenceState>>,
}

impl RevocationFence {
    /// Creates a fence with monotone revocation state (unrevoked keys are live).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Creates a fence enforcing positive active-root membership: any key not
    /// explicitly registered via [`Self::activate`] (or subsequently revoked)
    /// fails closed as revoked.
    #[must_use]
    pub fn positive_active() -> Self {
        Self {
            state: Arc::new(Mutex::new(FenceState {
                positive_active_mode: true,
                ..FenceState::default()
            })),
        }
    }

    /// Registers an active authority-root key (for positive active-root mode).
    ///
    /// Fails if the key is invalid or was already revoked.
    pub fn activate(&self, key: impl Into<String>) -> Result<(), ControlError> {
        let key = key.into();
        validate_revocation_key(&key)?;
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.revoked_keys.contains(&key) {
            return Err(ControlError::Revoked(
                "cannot re-activate an already revoked authority root",
            ));
        }
        guard.active_roots.insert(key);
        Ok(())
    }

    /// Returns `true` if `key` is revoked (or absent from `active_roots` in
    /// positive-active mode).
    #[must_use]
    pub fn is_revoked(&self, key: Option<&str>) -> bool {
        let guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match key {
            Some(key) => {
                if guard.revoked_keys.contains(key) {
                    return true;
                }
                if guard.positive_active_mode && !guard.active_roots.contains(key) {
                    return true;
                }
                false
            }
            None => guard.positive_active_mode,
        }
    }

    /// Atomically fences `key` and returns the tracked pre-fence in-flight
    /// attempt IDs upper bound ([`FenceBound`]).
    pub fn revoke(&self, key: &str) -> Result<FenceBound, ControlError> {
        validate_revocation_key(key)?;
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.active_roots.remove(key);
        guard.revoked_keys.insert(key.to_owned());
        let upper_bound_attempt_ids = guard
            .in_flight
            .get(key)
            .map(|ids| ids.iter().cloned().collect())
            .unwrap_or_default();
        Ok(FenceBound {
            revocation_key: key.to_owned(),
            upper_bound_attempt_ids,
        })
    }

    /// Atomically fences `key` and snapshots pre-fence in-flight attempt IDs
    /// from both tracked handler notifications and `journal`.
    pub fn revoke_against_journal<J: ExecutionJournal>(
        &self,
        key: &str,
        journal: &J,
    ) -> Result<FenceBound, ControlError> {
        let mut bound = self.revoke(key)?;
        let mut merged: BTreeSet<AttemptId> = bound.upper_bound_attempt_ids.into_iter().collect();
        let journal_ids = journal
            .in_flight_attempts_for_revocation_key(key)
            .map_err(|error| ControlError::Store(error.to_string()))?;
        merged.extend(journal_ids);
        bound.upper_bound_attempt_ids = merged.into_iter().collect();
        Ok(bound)
    }
}

impl ControlRevocation for RevocationFence {
    fn check_revoked(&self, key: Option<&str>) -> Result<bool, ControlError> {
        Ok(self.is_revoked(key))
    }

    fn on_attempt_started(&self, attempt_id: &AttemptId, key: Option<&str>) {
        if let Some(key) = key {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard
                .in_flight
                .entry(key.to_owned())
                .or_default()
                .insert(attempt_id.clone());
        }
    }

    fn on_attempt_settled(&self, attempt_id: &AttemptId) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for attempts in guard.in_flight.values_mut() {
            attempts.remove(attempt_id);
        }
    }
}
