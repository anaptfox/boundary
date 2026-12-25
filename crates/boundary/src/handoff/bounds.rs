//! Structural admission bounds for untrusted version 1 Handoff payloads.
//!
//! `HandoffLimits` is pure structural data (no wall-clock timeouts, concurrency
//! caps, or async runtime policy). Handoff admission applies these bounds before
//! canonical JSON normalization or schema validation.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use thiserror::Error;

/// Default maximum UTF-8 wire byte length (256 KiB).
pub const DEFAULT_MAX_PAYLOAD_BYTES: usize = 262_144;
/// Default maximum JSON container nesting depth.
pub const DEFAULT_MAX_JSON_DEPTH: usize = 32;
/// Default maximum entries in a single JSON object or array.
pub const DEFAULT_MAX_CONTAINER_ENTRIES: usize = 1_000;
/// Default maximum byte length of a single JSON string or object key.
pub const DEFAULT_MAX_STRING_LENGTH: usize = 65_536;
/// Default maximum total JSON value nodes traversed.
pub const DEFAULT_MAX_TOTAL_NODES: usize = 10_000;

/// Failure from validating `HandoffLimits` or enforcing structural payload bounds.
#[derive(Clone, Copy, Debug, Error, Eq, PartialEq)]
#[non_exhaustive]
pub enum HandoffBoundsError {
    /// One of the `HandoffLimits` fields was zero.
    #[error("invalid HandoffLimits: {field} must be positive")]
    InvalidLimits {
        /// Name of the invalid limit field.
        field: &'static str,
    },
    /// Raw wire bytes exceeded `max_payload_bytes`.
    #[error("Handoff payload exceeds max_payload_bytes ({actual} > {limit})")]
    PayloadTooLarge {
        /// Observed raw byte length.
        actual: usize,
        /// Configured maximum byte length.
        limit: usize,
    },
    /// JSON container nesting exceeded `max_json_depth`.
    #[error("Handoff payload exceeds max_json_depth ({limit})")]
    PayloadTooDeep {
        /// Configured maximum nesting depth.
        limit: usize,
    },
    /// A JSON object or array exceeded `max_container_entries`.
    #[error("Handoff container exceeds max_container_entries ({actual} > {limit})")]
    PayloadContainerTooWide {
        /// Observed container entry count.
        actual: usize,
        /// Configured maximum entry count.
        limit: usize,
    },
    /// A JSON string value or object key exceeded `max_string_length`.
    #[error("Handoff string exceeds max_string_length ({actual} > {limit})")]
    PayloadStringTooLong {
        /// Observed UTF-8 string byte length.
        actual: usize,
        /// Configured maximum string length.
        limit: usize,
    },
    /// Total JSON value nodes exceeded `max_total_nodes`.
    #[error("Handoff payload exceeds max_total_nodes ({limit})")]
    PayloadTooManyNodes {
        /// Configured maximum total node count.
        limit: usize,
    },
    /// Raw wire bytes were not valid UTF-8 or valid JSON syntax.
    #[error("Handoff payload is not valid JSON")]
    InvalidJson,
}

impl HandoffBoundsError {
    /// Returns the stable cross-language diagnostic code string.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::InvalidLimits { .. } => "INVALID_HANDOFF_LIMITS",
            Self::PayloadTooLarge { .. } => "PAYLOAD_TOO_LARGE",
            Self::PayloadTooDeep { .. } => "PAYLOAD_TOO_DEEP",
            Self::PayloadContainerTooWide { .. } => "PAYLOAD_CONTAINER_TOO_WIDE",
            Self::PayloadStringTooLong { .. } => "PAYLOAD_STRING_TOO_LONG",
            Self::PayloadTooManyNodes { .. } => "PAYLOAD_TOO_MANY_NODES",
            Self::InvalidJson => "INVALID_JSON",
        }
    }
}

/// Pure structural limits enforced at Handoff admission.
///
/// Every field is validated to be strictly positive (`>= 1`) at construction.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_field_names)]
pub struct HandoffLimits {
    max_payload_bytes: usize,
    max_json_depth: usize,
    max_container_entries: usize,
    max_string_length: usize,
    max_total_nodes: usize,
}

impl HandoffLimits {
    /// Cross-language version 1 default structural limits.
    pub const DEFAULT: Self = Self {
        max_payload_bytes: DEFAULT_MAX_PAYLOAD_BYTES,
        max_json_depth: DEFAULT_MAX_JSON_DEPTH,
        max_container_entries: DEFAULT_MAX_CONTAINER_ENTRIES,
        max_string_length: DEFAULT_MAX_STRING_LENGTH,
        max_total_nodes: DEFAULT_MAX_TOTAL_NODES,
    };

    /// Creates validated structural limits, requiring every field to be positive.
    ///
    /// # Errors
    ///
    /// Returns [`HandoffBoundsError::InvalidLimits`] when any field is zero.
    pub const fn new(
        max_payload_bytes: usize,
        max_json_depth: usize,
        max_container_entries: usize,
        max_string_length: usize,
        max_total_nodes: usize,
    ) -> Result<Self, HandoffBoundsError> {
        if max_payload_bytes == 0 {
            return Err(HandoffBoundsError::InvalidLimits {
                field: "maxPayloadBytes",
            });
        }
        if max_json_depth == 0 {
            return Err(HandoffBoundsError::InvalidLimits {
                field: "maxJsonDepth",
            });
        }
        if max_container_entries == 0 {
            return Err(HandoffBoundsError::InvalidLimits {
                field: "maxContainerEntries",
            });
        }
        if max_string_length == 0 {
            return Err(HandoffBoundsError::InvalidLimits {
                field: "maxStringLength",
            });
        }
        if max_total_nodes == 0 {
            return Err(HandoffBoundsError::InvalidLimits {
                field: "maxTotalNodes",
            });
        }
        Ok(Self {
            max_payload_bytes,
            max_json_depth,
            max_container_entries,
            max_string_length,
            max_total_nodes,
        })
    }

    /// Returns the maximum allowed raw UTF-8 wire byte length.
    #[must_use]
    pub const fn max_payload_bytes(self) -> usize {
        self.max_payload_bytes
    }

    /// Returns the maximum allowed JSON container nesting depth.
    #[must_use]
    pub const fn max_json_depth(self) -> usize {
        self.max_json_depth
    }

    /// Returns the maximum allowed entries per JSON object or array.
    #[must_use]
    pub const fn max_container_entries(self) -> usize {
        self.max_container_entries
    }

    /// Returns the maximum allowed byte length of a JSON string or object key.
    #[must_use]
    pub const fn max_string_length(self) -> usize {
        self.max_string_length
    }

    /// Returns the maximum allowed total JSON value nodes.
    #[must_use]
    pub const fn max_total_nodes(self) -> usize {
        self.max_total_nodes
    }
}

impl Default for HandoffLimits {
    fn default() -> Self {
        Self::DEFAULT
    }
}

const fn default_max_payload_bytes() -> usize {
    DEFAULT_MAX_PAYLOAD_BYTES
}

const fn default_max_json_depth() -> usize {
    DEFAULT_MAX_JSON_DEPTH
}

const fn default_max_container_entries() -> usize {
    DEFAULT_MAX_CONTAINER_ENTRIES
}

const fn default_max_string_length() -> usize {
    DEFAULT_MAX_STRING_LENGTH
}

const fn default_max_total_nodes() -> usize {
    DEFAULT_MAX_TOTAL_NODES
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(clippy::struct_field_names)]
struct RawHandoffLimits {
    #[serde(default = "default_max_payload_bytes")]
    max_payload_bytes: usize,
    #[serde(default = "default_max_json_depth")]
    max_json_depth: usize,
    #[serde(default = "default_max_container_entries")]
    max_container_entries: usize,
    #[serde(default = "default_max_string_length")]
    max_string_length: usize,
    #[serde(default = "default_max_total_nodes")]
    max_total_nodes: usize,
}

impl<'de> Deserialize<'de> for HandoffLimits {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawHandoffLimits::deserialize(deserializer)?;
        Self::new(
            raw.max_payload_bytes,
            raw.max_json_depth,
            raw.max_container_entries,
            raw.max_string_length,
            raw.max_total_nodes,
        )
        .map_err(serde::de::Error::custom)
    }
}

/// Rejects raw wire bytes exceeding `limits.max_payload_bytes()`.
///
/// # Errors
///
/// Returns [`HandoffBoundsError::PayloadTooLarge`] when `raw.len() > limits.max_payload_bytes()`.
pub const fn guard_raw_wire_bytes(
    raw: &[u8],
    limits: HandoffLimits,
) -> Result<(), HandoffBoundsError> {
    if raw.len() > limits.max_payload_bytes() {
        return Err(HandoffBoundsError::PayloadTooLarge {
            actual: raw.len(),
            limit: limits.max_payload_bytes(),
        });
    }
    Ok(())
}

/// Rejects a raw UTF-8 wire string whose byte length exceeds `limits.max_payload_bytes()`.
///
/// # Errors
///
/// Returns [`HandoffBoundsError::PayloadTooLarge`] when `raw.len() > limits.max_payload_bytes()`.
pub const fn guard_raw_wire_str(
    raw: &str,
    limits: HandoffLimits,
) -> Result<(), HandoffBoundsError> {
    guard_raw_wire_bytes(raw.as_bytes(), limits)
}

/// Iteratively validates structural bounds on an untrusted JSON value.
///
/// Uses an explicit heap stack so deeply nested inputs (5,000+ levels) cannot
/// overflow the Rust call stack. Preserves `"__proto__"` as ordinary JSON data.
///
/// # Errors
///
/// Returns [`HandoffBoundsError`] when nesting depth, container width, string
/// length, or total node count exceeds `limits`.
pub fn guard_untrusted_value(
    value: &Value,
    limits: HandoffLimits,
) -> Result<(), HandoffBoundsError> {
    let mut stack: Vec<(&Value, usize)> = Vec::new();
    stack.push((value, 0));
    let mut total_nodes: usize = 0;

    while let Some((current, depth)) = stack.pop() {
        total_nodes += 1;
        if total_nodes > limits.max_total_nodes() {
            return Err(HandoffBoundsError::PayloadTooManyNodes {
                limit: limits.max_total_nodes(),
            });
        }

        match current {
            Value::Null | Value::Bool(_) | Value::Number(_) => {}
            Value::String(text) => {
                if text.len() > limits.max_string_length() {
                    return Err(HandoffBoundsError::PayloadStringTooLong {
                        actual: text.len(),
                        limit: limits.max_string_length(),
                    });
                }
            }
            Value::Array(items) => {
                let next_depth = depth + 1;
                if next_depth > limits.max_json_depth() {
                    return Err(HandoffBoundsError::PayloadTooDeep {
                        limit: limits.max_json_depth(),
                    });
                }
                if items.len() > limits.max_container_entries() {
                    return Err(HandoffBoundsError::PayloadContainerTooWide {
                        actual: items.len(),
                        limit: limits.max_container_entries(),
                    });
                }
                for item in items.iter().rev() {
                    stack.push((item, next_depth));
                }
            }
            Value::Object(entries) => {
                let next_depth = depth + 1;
                if next_depth > limits.max_json_depth() {
                    return Err(HandoffBoundsError::PayloadTooDeep {
                        limit: limits.max_json_depth(),
                    });
                }
                if entries.len() > limits.max_container_entries() {
                    return Err(HandoffBoundsError::PayloadContainerTooWide {
                        actual: entries.len(),
                        limit: limits.max_container_entries(),
                    });
                }
                for key in entries.keys() {
                    if key.len() > limits.max_string_length() {
                        return Err(HandoffBoundsError::PayloadStringTooLong {
                            actual: key.len(),
                            limit: limits.max_string_length(),
                        });
                    }
                }
                for child in entries.values().rev() {
                    stack.push((child, next_depth));
                }
            }
        }
    }

    Ok(())
}

/// Parses raw UTF-8 JSON bytes while enforcing all `HandoffLimits`.
///
/// Rejects oversized wire payloads before decoding UTF-8 or parsing JSON,
/// guards container nesting depth iteratively before invoking `serde_json`,
/// maps deep parser recursion errors to [`HandoffBoundsError::PayloadTooDeep`],
/// and validates the parsed value with [`guard_untrusted_value`].
///
/// # Errors
///
/// Returns [`HandoffBoundsError`] if the raw wire size, UTF-8 validity, JSON
/// syntax, or any structural bound is violated.
pub fn parse_bounded_json(raw: &[u8], limits: HandoffLimits) -> Result<Value, HandoffBoundsError> {
    guard_raw_wire_bytes(raw, limits)?;
    let text = std::str::from_utf8(raw).map_err(|_| HandoffBoundsError::InvalidJson)?;
    guard_json_nesting_depth(text, limits.max_json_depth())?;

    let value: Value = serde_json::from_str(text).map_err(|error| {
        if is_recursion_limit_error(&error) {
            HandoffBoundsError::PayloadTooDeep {
                limit: limits.max_json_depth(),
            }
        } else {
            HandoffBoundsError::InvalidJson
        }
    })?;
    guard_untrusted_value(&value, limits)?;
    Ok(value)
}

fn guard_json_nesting_depth(text: &str, max_depth: usize) -> Result<(), HandoffBoundsError> {
    let mut in_string = false;
    let mut escaped = false;
    let mut depth: usize = 0;

    for byte in text.bytes() {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }

        match byte {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth += 1;
                if depth > max_depth {
                    return Err(HandoffBoundsError::PayloadTooDeep { limit: max_depth });
                }
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
            }
            _ => {}
        }
    }

    Ok(())
}

fn is_recursion_limit_error(error: &serde_json::Error) -> bool {
    error.is_syntax() && error.to_string().contains("recursion limit exceeded")
}
