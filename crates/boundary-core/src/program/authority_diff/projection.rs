//! Projection surface authority diff classification.
// Public items here are re-exported from `lib.rs` during Wave 2 integration.
#![allow(unreachable_pub, dead_code)]

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use super::{AuthorityDimensions, AuthorityVerdict, IndeterminateReason, classify_contract_diff};
use crate::program::InteractionContract;

/// Realization mode token for projection authority diffs.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectionMode {
    /// Direct execution.
    Direct,
    /// Controlled request creation.
    Request,
}

impl ProjectionMode {
    /// Parses `"direct"` or `"request"`.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "direct" => Some(Self::Direct),
            "request" => Some(Self::Request),
            _ => None,
        }
    }
}

/// Set of realization modes selected for one projected interaction (may be empty
/// when absent from a projection).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct ProjectionModeSet {
    direct: bool,
    request: bool,
}

impl ProjectionModeSet {
    /// An empty mode set (interaction absent from the projection).
    #[must_use]
    pub const fn empty() -> Self {
        Self {
            direct: false,
            request: false,
        }
    }

    /// Direct execution only.
    #[must_use]
    pub const fn direct() -> Self {
        Self {
            direct: true,
            request: false,
        }
    }

    /// Request mode only.
    #[must_use]
    pub const fn request() -> Self {
        Self {
            direct: false,
            request: true,
        }
    }

    /// Both direct and request modes.
    #[must_use]
    pub const fn direct_and_request() -> Self {
        Self {
            direct: true,
            request: true,
        }
    }

    /// Builds a mode set from a slice of [`ProjectionMode`] values.
    #[must_use]
    pub fn from_modes(modes: &[ProjectionMode]) -> Self {
        let mut set = Self::empty();
        for mode in modes {
            match mode {
                ProjectionMode::Direct => set.direct = true,
                ProjectionMode::Request => set.request = true,
            }
        }
        set
    }

    /// Builds a mode set from mode name tokens (`"direct"`, `"request"`).
    #[must_use]
    pub fn from_mode_names(modes: &[&str]) -> Option<Self> {
        let mut set = Self::empty();
        for name in modes {
            match ProjectionMode::parse(name)? {
                ProjectionMode::Direct => set.direct = true,
                ProjectionMode::Request => set.request = true,
            }
        }
        Some(set)
    }

    /// Returns whether no mode is enabled.
    #[must_use]
    pub const fn is_empty(self) -> bool {
        !self.direct && !self.request
    }
}

/// One interaction entry supplied to [`classify_projection_diff`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ProjectionDiffEntry<'a> {
    /// Interaction identifier or durable projection alias.
    pub id: &'a str,
    /// Realization modes exposed for this interaction.
    pub modes: ProjectionModeSet,
    /// Optional contract backing this interaction for combined contract + mode diffing.
    pub contract: Option<&'a InteractionContract>,
}

/// Exhaustive authority diff for one interaction inside a projection diff.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionInteractionDiff {
    /// Interaction identifier or alias.
    pub id: String,
    /// Overall verdict for this interaction.
    pub verdict: AuthorityVerdict,
    /// Whether callers built for `before` can break under `after`.
    pub caller_breaking: bool,
    /// Independent per-dimension verdicts.
    pub dimensions: AuthorityDimensions,
    /// Sorted, deduplicated indeterminate reasons.
    pub indeterminate_reasons: Vec<IndeterminateReason>,
}

/// Exhaustive static authority diff between two projection surfaces.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionAuthorityDiff {
    /// Overall verdict across all interactions in the projection diff.
    pub verdict: AuthorityVerdict,
    /// Whether callers built for `before` can break under `after`.
    pub caller_breaking: bool,
    /// Per-dimension lattice join across all interactions.
    pub dimensions: AuthorityDimensions,
    /// Sorted, deduplicated indeterminate reasons across all interactions.
    pub indeterminate_reasons: Vec<IndeterminateReason>,
    /// Per-interaction reports in UTF-8 identifier order.
    pub interactions: Vec<ProjectionInteractionDiff>,
}

/// Classifies authority evolution across two projection surfaces, checking
/// both mode transitions and (when supplied) underlying contract diffs.
#[must_use]
pub fn classify_projection_diff(
    before: &[ProjectionDiffEntry<'_>],
    after: &[ProjectionDiffEntry<'_>],
) -> ProjectionAuthorityDiff {
    let before_map: BTreeMap<&str, &ProjectionDiffEntry<'_>> =
        before.iter().map(|entry| (entry.id, entry)).collect();
    let after_map: BTreeMap<&str, &ProjectionDiffEntry<'_>> =
        after.iter().map(|entry| (entry.id, entry)).collect();
    let mut all_ids = BTreeSet::new();
    all_ids.extend(before_map.keys().copied());
    all_ids.extend(after_map.keys().copied());

    let mut overall_dimensions = AuthorityDimensions::unchanged();
    let mut overall_breaking = false;
    let mut overall_reasons = BTreeSet::new();
    let mut interactions = Vec::with_capacity(all_ids.len());

    for id in all_ids {
        let before_entry = before_map.get(id).copied();
        let after_entry = after_map.get(id).copied();
        let before_modes = before_entry.map_or(ProjectionModeSet::empty(), |entry| entry.modes);
        let after_modes = after_entry.map_or(ProjectionModeSet::empty(), |entry| entry.modes);
        let (mode_verdict, mode_breaking) = classify_mode_transition(before_modes, after_modes);

        let mut dimensions = AuthorityDimensions {
            modes: mode_verdict,
            ..AuthorityDimensions::unchanged()
        };
        let mut caller_breaking = mode_breaking;
        let mut reasons = Vec::new();

        if !before_modes.is_empty()
            && !after_modes.is_empty()
            && let (Some(b_contract), Some(a_contract)) = (
                before_entry.and_then(|entry| entry.contract),
                after_entry.and_then(|entry| entry.contract),
            )
        {
            let contract_diff = classify_contract_diff(b_contract, a_contract);
            dimensions = dimensions.join(contract_diff.dimensions);
            caller_breaking = caller_breaking || contract_diff.caller_breaking;
            reasons = contract_diff.indeterminate_reasons;
        }

        let verdict = dimensions.max_verdict();
        overall_dimensions = overall_dimensions.join(dimensions);
        overall_breaking = overall_breaking || caller_breaking;
        overall_reasons.extend(reasons.iter().copied());

        interactions.push(ProjectionInteractionDiff {
            id: id.to_owned(),
            verdict,
            caller_breaking,
            dimensions,
            indeterminate_reasons: reasons,
        });
    }

    ProjectionAuthorityDiff {
        verdict: overall_dimensions.max_verdict(),
        caller_breaking: overall_breaking,
        dimensions: overall_dimensions,
        indeterminate_reasons: overall_reasons.into_iter().collect(),
        interactions,
    }
}

/// Classifies a single interaction's mode transition between two projections.
#[must_use]
pub fn classify_projection_modes_diff(
    before: ProjectionModeSet,
    after: ProjectionModeSet,
) -> ProjectionAuthorityDiff {
    let before_entries = [ProjectionDiffEntry {
        id: "interaction",
        modes: before,
        contract: None,
    }];
    let after_entries = [ProjectionDiffEntry {
        id: "interaction",
        modes: after,
        contract: None,
    }];
    classify_projection_diff(&before_entries, &after_entries)
}

impl InteractionContract {
    /// Classifies a projection mode transition given mode token slices
    /// (`"direct"`, `"request"`). Returns `None` if an unrecognized mode token
    /// is supplied.
    #[must_use]
    pub fn classify_projection_mode_names(
        before: &[&str],
        after: &[&str],
    ) -> Option<ProjectionAuthorityDiff> {
        let before_set = ProjectionModeSet::from_mode_names(before)?;
        let after_set = ProjectionModeSet::from_mode_names(after)?;
        Some(classify_projection_modes_diff(before_set, after_set))
    }
}

fn classify_mode_transition(
    before: ProjectionModeSet,
    after: ProjectionModeSet,
) -> (AuthorityVerdict, bool) {
    if before == after {
        return (AuthorityVerdict::Unchanged, false);
    }
    if before.is_empty() {
        return (AuthorityVerdict::Widened, false);
    }
    if after.is_empty() {
        return (AuthorityVerdict::Narrowed, true);
    }
    let dropped_mode = (before.direct && !after.direct) || (before.request && !after.request);
    if !before.direct && after.direct {
        return (AuthorityVerdict::ModeEscalated, dropped_mode);
    }
    if before.direct && !after.direct {
        return (AuthorityVerdict::Narrowed, true);
    }
    if !before.request && after.request {
        return (AuthorityVerdict::Widened, dropped_mode);
    }
    (AuthorityVerdict::Narrowed, dropped_mode)
}
