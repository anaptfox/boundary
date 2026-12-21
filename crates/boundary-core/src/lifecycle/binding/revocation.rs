use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::Arc,
};

use super::{Admission, BindResult, bind_with_checks};
use crate::lifecycle::{Installation, Projection};

/// Stateless host-supplied revocation seam evaluated per invocation context.
///
/// Returning `true` or panicking fails closed as revoked (`certainty: "not-started"`).
/// Inherited and composed oldest-parent-to-child across [`super::restrict_binding`].
pub trait BindingRevocation<Context: Sync + ?Sized>: Send + Sync + 'static {
    /// Returns `true` if `context` is revoked for this binding.
    fn is_revoked(&self, context: &Context) -> bool;
}

impl<Context: Sync + ?Sized, F> BindingRevocation<Context> for F
where
    F: Fn(&Context) -> bool + Send + Sync + 'static,
{
    fn is_revoked(&self, context: &Context) -> bool {
        (self)(context)
    }
}

/// Adapter for fallible binding revocation predicates; any `Err` fails closed
/// as revoked.
#[derive(Clone, Copy, Debug)]
pub struct FallibleBindingRevocation<F>(pub F);

impl<Context: Sync + ?Sized, F, E> BindingRevocation<Context> for FallibleBindingRevocation<F>
where
    F: Fn(&Context) -> Result<bool, E> + Send + Sync + 'static,
{
    fn is_revoked(&self, context: &Context) -> bool {
        (self.0)(context).unwrap_or(true)
    }
}

pub(super) fn eval_revocation<C: Sync + ?Sized + 'static>(
    check: &dyn BindingRevocation<C>,
    context: &C,
) -> bool {
    catch_unwind(AssertUnwindSafe(|| check.is_revoked(context))).unwrap_or(true)
}

/// Tries to realize an entire durable projection against one installation while
/// attaching a stateless host `is_revoked(context)` seam.
#[must_use]
pub fn bind_with_revocation<C, A, R>(
    projection: &Projection,
    installation: &Installation<C>,
    admission: A,
    is_revoked: R,
) -> BindResult<C, A>
where
    C: Sync + ?Sized + 'static,
    A: Admission<C>,
    R: BindingRevocation<C>,
{
    bind_with_checks(
        projection,
        installation,
        admission,
        vec![Arc::new(is_revoked)],
    )
}
