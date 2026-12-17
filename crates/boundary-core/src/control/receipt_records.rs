/// Durable result classification for an attempt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ReceiptOutcome {
    /// Apply and verification established completion.
    Completed {
        /// Encoded output returned by the controlled interaction.
        output: Vec<u8>,
    },
    /// The effect is known not to have happened.
    NotApplied {
        /// Sanitized reason the effect did not happen.
        fault: ControlFault,
    },
    /// Whether the effect happened cannot yet be established.
    Uncertain {
        /// Sanitized reason completion could not be established.
        fault: ControlFault,
    },
}

/// Durable receipt committed under the lease fence that observed the outcome.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReceiptRecord {
    id: ReceiptId,
    attempt_id: AttemptId,
    interaction: ControlInteractionRef,
    input_fingerprint: InputFingerprint,
    outcome: ReceiptOutcome,
    fence: FenceToken,
    recorded_at: Timestamp,
    reconciled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sequence: Option<u64>,
    #[serde(
        default,
        rename = "prevReceiptDigest",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_opt_str"
    )]
    prev_receipt_digest: Option<String>,
    #[serde(
        default,
        rename = "receiptDigest",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_opt_str"
    )]
    receipt_digest: Option<String>,
}

impl ReceiptRecord {
    pub(crate) fn new(
        id: ReceiptId,
        attempt: &AttemptRecord,
        outcome: ReceiptOutcome,
        lease: &LeaseRecord,
        recorded_at: Timestamp,
        reconciled: bool,
    ) -> Result<Self, ControlError> {
        let record = Self {
            id,
            attempt_id: attempt.id.clone(),
            interaction: attempt.interaction.clone(),
            input_fingerprint: attempt.input_fingerprint,
            outcome,
            fence: lease.fence,
            recorded_at,
            reconciled,
            sequence: None,
            prev_receipt_digest: None,
            receipt_digest: None,
        };
        record.validate()?;
        Ok(record)
    }

    /// Returns the receipt id.
    #[must_use]
    pub fn id(&self) -> &ReceiptId {
        &self.id
    }
    /// Returns the attempt id.
    #[must_use]
    pub fn attempt_id(&self) -> &AttemptId {
        &self.attempt_id
    }
    /// Returns the exact interaction reference.
    #[must_use]
    pub fn interaction(&self) -> &ControlInteractionRef {
        &self.interaction
    }
    /// Returns the input fingerprint.
    #[must_use]
    pub const fn input_fingerprint(&self) -> InputFingerprint {
        self.input_fingerprint
    }
    /// Returns the classified outcome.
    #[must_use]
    pub const fn outcome(&self) -> &ReceiptOutcome {
        &self.outcome
    }
    /// Returns the committing fence.
    #[must_use]
    pub const fn fence(&self) -> FenceToken {
        self.fence
    }
    /// Returns the receipt time.
    #[must_use]
    pub const fn recorded_at(&self) -> Timestamp {
        self.recorded_at
    }
    /// Reports whether this receipt was produced by reconciliation.
    #[must_use]
    pub const fn reconciled(&self) -> bool {
        self.reconciled
    }
    /// Returns the optional 1-based terminal receipt chain sequence number.
    #[must_use]
    pub const fn sequence(&self) -> Option<u64> {
        self.sequence
    }
    /// Returns the optional previous terminal receipt digest (omitted iff `sequence == 1`).
    #[must_use]
    pub fn prev_receipt_digest(&self) -> Option<&str> {
        self.prev_receipt_digest.as_deref()
    }
    /// Returns the optional canonical `boundary.control-receipt/v1` receipt digest.
    #[must_use]
    pub fn receipt_digest(&self) -> Option<&str> {
        self.receipt_digest.as_deref()
    }

    /// Computes the canonical `boundary.control-receipt/v1` SHA-256 digest of
    /// this receipt without `receiptDigest`.
    pub fn compute_chain_digest(&self) -> Result<String, ControlError> {
        let mut without_digest = self.clone();
        without_digest.receipt_digest = None;
        let value = serde_json::to_value(&without_digest)
            .map_err(|_| ControlError::InvalidValue("receipt could not serialize"))?;
        hash_json_digest(CONTROL_RECEIPT_DOMAIN, &value)
            .map_err(|_| ControlError::InvalidValue("receipt is not portable JSON"))
    }

    /// Assigns terminal chain metadata atomically inside a journal commit.
    ///
    /// Only terminal `Completed` receipts may enter the hash chain.
    pub fn assign_chain_link(
        &mut self,
        sequence: u64,
        prev_receipt_digest: Option<String>,
    ) -> Result<(), ControlError> {
        if !matches!(self.outcome, ReceiptOutcome::Completed { .. }) {
            return Err(ControlError::InvalidValue(
                "only completed receipts may enter the receipt chain",
            ));
        }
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
        if let Some(prev) = &prev_receipt_digest
            && !is_sha256_digest(prev)
        {
            return Err(ControlError::InvalidValue("invalid prevReceiptDigest"));
        }
        self.sequence = Some(sequence);
        self.prev_receipt_digest = prev_receipt_digest;
        self.receipt_digest = None;
        self.receipt_digest = Some(self.compute_chain_digest()?);
        self.validate()
    }

    pub(crate) fn validate(&self) -> Result<(), ControlError> {
        self.interaction.validate()?;
        match &self.outcome {
            ReceiptOutcome::Completed { output } if output.len() > MAX_OUTPUT_BYTES => {
                return Err(ControlError::InvalidValue("output exceeds size limit"));
            }
            ReceiptOutcome::NotApplied { fault } | ReceiptOutcome::Uncertain { fault } => {
                fault.validate()?;
                if self.sequence.is_some()
                    || self.prev_receipt_digest.is_some()
                    || self.receipt_digest.is_some()
                {
                    return Err(ControlError::InvalidValue(
                        "non-completed receipt must not carry chain metadata",
                    ));
                }
            }
            ReceiptOutcome::Completed { .. } => {}
        }
        match (
            self.sequence,
            &self.prev_receipt_digest,
            &self.receipt_digest,
        ) {
            (None, None, None) => {}
            (Some(seq), prev, Some(digest)) if seq >= 1 && is_sha256_digest(digest) => {
                if seq == 1 && prev.is_some() {
                    return Err(ControlError::InvalidValue(
                        "genesis receipt must omit prevReceiptDigest",
                    ));
                }
                if seq > 1 && !prev.as_deref().is_some_and(is_sha256_digest) {
                    return Err(ControlError::InvalidValue(
                        "chained receipt requires valid prevReceiptDigest",
                    ));
                }
            }
            _ => {
                return Err(ControlError::InvalidValue("incomplete receipt chain metadata"));
            }
        }
        Ok(())
    }
}
