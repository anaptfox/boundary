//! Schema-level diff helpers for [`super::classify_contract_diff`].

use std::collections::BTreeSet;

use super::{AuthorityVerdict, IndeterminateReason};
use crate::program::{
    PortableSchema,
    schema::{AdditionalProperties, Items, SchemaAst},
    schema_compatibility::{accepts_every, ast_accepts_every},
};

pub(super) struct SchemaDiffOutcome {
    pub(super) verdict: AuthorityVerdict,
    pub(super) caller_breaking: bool,
    pub(super) reasons: Vec<IndeterminateReason>,
}

pub(super) fn classify_input_schema(
    before: &PortableSchema,
    after: &PortableSchema,
) -> SchemaDiffOutcome {
    if before == after {
        return unchanged();
    }
    let after_accepts_before = accepts_every(after, before, "inputSchema", false).is_compatible();
    let before_accepts_after = accepts_every(before, after, "inputSchema", false).is_compatible();
    let caller_breaking = !after_accepts_before;
    match (after_accepts_before, before_accepts_after) {
        (true, true) => unchanged(),
        (true, false) => SchemaDiffOutcome {
            verdict: AuthorityVerdict::Widened,
            caller_breaking: false,
            reasons: Vec::new(),
        },
        (false, true) => SchemaDiffOutcome {
            verdict: AuthorityVerdict::Narrowed,
            caller_breaking: true,
            reasons: Vec::new(),
        },
        (false, false) => {
            let mut reasons = BTreeSet::new();
            collect_indeterminate_reasons(before.ast(), after.ast(), false, &mut reasons);
            let widened = has_strict_input_widening(before.ast(), after.ast());
            let verdict = if widened {
                AuthorityVerdict::Widened
            } else if !reasons.is_empty() {
                AuthorityVerdict::Indeterminate
            } else {
                AuthorityVerdict::Breaking
            };
            SchemaDiffOutcome {
                verdict,
                caller_breaking,
                reasons: reasons.into_iter().collect(),
            }
        }
    }
}

pub(super) fn classify_output_schema(
    before: &PortableSchema,
    after: &PortableSchema,
    path: &str,
) -> SchemaDiffOutcome {
    if before == after {
        return unchanged();
    }
    let before_accepts_after = accepts_every(before, after, path, true).is_compatible();
    let after_accepts_before = accepts_every(after, before, path, true).is_compatible();
    let caller_breaking = !before_accepts_after;
    match (before_accepts_after, after_accepts_before) {
        (true, true) => unchanged(),
        (true, false) => SchemaDiffOutcome {
            verdict: AuthorityVerdict::Narrowed,
            caller_breaking: false,
            reasons: Vec::new(),
        },
        (false, true) => SchemaDiffOutcome {
            verdict: AuthorityVerdict::Widened,
            caller_breaking: true,
            reasons: Vec::new(),
        },
        (false, false) => {
            let mut reasons = BTreeSet::new();
            collect_indeterminate_reasons(before.ast(), after.ast(), true, &mut reasons);
            let widened = has_output_widening(before.ast(), after.ast());
            let verdict = if widened {
                AuthorityVerdict::Widened
            } else if !reasons.is_empty() {
                AuthorityVerdict::Indeterminate
            } else {
                AuthorityVerdict::Breaking
            };
            SchemaDiffOutcome {
                verdict,
                caller_breaking,
                reasons: reasons.into_iter().collect(),
            }
        }
    }
}

const fn unchanged() -> SchemaDiffOutcome {
    SchemaDiffOutcome {
        verdict: AuthorityVerdict::Unchanged,
        caller_breaking: false,
        reasons: Vec::new(),
    }
}

fn strictly_wider(wider: &SchemaAst, narrower: &SchemaAst, ignore_extras: bool) -> bool {
    ast_accepts_every(wider, narrower, "schema", ignore_extras)
        && !ast_accepts_every(narrower, wider, "schema", ignore_extras)
}

fn additional_opened(
    before: Option<&AdditionalProperties>,
    after: Option<&AdditionalProperties>,
    ignore_extras: bool,
) -> bool {
    match (before, after) {
        (
            Some(AdditionalProperties::Allowed(false)),
            None | Some(AdditionalProperties::Allowed(true) | AdditionalProperties::Schema(_)),
        )
        | (
            Some(AdditionalProperties::Schema(_)),
            None | Some(AdditionalProperties::Allowed(true)),
        ) => true,
        (Some(AdditionalProperties::Schema(b)), Some(AdditionalProperties::Schema(a))) => {
            strictly_wider(a, b, ignore_extras)
        }
        _ => false,
    }
}

fn has_strict_input_widening(before: &SchemaAst, after: &SchemaAst) -> bool {
    if before == after {
        return false;
    }
    if additional_opened(before.additional.as_ref(), after.additional.as_ref(), false) {
        return true;
    }
    if before
        .required
        .iter()
        .any(|name| !after.required.contains(name) && after.properties.contains_key(name))
    {
        return true;
    }
    if matches!(
        before.additional,
        Some(AdditionalProperties::Allowed(false))
    ) && after
        .properties
        .keys()
        .any(|name| !before.properties.contains_key(name) && !after.required.contains(name))
    {
        return true;
    }
    for (name, b_prop) in &before.properties {
        if let Some(a_prop) = after.properties.get(name)
            && (strictly_wider(a_prop, b_prop, false) || has_strict_input_widening(b_prop, a_prop))
        {
            return true;
        }
    }
    if let (Some(Items::Schema(b_items)), Some(Items::Schema(a_items))) =
        (&before.items, &after.items)
        && (strictly_wider(a_items, b_items, false) || has_strict_input_widening(b_items, a_items))
    {
        return true;
    }
    before
        .prefix_items
        .iter()
        .zip(&after.prefix_items)
        .any(|(b_item, a_item)| {
            strictly_wider(a_item, b_item, false) || has_strict_input_widening(b_item, a_item)
        })
}

fn has_output_widening(before: &SchemaAst, after: &SchemaAst) -> bool {
    if before == after {
        return false;
    }
    if matches!(
        before.additional,
        Some(AdditionalProperties::Allowed(false))
    ) {
        if after
            .properties
            .keys()
            .any(|name| !before.properties.contains_key(name))
        {
            return true;
        }
        if !matches!(after.additional, Some(AdditionalProperties::Allowed(false))) {
            return true;
        }
    }
    if additional_opened(before.additional.as_ref(), after.additional.as_ref(), true) {
        return true;
    }
    for (name, b_prop) in &before.properties {
        if let Some(a_prop) = after.properties.get(name)
            && (strictly_wider(a_prop, b_prop, true) || has_output_widening(b_prop, a_prop))
        {
            return true;
        }
    }
    if matches!(before.items, Some(Items::Forbidden))
        && !matches!(after.items, Some(Items::Forbidden))
    {
        return true;
    }
    if let (Some(Items::Schema(b_items)), Some(Items::Schema(a_items))) =
        (&before.items, &after.items)
        && (strictly_wider(a_items, b_items, true) || has_output_widening(b_items, a_items))
    {
        return true;
    }
    before
        .prefix_items
        .iter()
        .zip(&after.prefix_items)
        .any(|(b_item, a_item)| {
            strictly_wider(a_item, b_item, true) || has_output_widening(b_item, a_item)
        })
}

fn collect_indeterminate_reasons(
    before: &SchemaAst,
    after: &SchemaAst,
    ignore_extras: bool,
    out: &mut BTreeSet<IndeterminateReason>,
) {
    if before == after {
        return;
    }
    if ast_accepts_every(before, after, "schema", ignore_extras)
        || ast_accepts_every(after, before, "schema", ignore_extras)
    {
        return;
    }
    if before.pattern.is_some() && after.pattern.is_some() && before.pattern != after.pattern {
        out.insert(IndeterminateReason::PatternChanged);
    }
    if before.not != after.not {
        out.insert(IndeterminateReason::NotSchemaChanged);
    }
    if range_shifted(before, after) {
        out.insert(IndeterminateReason::RangeShifted);
    }
    collect_combinator_reasons(before, after, ignore_extras, out);

    for (name, b_prop) in &before.properties {
        if let Some(a_prop) = after.properties.get(name) {
            collect_indeterminate_reasons(b_prop, a_prop, ignore_extras, out);
        }
    }
    if let (Some(AdditionalProperties::Schema(b_add)), Some(AdditionalProperties::Schema(a_add))) =
        (&before.additional, &after.additional)
    {
        collect_indeterminate_reasons(b_add, a_add, ignore_extras, out);
    }
    if let (Some(b_names), Some(a_names)) = (&before.property_names, &after.property_names) {
        collect_indeterminate_reasons(b_names, a_names, ignore_extras, out);
    }
    if let (Some(Items::Schema(b_items)), Some(Items::Schema(a_items))) =
        (&before.items, &after.items)
    {
        collect_indeterminate_reasons(b_items, a_items, ignore_extras, out);
    }
    for (b_item, a_item) in before.prefix_items.iter().zip(&after.prefix_items) {
        collect_indeterminate_reasons(b_item, a_item, ignore_extras, out);
    }
}

fn collect_combinator_reasons(
    before: &SchemaAst,
    after: &SchemaAst,
    ignore_extras: bool,
    out: &mut BTreeSet<IndeterminateReason>,
) {
    let combinators_differ = before.any_of != after.any_of
        || before.one_of != after.one_of
        || before.all_of != after.all_of;
    if !combinators_differ {
        return;
    }
    let before_count = out.len();
    let pairs = [
        (&before.any_of, &after.any_of),
        (&before.one_of, &after.one_of),
        (&before.all_of, &after.all_of),
    ];
    let mut structure_changed = false;
    for (b_list, a_list) in pairs {
        if b_list.len() != a_list.len() {
            structure_changed = true;
            continue;
        }
        for (b_branch, a_branch) in b_list.iter().zip(a_list) {
            collect_indeterminate_reasons(b_branch, a_branch, ignore_extras, out);
        }
    }
    if structure_changed || out.len() == before_count {
        out.insert(IndeterminateReason::CombinatorChanged);
    }
}

fn range_shifted(before: &SchemaAst, after: &SchemaAst) -> bool {
    numeric_range_shifted(before, after)
        || u64_range_shifted(
            before.min_length,
            before.max_length,
            after.min_length,
            after.max_length,
        )
        || u64_range_shifted(
            before.min_items,
            before.max_items,
            after.min_items,
            after.max_items,
        )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BoundDirection {
    Same,
    Tightened,
    Loosened,
}

fn lower_direction<T: PartialOrd>(before: Option<T>, after: Option<T>) -> BoundDirection {
    match (before, after) {
        (None, Some(_)) => BoundDirection::Tightened,
        (Some(_), None) => BoundDirection::Loosened,
        (Some(b), Some(a)) if a > b => BoundDirection::Tightened,
        (Some(b), Some(a)) if a < b => BoundDirection::Loosened,
        (None, None) | (Some(_), Some(_)) => BoundDirection::Same,
    }
}

fn upper_direction<T: PartialOrd>(before: Option<T>, after: Option<T>) -> BoundDirection {
    match (before, after) {
        (None, Some(_)) => BoundDirection::Tightened,
        (Some(_), None) => BoundDirection::Loosened,
        (Some(b), Some(a)) if a < b => BoundDirection::Tightened,
        (Some(b), Some(a)) if a > b => BoundDirection::Loosened,
        (None, None) | (Some(_), Some(_)) => BoundDirection::Same,
    }
}

fn u64_range_shifted(
    b_min: Option<u64>,
    b_max: Option<u64>,
    a_min: Option<u64>,
    a_max: Option<u64>,
) -> bool {
    let low = lower_direction(b_min, a_min);
    let high = upper_direction(b_max, a_max);
    matches!(
        (low, high),
        (BoundDirection::Tightened, BoundDirection::Loosened)
            | (BoundDirection::Loosened, BoundDirection::Tightened)
    )
}

fn numeric_range_shifted(before: &SchemaAst, after: &SchemaAst) -> bool {
    let directions = [
        lower_direction(before.minimum, after.minimum),
        lower_direction(before.exclusive_minimum, after.exclusive_minimum),
        upper_direction(before.maximum, after.maximum),
        upper_direction(before.exclusive_maximum, after.exclusive_maximum),
    ];
    let has_tightened = directions.contains(&BoundDirection::Tightened);
    let has_loosened = directions.contains(&BoundDirection::Loosened);
    has_tightened && has_loosened
}
