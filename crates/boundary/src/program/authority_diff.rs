//! Exhaustive static authority evolution classification over contracts and
//! projections.
//!
//! Classifies every seam dimension (`modes`, `input`, `output`, `error`,
//! `reads`, `changes`, `traits`) independently without short-circuiting mixed
//! edits, keeping `verdict` orthogonal to `caller_breaking` and emitting typed
//! [`IndeterminateReason`] tokens whenever static monotonicity cannot be
//! proved. Host approval policy belongs outside this pure evidence layer.
// Public items here are re-exported from `lib.rs` during Wave 2 integration.
#![allow(unreachable_pub, dead_code)]

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use super::{
    InteractionContract,
    footprint::{footprint_subsumes, template_skeleton},
};

mod projection;
mod schema;

pub use projection::{
    ProjectionAuthorityDiff, ProjectionDiffEntry, ProjectionInteractionDiff, ProjectionMode,
    ProjectionModeSet, classify_projection_diff, classify_projection_modes_diff,
};
use schema::{classify_input_schema, classify_output_schema};

/// Authority evolution verdict ordered along the severity lattice.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AuthorityVerdict {
    /// No semantic change in this dimension or diff.
    Unchanged,
    /// Authority or exposure strictly narrowed.
    Narrowed,
    /// Incompatible change without authority widening or indeterminate proof.
    Breaking,
    /// Static monotonicity could not be proved.
    Indeterminate,
    /// Accepted input domain, exposed output surface, or projection surface widened.
    Widened,
    /// Read or state-change footprint expanded beyond the prior contract.
    FootprintExpanded,
    /// An existing interaction escalated from request mode to direct execution.
    ModeEscalated,
}

impl AuthorityVerdict {
    /// Returns the canonical v1 kebab-case wire token for this verdict.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unchanged => "unchanged",
            Self::Narrowed => "narrowed",
            Self::Breaking => "breaking",
            Self::Indeterminate => "indeterminate",
            Self::Widened => "widened",
            Self::FootprintExpanded => "footprint-expanded",
            Self::ModeEscalated => "mode-escalated",
        }
    }
}

/// Typed reason why static monotonicity could not be proved for an edit.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum IndeterminateReason {
    /// A regular expression `pattern` changed between two non-identical values.
    PatternChanged,
    /// A `not` subschema was added, removed, or modified.
    NotSchemaChanged,
    /// A `anyOf`, `oneOf`, or `allOf` combinator changed without proved subsumption.
    CombinatorChanged,
    /// Numeric, string-length, or array-length bounds shifted (tightened on one side, loosened on the other).
    RangeShifted,
    /// A scoped footprint template swapped its `{input.<path>}` placeholder.
    TemplateSwapped,
}

impl IndeterminateReason {
    /// Returns the canonical v1 kebab-case wire token for this reason.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PatternChanged => "pattern-changed",
            Self::NotSchemaChanged => "not-schema-changed",
            Self::CombinatorChanged => "combinator-changed",
            Self::RangeShifted => "range-shifted",
            Self::TemplateSwapped => "template-swapped",
        }
    }
}

/// Per-dimension authority verdicts across all seven Boundary seam dimensions.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorityDimensions {
    /// Realization mode evolution (`request` / `direct`).
    pub modes: AuthorityVerdict,
    /// Input schema evolution.
    pub input: AuthorityVerdict,
    /// Output schema evolution.
    pub output: AuthorityVerdict,
    /// Declared error schema evolution.
    pub error: AuthorityVerdict,
    /// Read footprint evolution.
    pub reads: AuthorityVerdict,
    /// State-change footprint evolution.
    pub changes: AuthorityVerdict,
    /// Algebraic contract traits (`idempotencyKey`, `compensates`, `id`).
    pub traits: AuthorityVerdict,
}

impl AuthorityDimensions {
    /// Returns dimensions initialized to [`AuthorityVerdict::Unchanged`].
    #[must_use]
    pub const fn unchanged() -> Self {
        Self {
            modes: AuthorityVerdict::Unchanged,
            input: AuthorityVerdict::Unchanged,
            output: AuthorityVerdict::Unchanged,
            error: AuthorityVerdict::Unchanged,
            reads: AuthorityVerdict::Unchanged,
            changes: AuthorityVerdict::Unchanged,
            traits: AuthorityVerdict::Unchanged,
        }
    }

    /// Returns the highest-severity verdict across all seven dimensions.
    #[must_use]
    pub fn max_verdict(self) -> AuthorityVerdict {
        self.modes
            .max(self.input)
            .max(self.output)
            .max(self.error)
            .max(self.reads)
            .max(self.changes)
            .max(self.traits)
    }

    /// Merges two per-dimension reports by taking the per-dimension lattice join.
    #[must_use]
    pub fn join(self, other: Self) -> Self {
        Self {
            modes: self.modes.max(other.modes),
            input: self.input.max(other.input),
            output: self.output.max(other.output),
            error: self.error.max(other.error),
            reads: self.reads.max(other.reads),
            changes: self.changes.max(other.changes),
            traits: self.traits.max(other.traits),
        }
    }
}

/// Exhaustive static authority diff between two versions of one contract.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractAuthorityDiff {
    /// Overall verdict across all dimensions.
    pub verdict: AuthorityVerdict,
    /// Whether callers built for `before` can break when served by `after`.
    pub caller_breaking: bool,
    /// Independent per-dimension verdicts.
    pub dimensions: AuthorityDimensions,
    /// Sorted, deduplicated reasons why monotonicity could not be proved.
    pub indeterminate_reasons: Vec<IndeterminateReason>,
}

/// Classifies every seam dimension between `before` and `after` contracts
/// independently without short-circuiting mixed edits.
#[must_use]
pub fn classify_contract_diff(
    before: &InteractionContract,
    after: &InteractionContract,
) -> ContractAuthorityDiff {
    let mut reasons = BTreeSet::new();

    let input = classify_input_schema(before.input_schema(), after.input_schema());
    reasons.extend(input.reasons);

    let output = classify_output_schema(
        before.output_schema(),
        after.output_schema(),
        "outputSchema",
    );
    reasons.extend(output.reasons);

    let error = classify_error_schema(before.error_schema(), after.error_schema());
    reasons.extend(error.reasons);

    let reads = classify_footprint_diff(before.reads(), after.reads());
    reasons.extend(reads.reasons);

    let changes = classify_footprint_diff(before.changes(), after.changes());
    reasons.extend(changes.reasons);

    let traits = classify_traits_diff(before, after);

    let dimensions = AuthorityDimensions {
        modes: AuthorityVerdict::Unchanged,
        input: input.verdict,
        output: output.verdict,
        error: error.verdict,
        reads: reads.verdict,
        changes: changes.verdict,
        traits: traits.0,
    };

    let caller_breaking = input.caller_breaking
        || output.caller_breaking
        || error.caller_breaking
        || reads.caller_breaking
        || changes.caller_breaking
        || traits.1;

    ContractAuthorityDiff {
        verdict: dimensions.max_verdict(),
        caller_breaking,
        dimensions,
        indeterminate_reasons: reasons.into_iter().collect(),
    }
}

impl InteractionContract {
    /// Classifies authority evolution from `self` (`before`) to `after`.
    #[must_use]
    pub fn classify_diff(&self, after: &Self) -> ContractAuthorityDiff {
        classify_contract_diff(self, after)
    }
}

fn classify_error_schema(
    before: Option<&super::PortableSchema>,
    after: Option<&super::PortableSchema>,
) -> schema::SchemaDiffOutcome {
    match (before, after) {
        (None, None) => schema::SchemaDiffOutcome {
            verdict: AuthorityVerdict::Unchanged,
            caller_breaking: false,
            reasons: Vec::new(),
        },
        (Some(_), None) => schema::SchemaDiffOutcome {
            verdict: AuthorityVerdict::Narrowed,
            caller_breaking: false,
            reasons: Vec::new(),
        },
        (None, Some(_)) => schema::SchemaDiffOutcome {
            verdict: AuthorityVerdict::Widened,
            caller_breaking: true,
            reasons: Vec::new(),
        },
        (Some(before_schema), Some(after_schema)) => {
            classify_output_schema(before_schema, after_schema, "errorSchema")
        }
    }
}

fn classify_footprint_diff(before: &[String], after: &[String]) -> schema::SchemaDiffOutcome {
    if before == after {
        return schema::SchemaDiffOutcome {
            verdict: AuthorityVerdict::Unchanged,
            caller_breaking: false,
            reasons: Vec::new(),
        };
    }
    let extra_after: Vec<&String> = after
        .iter()
        .filter(|offered| {
            !before
                .iter()
                .any(|expected| footprint_subsumes(expected, offered))
        })
        .collect();
    if extra_after.is_empty() {
        return schema::SchemaDiffOutcome {
            verdict: AuthorityVerdict::Narrowed,
            caller_breaking: false,
            reasons: Vec::new(),
        };
    }
    let dropped_before: Vec<&String> = before
        .iter()
        .filter(|expected| {
            !after
                .iter()
                .any(|offered| footprint_subsumes(offered, expected))
        })
        .collect();
    let swapped = extra_after.iter().any(|after_entry| {
        let Some((after_skeleton, true)) = template_skeleton(after_entry) else {
            return false;
        };
        dropped_before.iter().any(|before_entry| {
            before_entry.as_str() != after_entry.as_str()
                && template_skeleton(before_entry).is_some_and(|(before_skeleton, has_slot)| {
                    has_slot && before_skeleton == after_skeleton
                })
        })
    });
    let mut reasons = Vec::new();
    if swapped {
        reasons.push(IndeterminateReason::TemplateSwapped);
    }
    schema::SchemaDiffOutcome {
        verdict: AuthorityVerdict::FootprintExpanded,
        caller_breaking: true,
        reasons,
    }
}

fn classify_traits_diff(
    before: &InteractionContract,
    after: &InteractionContract,
) -> (AuthorityVerdict, bool) {
    let mut verdict = AuthorityVerdict::Unchanged;
    let mut breaking = false;

    if before.id() != after.id() {
        verdict = verdict.max(AuthorityVerdict::Breaking);
        breaking = true;
    }
    match (before.idempotency_key(), after.idempotency_key()) {
        (None, None) => {}
        (Some(b), Some(a)) if b == a => {}
        (None, Some(_)) => {
            verdict = verdict.max(AuthorityVerdict::Narrowed);
        }
        (Some(_), _) => {
            verdict = verdict.max(AuthorityVerdict::Breaking);
            breaking = true;
        }
    }
    match (before.compensates(), after.compensates()) {
        (None, None) => {}
        (Some(b), Some(a)) if b == a => {}
        (None, Some(_)) => {
            verdict = verdict.max(AuthorityVerdict::Narrowed);
        }
        (Some(_), _) => {
            verdict = verdict.max(AuthorityVerdict::Breaking);
            breaking = true;
        }
    }
    (verdict, breaking)
}
