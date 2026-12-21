#![allow(clippy::missing_errors_doc)]

use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};

use super::{ControlError, ReceiptRecord};
use crate::hash_json_digest;

/// Canonical hashing domain for version 1 terminal Control receipts.
pub const CONTROL_RECEIPT_DOMAIN: &str = "boundary.control-receipt/v1";

/// External chain head anchor used to detect tail truncation and full-chain rewrites.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReceiptChainAnchor {
    /// Expected `receiptDigest` of the chain's terminal head receipt.
    pub expected_head_digest: String,
    /// Expected 1-based `sequence` of the chain's terminal head receipt.
    pub expected_head_sequence: u64,
}

/// Portable version 1 Control receipt with optional terminal hash-chaining metadata.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableReceipt {
    /// Record format version (must be 1).
    pub version: u8,
    /// Receipt identifier.
    pub id: String,
    /// Executed attempt identifier.
    pub attempt_id: String,
    /// Source proposal identifier.
    pub proposal_id: String,
    /// Canonical `boundary.control-proposal/v1` digest.
    pub proposal_digest: String,
    /// Origin Binding digest.
    pub binding_digest: String,
    /// Selected Projection digest.
    pub projection_digest: String,
    /// Target Installation identifier.
    pub installation_id: String,
    /// Target Installation digest.
    pub installation_digest: String,
    /// Expected selected-subset Program digest.
    pub expected_program_digest: String,
    /// Actual selected-subset Program digest.
    pub actual_program_digest: String,
    /// Full Installation Program digest.
    pub program_digest: String,
    /// Static Control contract digest.
    pub control_digest: String,
    /// Target interaction identifier.
    pub interaction_id: String,
    /// Expected interaction contract digest.
    pub expected_contract_digest: String,
    /// Actual interaction contract digest.
    pub contract_digest: String,
    /// Request realization identifier.
    pub request_realization_id: String,
    /// Execution realization identifier.
    pub execution_realization_id: String,
    /// Packaged Control realization digest.
    pub control_realization_digest: String,
    /// Authorizing grant identifier.
    pub grant_id: String,
    /// Validated public interaction output.
    pub output: Value,
    /// Optional verification evidence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Value>,
    /// Completion timestamp.
    pub completed_at: Number,
    /// Optional 1-based monotonic terminal chain sequence number.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sequence: Option<u64>,
    /// Optional digest of the preceding terminal receipt (omitted iff `sequence == 1`).
    #[serde(
        default,
        rename = "prevReceiptDigest",
        skip_serializing_if = "Option::is_none"
    )]
    pub prev_receipt_digest: Option<String>,
    /// Optional canonical `boundary.control-receipt/v1` digest of this receipt.
    #[serde(
        default,
        rename = "receiptDigest",
        skip_serializing_if = "Option::is_none"
    )]
    pub receipt_digest: Option<String>,
}

impl PortableReceipt {
    /// Computes the canonical `boundary.control-receipt/v1` SHA-256 digest of
    /// this receipt without `receiptDigest`.
    pub fn compute_digest(&self) -> Result<String, ControlError> {
        if self.version != 1 {
            return Err(ControlError::InvalidValue("receipt version must be 1"));
        }
        let mut without_digest = self.clone();
        without_digest.receipt_digest = None;
        let value = serde_json::to_value(&without_digest)
            .map_err(|_| ControlError::InvalidValue("receipt could not serialize"))?;
        hash_json_digest(CONTROL_RECEIPT_DOMAIN, &value)
            .map_err(|_| ControlError::InvalidValue("receipt is not portable JSON"))
    }

    /// Assigns terminal chain metadata (`sequence`, `prevReceiptDigest`,
    /// `receiptDigest`) to this receipt.
    pub fn assign_chain_link(
        &mut self,
        sequence: u64,
        prev_receipt_digest: Option<String>,
    ) -> Result<(), ControlError> {
        if sequence == 0 {
            return Err(ControlError::InvalidValue("chain sequence must be >= 1"));
        }
        if sequence == 1 && prev_receipt_digest.is_some() {
            return Err(ControlError::InvalidValue(
                "genesis receipt must omit prevReceiptDigest",
            ));
        }
        if sequence > 1 && prev_receipt_digest.is_none() {
            return Err(ControlError::InvalidValue(
                "non-genesis receipt requires prevReceiptDigest",
            ));
        }
        self.sequence = Some(sequence);
        self.prev_receipt_digest = prev_receipt_digest;
        self.receipt_digest = None;
        self.receipt_digest = Some(self.compute_digest()?);
        Ok(())
    }
}

/// Receipt record view supporting terminal hash-chain verification.
pub trait ChainableReceipt {
    /// Returns the 1-based terminal sequence number, if chained.
    fn chain_sequence(&self) -> Option<u64>;
    /// Returns the previous terminal receipt digest, if present.
    fn chain_prev_digest(&self) -> Option<&str>;
    /// Returns the stored receipt digest, if chained.
    fn chain_receipt_digest(&self) -> Option<&str>;
    /// Recomputes the canonical `boundary.control-receipt/v1` digest without `receiptDigest`.
    fn compute_chain_digest(&self) -> Result<String, ControlError>;
}

impl ChainableReceipt for PortableReceipt {
    fn chain_sequence(&self) -> Option<u64> {
        self.sequence
    }

    fn chain_prev_digest(&self) -> Option<&str> {
        self.prev_receipt_digest.as_deref()
    }

    fn chain_receipt_digest(&self) -> Option<&str> {
        self.receipt_digest.as_deref()
    }

    fn compute_chain_digest(&self) -> Result<String, ControlError> {
        self.compute_digest()
    }
}

impl ChainableReceipt for ReceiptRecord {
    fn chain_sequence(&self) -> Option<u64> {
        self.sequence()
    }

    fn chain_prev_digest(&self) -> Option<&str> {
        self.prev_receipt_digest()
    }

    fn chain_receipt_digest(&self) -> Option<&str> {
        self.receipt_digest()
    }

    fn compute_chain_digest(&self) -> Result<String, ControlError> {
        self.compute_chain_digest()
    }
}

pub(crate) fn is_sha256_digest(value: &str) -> bool {
    value.len() == 71
        && value.starts_with("sha256:")
        && value.as_bytes()[7..]
            .iter()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

/// Verifies a terminal receipt hash chain against all structural and digest
/// invariants, and optionally against an external [`ReceiptChainAnchor`].
///
/// Detects payload mutation, middle deletion, reordering, forged splicing,
/// genesis tampering, and (when `anchor` is `Some`) tail truncation or full-chain
/// rewrites.
pub fn verify_receipt_chain<R: ChainableReceipt>(
    receipts: &[R],
    anchor: Option<&ReceiptChainAnchor>,
) -> Result<(), ControlError> {
    if receipts.is_empty() {
        return match anchor {
            Some(_) => Err(ControlError::Conflict(
                "receipt chain is empty but external anchor expects a head",
            )),
            None => Ok(()),
        };
    }

    let mut previous_digest: Option<String> = None;
    for (index, receipt) in receipts.iter().enumerate() {
        let expected_seq = u64::try_from(index + 1)
            .map_err(|_| ControlError::InvalidValue("receipt chain sequence overflow"))?;
        let sequence = receipt
            .chain_sequence()
            .ok_or(ControlError::Conflict("chained receipt missing sequence"))?;
        if sequence != expected_seq {
            return Err(ControlError::Conflict("receipt chain sequence mismatch"));
        }
        let actual_digest = receipt
            .chain_receipt_digest()
            .ok_or(ControlError::Conflict("chained receipt missing digest"))?;
        if !is_sha256_digest(actual_digest) {
            return Err(ControlError::InvalidValue(
                "chained receipt digest is malformed",
            ));
        }
        if sequence == 1 {
            if receipt.chain_prev_digest().is_some() {
                return Err(ControlError::Conflict(
                    "genesis receipt must omit prevReceiptDigest",
                ));
            }
        } else {
            let prev = receipt.chain_prev_digest().ok_or(ControlError::Conflict(
                "non-genesis receipt missing prevReceiptDigest",
            ))?;
            if Some(prev) != previous_digest.as_deref() {
                return Err(ControlError::Conflict(
                    "receipt prevReceiptDigest does not match prior receipt",
                ));
            }
        }
        let computed = receipt.compute_chain_digest()?;
        if computed != actual_digest {
            return Err(ControlError::Conflict(
                "receipt digest does not match canonical content",
            ));
        }
        previous_digest = Some(actual_digest.to_owned());
    }

    if let Some(anchor) = anchor
        && let Some(last) = receipts.last()
        && (last.chain_sequence() != Some(anchor.expected_head_sequence)
            || last.chain_receipt_digest() != Some(anchor.expected_head_digest.as_str()))
    {
        return Err(ControlError::Conflict(
            "receipt chain head does not match external anchor",
        ));
    }

    Ok(())
}
