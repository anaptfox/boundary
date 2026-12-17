/// Durable intent to execute a grant under one idempotency key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttemptRecord {
    id: AttemptId,
    idempotency_key: InteractionIdempotencyKey,
    grant_id: GrantId,
    proposal_id: ProposalId,
    interaction: ControlInteractionRef,
    input_fingerprint: InputFingerprint,
    started_at: Timestamp,
    #[serde(
        default,
        rename = "revocationKey",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_opt_str"
    )]
    revocation_key: Option<String>,
}

impl AttemptRecord {
    pub(crate) fn new_with_revocation(
        id: AttemptId,
        idempotency_key: InteractionIdempotencyKey,
        grant: &GrantRecord,
        started_at: Timestamp,
        revocation_key: Option<String>,
    ) -> Result<Self, ControlError> {
        let record = Self {
            id,
            idempotency_key,
            grant_id: grant.id.clone(),
            proposal_id: grant.proposal_id.clone(),
            interaction: grant.interaction.clone(),
            input_fingerprint: grant.input_fingerprint,
            started_at,
            revocation_key,
        };
        record.validate()?;
        Ok(record)
    }

    /// Returns the attempt id.
    #[must_use]
    pub fn id(&self) -> &AttemptId {
        &self.id
    }
    /// Returns the interaction-scoped idempotency key.
    #[must_use]
    pub fn idempotency_key(&self) -> &InteractionIdempotencyKey {
        &self.idempotency_key
    }
    /// Returns the authorizing grant id.
    #[must_use]
    pub fn grant_id(&self) -> &GrantId {
        &self.grant_id
    }
    /// Returns the proposal id.
    #[must_use]
    pub fn proposal_id(&self) -> &ProposalId {
        &self.proposal_id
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
    /// Returns the attempt creation time.
    #[must_use]
    pub const fn started_at(&self) -> Timestamp {
        self.started_at
    }
    /// Returns the optional authority-root revocation key pinned from the proposal.
    #[must_use]
    pub fn revocation_key(&self) -> Option<&str> {
        self.revocation_key.as_deref()
    }

    pub(crate) fn validate(&self) -> Result<(), ControlError> {
        self.interaction.validate()?;
        if let Some(key) = &self.revocation_key {
            validate_revocation_key(key)?;
        }
        Ok(())
    }
}

/// Durable exclusive execution claim for an attempt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LeaseRecord {
    id: LeaseId,
    attempt_id: AttemptId,
    claim_id: ClaimId,
    owner: Actor,
    acquired_at: Timestamp,
    expires_at: Timestamp,
    fence: FenceToken,
}

impl LeaseRecord {
    /// Constructs a lease returned by an execution journal.
    ///
    /// The journal must allocate `fence` monotonically for the attempt.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when the lease time range is empty or invalid.
    pub fn new(
        id: LeaseId,
        attempt_id: AttemptId,
        claim_id: ClaimId,
        owner: Actor,
        acquired_at: Timestamp,
        expires_at: Timestamp,
        fence: FenceToken,
    ) -> Result<Self, ControlError> {
        let record = Self {
            id,
            attempt_id,
            claim_id,
            owner,
            acquired_at,
            expires_at,
            fence,
        };
        record.validate()?;
        Ok(record)
    }

    /// Returns the lease id.
    #[must_use]
    pub fn id(&self) -> &LeaseId {
        &self.id
    }
    /// Returns the claimed attempt id.
    #[must_use]
    pub fn attempt_id(&self) -> &AttemptId {
        &self.attempt_id
    }
    /// Returns the unique claim id.
    #[must_use]
    pub fn claim_id(&self) -> &ClaimId {
        &self.claim_id
    }
    /// Returns the executor identity.
    #[must_use]
    pub fn owner(&self) -> &Actor {
        &self.owner
    }
    /// Returns the acquisition time.
    #[must_use]
    pub const fn acquired_at(&self) -> Timestamp {
        self.acquired_at
    }
    /// Returns the exclusive lease expiration time.
    #[must_use]
    pub const fn expires_at(&self) -> Timestamp {
        self.expires_at
    }
    /// Returns the journal-allocated fencing token.
    #[must_use]
    pub const fn fence(&self) -> FenceToken {
        self.fence
    }

    pub(crate) fn validate(&self) -> Result<(), ControlError> {
        if self.acquired_at >= self.expires_at {
            return Err(ControlError::InvalidValue("lease time range"));
        }
        Ok(())
    }
}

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

/// A single-use capability required at the mutation boundary.
///
/// It intentionally has no `Clone` implementation:
///
/// ```compile_fail
/// use boundary_core::control::ApplyPermit;
/// fn duplicate(permit: ApplyPermit) {
///     let _copy = permit.clone();
/// }
/// ```
#[derive(Debug)]
pub struct ApplyPermit {
    attempt_id: AttemptId,
    claim_id: ClaimId,
    lease_id: LeaseId,
    fence: FenceToken,
    expires_at: Timestamp,
}

impl ApplyPermit {
    pub(crate) fn from_lease(lease: &LeaseRecord) -> Self {
        Self {
            attempt_id: lease.attempt_id.clone(),
            claim_id: lease.claim_id.clone(),
            lease_id: lease.id.clone(),
            fence: lease.fence,
            expires_at: lease.expires_at,
        }
    }

    /// Returns the authorized attempt.
    #[must_use]
    pub fn attempt_id(&self) -> &AttemptId {
        &self.attempt_id
    }
    /// Returns the unique execution claim.
    #[must_use]
    pub fn claim_id(&self) -> &ClaimId {
        &self.claim_id
    }
    /// Returns the backing lease.
    #[must_use]
    pub fn lease_id(&self) -> &LeaseId {
        &self.lease_id
    }
    /// Returns the fence that the state mutation must compare atomically.
    #[must_use]
    pub const fn fence(&self) -> FenceToken {
        self.fence
    }
    /// Returns the exclusive permit expiration time.
    #[must_use]
    pub const fn expires_at(&self) -> Timestamp {
        self.expires_at
    }
}

/// Result returned to a caller after controlled execution or recovery.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ControlOutcome {
    /// A durable completed receipt.
    Completed(ReceiptRecord),
    /// A durable not-applied receipt.
    NotApplied(ReceiptRecord),
    /// Completion is unknown; a receipt exists when this executor observed it.
    Uncertain {
        /// Attempt whose result is unknown.
        attempt_id: AttemptId,
        /// Durable uncertain receipt, absent while another executor owns a live lease.
        receipt: Option<ReceiptRecord>,
        /// Sanitized reason for uncertainty.
        fault: ControlFault,
    },
}

impl ControlOutcome {
    pub(crate) fn from_receipt(receipt: ReceiptRecord) -> Result<Self, ControlError> {
        receipt.validate()?;
        match &receipt.outcome {
            ReceiptOutcome::Completed { .. } => Ok(Self::Completed(receipt)),
            ReceiptOutcome::NotApplied { .. } => Ok(Self::NotApplied(receipt)),
            ReceiptOutcome::Uncertain { fault } => {
                let attempt_id = receipt.attempt_id.clone();
                let fault = fault.clone();
                Ok(Self::Uncertain {
                    attempt_id,
                    receipt: Some(receipt),
                    fault,
                })
            }
        }
    }
}
