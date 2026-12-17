use std::{future::Future, pin::Pin, time::Duration};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::SeamFact;

/// Synchronous, zero-context seam observer attached to a binding.
///
/// Never receives raw inputs, outputs, declared-error details, denial reasons,
/// or live host context. Panics or full ring buffers cannot alter invocation
/// outcomes or stall dispatch.
pub trait SeamTap: Send + Sync + 'static {
    /// Synchronously observes one zero-payload seam fact.
    fn on_fact(&self, fact: &SeamFact<'_>);
}

/// Filter selecting which seam facts reach an [`AuditSink`].
///
/// Defaults to [`Self::All`] so successful declared reads are never silently dropped.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AuditWhen {
    /// Audit every seam fact, including successful declared reads.
    #[default]
    All,
    /// Audit only consequential facts (`SeamFact::is_consequential`).
    Consequential,
}

/// Host-owned audit recording failure surfaced via [`AuditSink::on_error`].
///
/// Never alters invocation outcome, certainty, or triggers retries.
#[derive(Clone, Debug, Error, Eq, PartialEq)]
#[error("audit sink failed: {message}")]
pub struct AuditError {
    message: String,
}

impl AuditError {
    /// Creates an audit error with a host diagnostic message.
    #[must_use]
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    /// Returns the diagnostic message.
    #[must_use]
    pub fn message(&self) -> &str {
        &self.message
    }
}

/// Executor-free future returned by [`AuditSink::record`].
pub type AuditFuture<'a> = Pin<Box<dyn Future<Output = Result<(), AuditError>> + Send + 'a>>;

/// Sovereign asynchronous audit sink receiving both [`SeamFact`] and live host context.
///
/// Defaults to [`AuditWhen::All`]. Errors are surfaced via [`Self::on_error`]
/// and never alter invocation outcome or certainty.
pub trait AuditSink<C: Sync + ?Sized>: Send + Sync + 'static {
    /// Selects which seam facts are sent to [`Self::record`]. Defaults to [`AuditWhen::All`].
    fn when(&self) -> AuditWhen {
        AuditWhen::All
    }

    /// Records one seam fact with the exact invocation-scoped host context.
    fn record<'a>(&'a self, fact: SeamFact<'a>, context: &'a C) -> AuditFuture<'a>;

    /// Observes audit recording failures without altering execution truth.
    fn on_error(&self, _error: &AuditError, _fact: &SeamFact<'_>) {}
}

/// Host-replaceable monotonic clock for seam elapsed timings.
pub trait MonotonicClock: Send + Sync + 'static {
    /// Returns a monotonic timestamp in nanoseconds, or `None` when unavailable.
    fn now_nanos(&self) -> Option<u128>;
}

/// Monotonic clock backed by [`std::time::Instant`] on supported platforms.
///
/// Returns `None` without panicking on `wasm32-unknown-unknown`, while preserving
/// monotonic timings on native and `wasm32-wasip1` targets.
#[derive(Debug, Default)]
pub struct SystemMonotonicClock {
    #[cfg(not(all(target_arch = "wasm32", target_os = "unknown")))]
    origin: std::sync::OnceLock<std::time::Instant>,
}

impl SystemMonotonicClock {
    /// Creates a new system monotonic clock.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            #[cfg(not(all(target_arch = "wasm32", target_os = "unknown")))]
            origin: std::sync::OnceLock::new(),
        }
    }
}

impl MonotonicClock for SystemMonotonicClock {
    fn now_nanos(&self) -> Option<u128> {
        #[cfg(not(all(target_arch = "wasm32", target_os = "unknown")))]
        {
            let origin = *self.origin.get_or_init(std::time::Instant::now);
            Some(origin.elapsed().as_nanos())
        }
        #[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
        {
            None
        }
    }
}

pub(crate) fn elapsed_duration(start: Option<u128>, end: Option<u128>) -> Option<Duration> {
    let delta = end?.checked_sub(start?)?;
    let secs = u64::try_from(delta / 1_000_000_000).ok()?;
    let nanos = u32::try_from(delta % 1_000_000_000).ok()?;
    Some(Duration::new(secs, nanos))
}
