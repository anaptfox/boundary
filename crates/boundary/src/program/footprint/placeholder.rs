//! Compile-time validation of `{input.path}` footprint placeholders against an
//! interaction's `inputSchema`.

use serde_json::Value;

use super::{Part, parse, validate_footprint};
use crate::program::{
    PortableSchema, ProgramError, ProgramErrorCode, SchemaType, schema::SchemaAst,
};

/// Validates that every `{input.path}` placeholder in `templates` references a
/// required, non-nullable scalar (`string`, `integer`, `number`, or `boolean`)
/// property in `input_schema`.
///
/// # Errors
///
/// Returns [`ProgramError`] with [`ProgramErrorCode::InvalidFootprint`] for a
/// malformed template, or [`ProgramErrorCode::InvalidFootprintPlaceholderSchema`]
/// when a placeholder points to a missing, optional, nullable, or non-scalar
/// property.
#[allow(unreachable_pub)]
pub fn validate_footprint_placeholders(
    templates: &[String],
    input_schema: &PortableSchema,
) -> Result<(), ProgramError> {
    validate_footprint_placeholders_at(templates, input_schema, "footprint")
}

pub(in crate::program) fn validate_footprint_placeholders_at(
    templates: &[String],
    input_schema: &PortableSchema,
    base_path: &str,
) -> Result<(), ProgramError> {
    for (index, template) in templates.iter().enumerate() {
        let entry_path = format!("{base_path}[{index}]");
        validate_footprint(template, &entry_path)?;
        let Some(parts) = parse(template) else {
            return Err(ProgramError::new(
                ProgramErrorCode::InvalidFootprint,
                entry_path,
                "footprint must be non-empty, trimmed text with valid {input.<path>} placeholders",
            ));
        };
        for part in parts {
            if let Part::Slot(dotted) = part {
                let segments: Vec<&str> = dotted.split('.').collect();
                if !schema_guarantees_required_scalar(input_schema.ast(), &segments) {
                    return Err(ProgramError::new(
                        ProgramErrorCode::InvalidFootprintPlaceholderSchema,
                        format!("{entry_path}.{{input.{dotted}}}"),
                        format!(
                            "footprint placeholder `{{input.{dotted}}}` must target a required non-nullable scalar property in inputSchema"
                        ),
                    ));
                }
            }
        }
    }
    Ok(())
}

fn is_json_scalar(value: &Value) -> bool {
    matches!(value, Value::String(_) | Value::Number(_) | Value::Bool(_))
}

fn schema_is_guaranteed_scalar(schema: &SchemaAst) -> bool {
    match schema.schema_type {
        Some(
            SchemaType::String | SchemaType::Integer | SchemaType::Number | SchemaType::Boolean,
        ) => return true,
        Some(SchemaType::Null | SchemaType::Object | SchemaType::Array) => return false,
        None => {}
    }
    if let Some(constant) = &schema.constant {
        return is_json_scalar(constant);
    }
    if let Some(values) = &schema.enumeration {
        return !values.is_empty() && values.iter().all(is_json_scalar);
    }
    if !schema.all_of.is_empty() && schema.all_of.iter().any(schema_is_guaranteed_scalar) {
        return true;
    }
    if !schema.any_of.is_empty() && schema.any_of.iter().all(schema_is_guaranteed_scalar) {
        return true;
    }
    if !schema.one_of.is_empty() && schema.one_of.iter().all(schema_is_guaranteed_scalar) {
        return true;
    }
    false
}

fn collect_conjuncts<'a>(schema: &'a SchemaAst, out: &mut Vec<&'a SchemaAst>) {
    out.push(schema);
    for branch in &schema.all_of {
        collect_conjuncts(branch, out);
    }
}

fn schema_guarantees_required_scalar(schema: &SchemaAst, segments: &[&str]) -> bool {
    let Some((&head, tail)) = segments.split_first() else {
        return schema_is_guaranteed_scalar(schema);
    };
    let mut conjuncts = Vec::new();
    collect_conjuncts(schema, &mut conjuncts);
    let is_object = conjuncts
        .iter()
        .any(|node| node.schema_type == Some(SchemaType::Object));
    let is_required = conjuncts.iter().any(|node| node.required.contains(head));
    if is_object
        && is_required
        && conjuncts
            .iter()
            .filter_map(|node| node.properties.get(head))
            .any(|property| schema_guarantees_required_scalar(property, tail))
    {
        return true;
    }
    if !schema.any_of.is_empty()
        && schema
            .any_of
            .iter()
            .all(|branch| schema_guarantees_required_scalar(branch, segments))
    {
        return true;
    }
    if !schema.one_of.is_empty()
        && schema
            .one_of
            .iter()
            .all(|branch| schema_guarantees_required_scalar(branch, segments))
    {
        return true;
    }
    false
}
