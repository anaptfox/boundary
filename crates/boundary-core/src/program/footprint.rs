//! Scoped footprint template validation, matching, and runtime resolution.

use serde_json::Value;

use super::{InteractionContract, PortableSchema, ProgramError, ProgramErrorCode};

mod placeholder;

#[allow(unreachable_pub)]
pub use placeholder::validate_footprint_placeholders;
pub(super) use placeholder::validate_footprint_placeholders_at;

#[derive(Debug, Eq, PartialEq)]
enum Part<'a> {
    Literal(&'a str),
    Slot(&'a str),
}

pub(super) fn valid_path(value: &str) -> bool {
    !value.is_empty()
        && value.split('.').all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        })
}

fn parse(value: &str) -> Option<Vec<Part<'_>>> {
    if !value.contains(['{', '}']) {
        return Some(vec![Part::Literal(value)]);
    }
    let mut parts = Vec::new();
    let mut rest = value;
    while let Some(open) = rest.find('{') {
        let (literal, after_open) = rest.split_at(open);
        if literal.contains('}') {
            return None;
        }
        if !literal.is_empty() {
            parts.push(Part::Literal(literal));
        }
        let after_open = &after_open[1..];
        let close = after_open.find('}')?;
        let (placeholder, after_close) = after_open.split_at(close);
        let path = placeholder.strip_prefix("input.")?;
        if !valid_path(path) {
            return None;
        }
        parts.push(Part::Slot(path));
        rest = &after_close[1..];
    }
    if rest.contains('}') {
        return None;
    }
    if !rest.is_empty() {
        parts.push(Part::Literal(rest));
    }
    if parts.iter().any(|part| matches!(part, Part::Slot(_))) {
        Some(parts)
    } else {
        None
    }
}

pub(super) fn validate_footprint(value: &str, path: &str) -> Result<(), ProgramError> {
    if value.trim() != value || value.is_empty() || parse(value).is_none() {
        return Err(ProgramError::new(
            ProgramErrorCode::InvalidFootprint,
            path,
            "footprint must be non-empty, trimmed text with valid {input.<path>} placeholders",
        ));
    }
    Ok(())
}

/// Returns the literal skeleton of a template (replacing every `{input.<path>}`
/// placeholder with `{}`) along with whether it contains any placeholder.
pub(super) fn template_skeleton(template: &str) -> Option<(String, bool)> {
    let parts = parse(template)?;
    let mut skeleton = String::with_capacity(template.len());
    let mut has_slot = false;
    for part in parts {
        match part {
            Part::Literal(text) => skeleton.push_str(text),
            Part::Slot(_) => {
                has_slot = true;
                skeleton.push_str("{}");
            }
        }
    }
    Some((skeleton, has_slot))
}

/// Returns whether `expected` covers the footprint declared by `offered`.
#[must_use]
pub fn footprint_subsumes(expected: &str, offered: &str) -> bool {
    if expected == offered {
        return true;
    }
    let Some(expected_parts) = parse(expected) else {
        return false;
    };
    let Some(offered_parts) = parse(offered) else {
        return false;
    };
    let expected_has_slots = expected_parts.iter().any(|p| matches!(p, Part::Slot(_)));
    let offered_has_slots = offered_parts.iter().any(|p| matches!(p, Part::Slot(_)));
    if !expected_has_slots {
        return offered.starts_with(expected)
            && offered
                .strip_prefix(expected)
                .is_some_and(|suffix| suffix.starts_with(':') && suffix.len() > 1);
    }
    if offered_has_slots {
        return false;
    }
    match_parts(&expected_parts, offered.as_bytes(), 0, 0)
}

fn match_parts(parts: &[Part<'_>], value: &[u8], part_index: usize, offset: usize) -> bool {
    if part_index == parts.len() {
        return offset == value.len();
    }
    match parts[part_index] {
        Part::Literal(literal) => {
            let bytes = literal.as_bytes();
            value
                .get(offset..)
                .is_some_and(|tail| tail.starts_with(bytes))
                && match_parts(parts, value, part_index + 1, offset + bytes.len())
        }
        Part::Slot(_) => {
            let Some(next) = parts.get(part_index + 1) else {
                return offset < value.len() && !value[offset..].contains(&b':');
            };
            match next {
                Part::Literal(literal) if !literal.is_empty() => {
                    let needle = literal.as_bytes();
                    (offset + 1..=value.len())
                        .filter(|end| {
                            value
                                .get(*end..)
                                .is_some_and(|tail| tail.starts_with(needle))
                        })
                        .any(|end| {
                            !value[offset..end].contains(&b':')
                                && match_parts(parts, value, part_index + 1, end)
                        })
                }
                Part::Slot(_) => {
                    let end = value[offset..]
                        .iter()
                        .position(|byte| *byte == b':')
                        .map_or(value.len(), |length| offset + length);
                    (offset + 1..=end)
                        .any(|candidate| match_parts(parts, value, part_index + 1, candidate))
                }
                Part::Literal(_) => {
                    let end = value[offset..]
                        .iter()
                        .position(|byte| *byte == b':')
                        .map_or(value.len(), |length| offset + length);
                    end > offset && match_parts(parts, value, part_index + 1, end)
                }
            }
        }
    }
}

/// Resolves scoped footprint templates against one JSON input value, failing
/// closed when any placeholder cannot resolve to a non-empty scalar.
///
/// # Errors
///
/// Returns [`ProgramError`] with [`ProgramErrorCode::InvalidFootprint`] if a
/// template is malformed, or [`ProgramErrorCode::UnresolvedFootprintPlaceholder`]
/// when any `{input.path}` placeholder resolves to a missing, null, empty
/// string, or non-scalar value.
#[allow(unreachable_pub)]
pub fn try_resolve_footprints(
    templates: &[String],
    input: &Value,
) -> Result<Vec<String>, ProgramError> {
    let mut resolved = Vec::with_capacity(templates.len());
    for (index, template) in templates.iter().enumerate() {
        let entry_path = format!("footprint[{index}]");
        validate_footprint(template, &entry_path)?;
        let Some(parts) = parse(template) else {
            return Err(ProgramError::new(
                ProgramErrorCode::InvalidFootprint,
                entry_path,
                "footprint must be non-empty, trimmed text with valid {input.<path>} placeholders",
            ));
        };
        let mut output = String::with_capacity(template.len());
        for part in parts {
            match part {
                Part::Literal(literal) => output.push_str(literal),
                Part::Slot(dotted) => {
                    let Some(value) = lookup(input, dotted) else {
                        return Err(ProgramError::new(
                            ProgramErrorCode::UnresolvedFootprintPlaceholder,
                            format!("{entry_path}.{{input.{dotted}}}"),
                            format!("footprint placeholder `{{input.{dotted}}}` is missing"),
                        ));
                    };
                    match value {
                        Value::String(text) if !text.is_empty() => output.push_str(text),
                        Value::Number(number) => output.push_str(&number.to_string()),
                        Value::Bool(flag) => output.push_str(&flag.to_string()),
                        _ => {
                            return Err(ProgramError::new(
                                ProgramErrorCode::UnresolvedFootprintPlaceholder,
                                format!("{entry_path}.{{input.{dotted}}}"),
                                format!(
                                    "footprint placeholder `{{input.{dotted}}}` must resolve to a non-empty scalar value"
                                ),
                            ));
                        }
                    }
                }
            }
        }
        resolved.push(output);
    }
    resolved.sort_by(|left, right| left.as_bytes().cmp(right.as_bytes()));
    resolved.dedup();
    Ok(resolved)
}

/// Resolves scoped footprint templates against one JSON input value.
///
/// Prefer [`try_resolve_footprints`] for fail-closed v1 enforcement; this
/// signature is retained until lifecycle observation switches to fallible
/// resolution.
#[must_use]
pub fn resolve_footprints(templates: &[String], input: &Value) -> Vec<String> {
    let mut resolved = Vec::new();
    for template in templates {
        let Some(parts) = parse(template) else {
            resolved.push(template.clone());
            continue;
        };
        if !parts.iter().any(|part| matches!(part, Part::Slot(_))) {
            resolved.push(template.clone());
            continue;
        }
        let mut output = String::new();
        let mut failed = false;
        for part in parts {
            match part {
                Part::Literal(literal) => output.push_str(literal),
                Part::Slot(dotted) => match lookup(input, dotted) {
                    Some(Value::String(value)) if !value.is_empty() => output.push_str(value),
                    Some(Value::Number(value)) => output.push_str(&value.to_string()),
                    Some(Value::Bool(value)) => output.push_str(&value.to_string()),
                    _ => {
                        failed = true;
                        break;
                    }
                },
            }
        }
        if failed {
            let coarse = template.split(':').next().unwrap_or_default();
            resolved.push(if !coarse.is_empty() && !coarse.contains('{') {
                coarse.to_owned()
            } else {
                template.clone()
            });
        } else {
            resolved.push(output);
        }
    }
    resolved.sort_by(|left, right| left.as_bytes().cmp(right.as_bytes()));
    resolved.dedup();
    resolved
}

impl InteractionContract {
    /// Validates that every `{input.path}` placeholder in this contract's
    /// `reads` and `changes` targets a required non-nullable scalar in its
    /// `inputSchema`.
    ///
    /// # Errors
    ///
    /// Returns [`ProgramError`] with
    /// [`ProgramErrorCode::InvalidFootprintPlaceholderSchema`] when any
    /// placeholder is not backed by a required scalar property.
    pub fn validate_footprint_placeholders(&self) -> Result<(), ProgramError> {
        validate_footprint_placeholders_at(self.reads(), self.input_schema(), "contract.reads")?;
        validate_footprint_placeholders_at(self.changes(), self.input_schema(), "contract.changes")
    }

    /// Validates arbitrary footprint templates against an explicit
    /// `input_schema`.
    ///
    /// # Errors
    ///
    /// Returns [`ProgramError`] for malformed templates or invalid placeholder
    /// targets.
    pub fn validate_templates_against_schema(
        templates: &[String],
        input_schema: &PortableSchema,
    ) -> Result<(), ProgramError> {
        validate_footprint_placeholders(templates, input_schema)
    }

    /// Resolves scoped footprint templates against one JSON input value,
    /// failing closed when any placeholder cannot resolve to a non-empty
    /// scalar.
    ///
    /// # Errors
    ///
    /// Returns [`ProgramError`] with
    /// [`ProgramErrorCode::UnresolvedFootprintPlaceholder`] when a placeholder
    /// cannot be resolved to a non-empty scalar.
    pub fn try_resolve_footprints(
        templates: &[String],
        input: &Value,
    ) -> Result<Vec<String>, ProgramError> {
        try_resolve_footprints(templates, input)
    }
}

fn lookup<'a>(input: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(input, |value, key| value.get(key))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_subsumption_matches_templates_and_concrete_scopes() {
        assert!(footprint_subsumes("documents", "documents:{input.id}"));
        assert!(footprint_subsumes("documents", "documents:doc-1"));
        assert!(footprint_subsumes(
            "documents:{input.id}",
            "documents:doc-1"
        ));
        assert!(!footprint_subsumes(
            "documents:doc-1",
            "documents:{input.id}"
        ));
        assert!(footprint_subsumes(
            "org:{input.org}:doc:{input.id}",
            "org:acme:doc:99"
        ));
        assert!(footprint_subsumes("{input.first}{input.second}", "xy"));
    }

    #[test]
    fn fail_closed_resolution_rejects_missing_null_empty_and_non_scalar() {
        let ok = try_resolve_footprints(
            &[
                "doc:{input.id}".to_owned(),
                "org:{input.org.id}:doc:{input.id}".to_owned(),
            ],
            &serde_json::json!({"org":{"id":"acme"},"id":12}),
        );
        assert_eq!(
            ok,
            Ok(vec!["doc:12".to_owned(), "org:acme:doc:12".to_owned()])
        );

        for (template, input) in [
            ("document:{input.id}", serde_json::json!({"id": null})),
            ("document:{input.missing}", serde_json::json!({})),
            ("document:{input.id}", serde_json::json!({"id": ""})),
            (
                "document:{input.id}",
                serde_json::json!({"id": {"nested": 1}}),
            ),
            ("document:{input.id}", serde_json::json!({"id": [1, 2]})),
        ] {
            let err = try_resolve_footprints(&[template.to_owned()], &input);
            assert!(
                err.as_ref()
                    .is_err_and(|e| e.code() == ProgramErrorCode::UnresolvedFootprintPlaceholder),
                "{template} with {input}: {err:?}"
            );
        }
    }
}
