//! Static, zero-payload schema validation failure path projection.
//!
//! Projects a schema validation failure onto a sanitized `schema_path` and a
//! closed [`SchemaValidationRule`] token so zero-payload seam telemetry never
//! leaks unknown object keys, dynamic record keys, array indices, or raw input
//! values.
// Public items here are re-exported from `lib.rs` during Wave 2 integration.
#![allow(unreachable_pub)]

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    PortableSchema, SchemaType, canonical_json,
    schema::{AdditionalProperties, Items, SchemaAst, portable_equal},
};

/// Closed set of portable JSON Schema validation rule tokens emitted by
/// zero-payload telemetry.
#[allow(unreachable_pub)]
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SchemaValidationRule {
    /// JSON value category mismatch (`type`).
    Type,
    /// Constant value mismatch (`const`).
    Const,
    /// Value absent from declared enumeration (`enum`).
    Enum,
    /// Number below inclusive `minimum`.
    Minimum,
    /// Number above inclusive `maximum`.
    Maximum,
    /// Number at or below `exclusiveMinimum`.
    ExclusiveMinimum,
    /// Number at or above `exclusiveMaximum`.
    ExclusiveMaximum,
    /// String shorter than `minLength`.
    MinLength,
    /// String longer than `maxLength`.
    MaxLength,
    /// String does not match `pattern`.
    Pattern,
    /// Array shorter than `minItems`.
    MinItems,
    /// Array longer than `maxItems`.
    MaxItems,
    /// Array contains duplicate items under `uniqueItems`.
    UniqueItems,
    /// Array item rejected by `items` (including `items: false`).
    Items,
    /// Array positional item rejected by `prefixItems`.
    PrefixItems,
    /// Required object property is missing (`required`).
    Required,
    /// Unknown object property rejected by `additionalProperties`.
    AdditionalProperties,
    /// Object key rejected by `propertyNames`.
    PropertyNames,
    /// Value matched no branch of `anyOf`.
    AnyOf,
    /// Value did not match exactly one branch of `oneOf`.
    OneOf,
    /// Value failed a branch of `allOf`.
    AllOf,
    /// Value matched a negated `not` schema.
    Not,
    /// Wire payload exceeded `HandoffLimits::max_payload_bytes`.
    PayloadTooLarge,
    /// JSON nesting depth exceeded `HandoffLimits::max_json_depth`.
    PayloadTooDeep,
    /// Array or object container width exceeded `HandoffLimits::max_container_entries`.
    PayloadContainerTooWide,
    /// String length exceeded `HandoffLimits::max_string_length`.
    PayloadStringTooLong,
    /// Total JSON node count exceeded `HandoffLimits::max_total_nodes`.
    PayloadTooManyNodes,
}

impl SchemaValidationRule {
    /// Returns the canonical JSON Schema keyword token for this rule.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Type => "type",
            Self::Const => "const",
            Self::Enum => "enum",
            Self::Minimum => "minimum",
            Self::Maximum => "maximum",
            Self::ExclusiveMinimum => "exclusiveMinimum",
            Self::ExclusiveMaximum => "exclusiveMaximum",
            Self::MinLength => "minLength",
            Self::MaxLength => "maxLength",
            Self::Pattern => "pattern",
            Self::MinItems => "minItems",
            Self::MaxItems => "maxItems",
            Self::UniqueItems => "uniqueItems",
            Self::Items => "items",
            Self::PrefixItems => "prefixItems",
            Self::Required => "required",
            Self::AdditionalProperties => "additionalProperties",
            Self::PropertyNames => "propertyNames",
            Self::AnyOf => "anyOf",
            Self::OneOf => "oneOf",
            Self::AllOf => "allOf",
            Self::Not => "not",
            Self::PayloadTooLarge => "payloadTooLarge",
            Self::PayloadTooDeep => "payloadTooDeep",
            Self::PayloadContainerTooWide => "payloadContainerTooWide",
            Self::PayloadStringTooLong => "payloadStringTooLong",
            Self::PayloadTooManyNodes => "payloadTooManyNodes",
        }
    }
}

/// Sanitized schema validation failure containing only static schema path
/// structure and a closed [`SchemaValidationRule`] token.
#[allow(unreachable_pub)]
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedSchemaViolation {
    /// Sanitized JSONPath-like static location (`$.user.age`, `$.<additional>`, `$.items[*].qty`).
    pub schema_path: String,
    /// Closed validation rule token.
    pub rule: SchemaValidationRule,
}

impl SanitizedSchemaViolation {
    /// Returns the sanitized static schema path.
    #[must_use]
    pub fn schema_path(&self) -> &str {
        &self.schema_path
    }

    /// Returns the closed validation rule token.
    #[must_use]
    pub const fn rule(&self) -> SchemaValidationRule {
        self.rule
    }
}

/// Validates `value` against `schema` and projects the first violation into a
/// zero-payload [`SanitizedSchemaViolation`], or returns `None` when valid.
///
/// Unknown or dynamic object keys are replaced with `.<additional>`, array
/// indices are collapsed to `[*]`, and only statically declared property names
/// from `schema` appear verbatim in `schema_path`.
#[allow(unreachable_pub)]
#[must_use]
pub fn project_schema_validation_failure(
    schema: &PortableSchema,
    value: &Value,
) -> Option<SanitizedSchemaViolation> {
    first_violation(schema.ast(), value, "$")
}

impl PortableSchema {
    /// Projects the first schema validation failure for `value` into a
    /// sanitized zero-payload violation, or returns `None` when `value` is
    /// accepted.
    #[must_use]
    pub fn project_validation_failure(&self, value: &Value) -> Option<SanitizedSchemaViolation> {
        project_schema_validation_failure(self, value)
    }
}

fn violation(path: &str, rule: SchemaValidationRule) -> SanitizedSchemaViolation {
    SanitizedSchemaViolation {
        schema_path: path.to_owned(),
        rule,
    }
}

fn first_violation(
    schema: &SchemaAst,
    value: &Value,
    path: &str,
) -> Option<SanitizedSchemaViolation> {
    if !type_matches(schema.schema_type, value) {
        return Some(violation(path, SchemaValidationRule::Type));
    }
    if schema
        .constant
        .as_ref()
        .is_some_and(|constant| !portable_equal(constant, value))
    {
        return Some(violation(path, SchemaValidationRule::Const));
    }
    if schema
        .enumeration
        .as_ref()
        .is_some_and(|values| !values.iter().any(|item| portable_equal(item, value)))
    {
        return Some(violation(path, SchemaValidationRule::Enum));
    }
    if let Some(err) = number_violation(schema, value, path) {
        return Some(err);
    }
    if let Some(err) = string_violation(schema, value, path) {
        return Some(err);
    }
    if let Some(err) = array_violation(schema, value, path) {
        return Some(err);
    }
    if let Some(err) = object_violation(schema, value, path) {
        return Some(err);
    }
    combinator_violation(schema, value, path)
}

fn type_matches(kind: Option<SchemaType>, value: &Value) -> bool {
    kind.is_none_or(|kind| match kind {
        SchemaType::Null => value.is_null(),
        SchemaType::Boolean => value.is_boolean(),
        SchemaType::Object => value.is_object(),
        SchemaType::Array => value.is_array(),
        SchemaType::Number => value.is_number(),
        SchemaType::Integer => value.as_f64().is_some_and(|number| number.fract() == 0.0),
        SchemaType::String => value.is_string(),
    })
}

fn number_violation(
    schema: &SchemaAst,
    value: &Value,
    path: &str,
) -> Option<SanitizedSchemaViolation> {
    let number = value.as_f64()?;
    if schema.minimum.is_some_and(|bound| number < bound) {
        return Some(violation(path, SchemaValidationRule::Minimum));
    }
    if schema.maximum.is_some_and(|bound| number > bound) {
        return Some(violation(path, SchemaValidationRule::Maximum));
    }
    if schema
        .exclusive_minimum
        .is_some_and(|bound| number <= bound)
    {
        return Some(violation(path, SchemaValidationRule::ExclusiveMinimum));
    }
    if schema
        .exclusive_maximum
        .is_some_and(|bound| number >= bound)
    {
        return Some(violation(path, SchemaValidationRule::ExclusiveMaximum));
    }
    None
}

fn string_violation(
    schema: &SchemaAst,
    value: &Value,
    path: &str,
) -> Option<SanitizedSchemaViolation> {
    let text = value.as_str()?;
    if schema.min_length.is_some() || schema.max_length.is_some() {
        let length = text.chars().count() as u64;
        if schema.min_length.is_some_and(|bound| length < bound) {
            return Some(violation(path, SchemaValidationRule::MinLength));
        }
        if schema.max_length.is_some_and(|bound| length > bound) {
            return Some(violation(path, SchemaValidationRule::MaxLength));
        }
    }
    if schema
        .pattern_regex
        .as_ref()
        .is_some_and(|regex| !regex.is_match(text))
    {
        return Some(violation(path, SchemaValidationRule::Pattern));
    }
    None
}

fn array_violation(
    schema: &SchemaAst,
    value: &Value,
    path: &str,
) -> Option<SanitizedSchemaViolation> {
    let items = value.as_array()?;
    let length = items.len() as u64;
    if schema.min_items.is_some_and(|bound| length < bound) {
        return Some(violation(path, SchemaValidationRule::MinItems));
    }
    if schema.max_items.is_some_and(|bound| length > bound) {
        return Some(violation(path, SchemaValidationRule::MaxItems));
    }
    if schema.unique_items == Some(true) {
        let mut seen = HashSet::with_capacity(items.len());
        if items
            .iter()
            .any(|item| canonical_json(item).map_or(true, |key| !seen.insert(key)))
        {
            return Some(violation(path, SchemaValidationRule::UniqueItems));
        }
    }
    let item_path = format!("{path}[*]");
    for (index, item) in items.iter().enumerate() {
        if let Some(positional) = schema.prefix_items.get(index) {
            if let Some(err) = first_violation(positional, item, &item_path) {
                return Some(err);
            }
            continue;
        }
        match &schema.items {
            None => {}
            Some(Items::Forbidden) => {
                return Some(violation(&item_path, SchemaValidationRule::Items));
            }
            Some(Items::Schema(tail)) => {
                if let Some(err) = first_violation(tail, item, &item_path) {
                    return Some(err);
                }
            }
        }
    }
    None
}

fn object_violation(
    schema: &SchemaAst,
    value: &Value,
    path: &str,
) -> Option<SanitizedSchemaViolation> {
    let object = value.as_object()?;
    for name in &schema.required {
        if !object.contains_key(name) {
            return Some(violation(
                &format!("{path}.{name}"),
                SchemaValidationRule::Required,
            ));
        }
    }
    let additional_path = format!("{path}.<additional>");
    for (name, field) in object {
        if schema
            .property_names
            .as_ref()
            .is_some_and(|names| !names.accepts(&Value::String(name.clone())))
        {
            return Some(violation(
                &additional_path,
                SchemaValidationRule::PropertyNames,
            ));
        }
        if let Some(field_schema) = schema.properties.get(name) {
            let prop_path = format!("{path}.{name}");
            if let Some(err) = first_violation(field_schema, field, &prop_path) {
                return Some(err);
            }
            continue;
        }
        match &schema.additional {
            None | Some(AdditionalProperties::Allowed(true)) => {}
            Some(AdditionalProperties::Allowed(false)) => {
                return Some(violation(
                    &additional_path,
                    SchemaValidationRule::AdditionalProperties,
                ));
            }
            Some(AdditionalProperties::Schema(additional)) => {
                if let Some(err) = first_violation(additional, field, &additional_path) {
                    return Some(err);
                }
            }
        }
    }
    None
}

fn combinator_violation(
    schema: &SchemaAst,
    value: &Value,
    path: &str,
) -> Option<SanitizedSchemaViolation> {
    if !schema.any_of.is_empty() && !schema.any_of.iter().any(|branch| branch.accepts(value)) {
        return Some(violation(path, SchemaValidationRule::AnyOf));
    }
    if !schema.one_of.is_empty()
        && schema
            .one_of
            .iter()
            .filter(|branch| branch.accepts(value))
            .count()
            != 1
    {
        return Some(violation(path, SchemaValidationRule::OneOf));
    }
    for branch in &schema.all_of {
        if let Some(err) = first_violation(branch, value, path) {
            return Some(err);
        }
    }
    if schema
        .not
        .as_ref()
        .is_some_and(|branch| branch.accepts(value))
    {
        return Some(violation(path, SchemaValidationRule::Not));
    }
    None
}
