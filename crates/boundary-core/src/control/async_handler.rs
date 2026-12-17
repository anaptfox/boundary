use super::idempotency::resolve_input_idempotency_key;
use super::outcome::{policy_error, store_error};
use super::revocation::{ControlRevocation, NoRevocation, eval_is_revoked};
use super::validation::{
    validate_approval_chain, validate_existing_proposal, validate_idempotent_proposal_match,
    validate_proposal_record,
};
use super::{
    Actor, ApprovalDecision, ApprovalId, ApprovalRecord, AsyncAuthorityStore, AsyncControlPolicy,
    AsyncControlledEffect, AsyncExecutionJournal, Clock, ControlError, ControlInteractionRef,
    ControlRequestOptions, DurationMillis, GrantId, GrantRecord, IdKind, IdSource, NormalizedInput,
    PreconditionPhase, ProposalId, ProposalRecord, RequestIdempotencyTuple, StoreInsert, Timestamp,
};

mod execute;

/// Asynchronous coordinator for durable authority, fenced application,
/// verification, and recovery.
///
/// Mirrors [`super::ControlledHandler`] for hosts backed by async database
/// pools or transactions without embedding any async runtime in `boundary-core`.
pub struct AsyncControlledHandler<S, C, I, P, R = NoRevocation> {
    interaction: ControlInteractionRef,
    store: S,
    clock: C,
    ids: I,
    policy: P,
    revocation: R,
}

impl<S, C, I, P> AsyncControlledHandler<S, C, I, P, NoRevocation>
where
    S: AsyncAuthorityStore + AsyncExecutionJournal,
    C: Clock,
    I: IdSource,
    P: AsyncControlPolicy,
{
    /// Installs async control around one exact changing-interaction contract.
    #[must_use]
    pub const fn new(
        interaction: ControlInteractionRef,
        store: S,
        clock: C,
        ids: I,
        policy: P,
    ) -> Self {
        Self {
            interaction,
            store,
            clock,
            ids,
            policy,
            revocation: NoRevocation,
        }
    }
}

impl<S, C, I, P, R> AsyncControlledHandler<S, C, I, P, R>
where
    S: AsyncAuthorityStore + AsyncExecutionJournal,
    C: Clock,
    I: IdSource,
    P: AsyncControlPolicy,
    R: ControlRevocation,
{
    /// Attaches a stateless authority-root revocation seam (`W4`).
    #[must_use]
    pub fn with_revocation<R2: ControlRevocation>(
        self,
        revocation: R2,
    ) -> AsyncControlledHandler<S, C, I, P, R2> {
        AsyncControlledHandler {
            interaction: self.interaction,
            store: self.store,
            clock: self.clock,
            ids: self.ids,
            policy: self.policy,
            revocation,
        }
    }

    /// Returns a shared view of the revocation seam.
    #[must_use]
    pub const fn revocation(&self) -> &R {
        &self.revocation
    }

    /// Returns the controlled interaction reference.
    #[must_use]
    pub const fn interaction(&self) -> &ControlInteractionRef {
        &self.interaction
    }

    /// Returns a shared view of durable storage.
    #[must_use]
    pub const fn store(&self) -> &S {
        &self.store
    }

    /// Returns a mutable view of durable storage for host maintenance.
    pub const fn store_mut(&mut self) -> &mut S {
        &mut self.store
    }

    /// Decomposes the handler into its host-provided parts.
    #[must_use]
    pub fn into_parts(self) -> (ControlInteractionRef, S, C, I, P) {
        (
            self.interaction,
            self.store,
            self.clock,
            self.ids,
            self.policy,
        )
    }

    /// Decomposes the handler into its host-provided parts including the revocation seam.
    #[must_use]
    pub fn into_parts_with_revocation(self) -> (ControlInteractionRef, S, C, I, P, R) {
        (
            self.interaction,
            self.store,
            self.clock,
            self.ids,
            self.policy,
            self.revocation,
        )
    }

    /// Creates and durably records an authorization proposal.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when time, identity, policy, validation,
    /// revocation, or durable insertion fails.
    pub async fn request(
        &mut self,
        input: NormalizedInput,
        requested_by: Actor,
        lifetime: DurationMillis,
    ) -> Result<ProposalRecord, ControlError> {
        let id = ProposalId::new(self.next_id(IdKind::Proposal)?)?;
        self.insert_new_proposal(id, input, requested_by, lifetime, false)
            .await
    }

    /// Creates or idempotently returns a proposal for a caller-supplied id.
    ///
    /// An existing proposal with `proposal_id` is returned only when its
    /// interaction, normalized input fingerprint, and requesting actor match
    /// exactly; otherwise [`ControlError::Conflict`] is returned.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when time, policy, validation, revocation,
    /// durable insertion, or exact-match verification fails.
    pub async fn request_with_id(
        &mut self,
        proposal_id: ProposalId,
        input: NormalizedInput,
        requested_by: Actor,
        lifetime: DurationMillis,
    ) -> Result<ProposalRecord, ControlError> {
        self.insert_new_proposal(proposal_id, input, requested_by, lifetime, true)
            .await
    }

    /// Creates or idempotently replays a proposal following the W4/W5/W6 request order.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] on invalid keys, null preconditions, fenced keys,
    /// idempotency conflicts, revocation, precondition failure, policy denial,
    /// or store failure.
    pub async fn request_with_options<E: AsyncControlledEffect>(
        &mut self,
        input: NormalizedInput,
        requested_by: Actor,
        lifetime: DurationMillis,
        options: ControlRequestOptions,
        effect: &mut E,
    ) -> Result<ProposalRecord, ControlError> {
        let resolved_key = resolve_input_idempotency_key(&options, &input)?;
        let tuple = match &resolved_key {
            Some(key) => {
                let tuple = RequestIdempotencyTuple::new(
                    requested_by.clone(),
                    self.interaction.interaction_id(),
                    key.clone(),
                )?;
                if self
                    .store
                    .is_not_applied_fenced(&tuple)
                    .await
                    .map_err(store_error)?
                {
                    return Err(ControlError::IdempotencyFenced(
                        "request idempotency key was permanently fenced after not-applied",
                    ));
                }
                if let Some(existing) = self
                    .store
                    .proposal_by_idempotency_key(&tuple)
                    .await
                    .map_err(store_error)?
                {
                    validate_idempotent_proposal_match(
                        &existing,
                        &self.interaction,
                        &input,
                        options.preconditions.as_ref(),
                        options.revocation_key.as_deref(),
                    )?;
                    self.check_revoked(existing.revocation_key())?;
                    self.policy.request(&existing).await.map_err(policy_error)?;
                    return Ok(existing);
                }
                Some(tuple)
            }
            None => None,
        };

        self.check_revoked(options.revocation_key.as_deref())?;
        if let Some(preconditions) = &options.preconditions
            && !effect
                .check_precondition(&input, preconditions, PreconditionPhase::Plan)
                .await?
        {
            return Err(ControlError::PreconditionFailed(
                "precondition failed at plan arrival",
            ));
        }
        let now = self.now()?;
        let proposal_id = match options.proposal_id {
            Some(id) => id,
            None => ProposalId::new(self.next_id(IdKind::Proposal)?)?,
        };
        let proposal = ProposalRecord::new_with_metadata(
            proposal_id,
            self.interaction.clone(),
            input,
            requested_by,
            now,
            now.checked_add(lifetime)?,
            resolved_key.clone(),
            options.preconditions,
            options.revocation_key,
        )?;
        self.policy.request(&proposal).await.map_err(policy_error)?;
        if let Some(tuple) = &tuple
            && self
                .store
                .is_not_applied_fenced(tuple)
                .await
                .map_err(store_error)?
        {
            return Err(ControlError::IdempotencyFenced(
                "request idempotency key was permanently fenced after not-applied",
            ));
        }
        match self
            .store
            .insert_proposal_idempotent(proposal.clone())
            .await
            .map_err(store_error)?
        {
            StoreInsert::Inserted => Ok(proposal),
            StoreInsert::Existing(existing) if resolved_key.is_some() => {
                validate_idempotent_proposal_match(
                    &existing,
                    proposal.interaction(),
                    proposal.input(),
                    proposal.preconditions(),
                    proposal.revocation_key(),
                )?;
                self.check_revoked(existing.revocation_key())?;
                self.policy.request(&existing).await.map_err(policy_error)?;
                Ok(existing)
            }
            StoreInsert::Existing(_) => Err(ControlError::Conflict("proposal id collision")),
        }
    }

    async fn insert_new_proposal(
        &mut self,
        proposal_id: ProposalId,
        input: NormalizedInput,
        requested_by: Actor,
        lifetime: DurationMillis,
        allow_exact_existing: bool,
    ) -> Result<ProposalRecord, ControlError> {
        self.check_revoked(None)?;
        let now = self.now()?;
        let proposal = ProposalRecord::new(
            proposal_id,
            self.interaction.clone(),
            input,
            requested_by,
            now,
            now.checked_add(lifetime)?,
        )?;
        self.policy.request(&proposal).await.map_err(policy_error)?;
        match self
            .store
            .insert_proposal(proposal.clone())
            .await
            .map_err(store_error)?
        {
            StoreInsert::Inserted => Ok(proposal),
            StoreInsert::Existing(existing) if allow_exact_existing => {
                validate_existing_proposal(&proposal, &existing)?;
                Ok(existing)
            }
            StoreInsert::Existing(_) => Err(ControlError::Conflict("proposal id collision")),
        }
    }

    /// Records an explicit approval or denial for a live proposal.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when the proposal is absent, mismatched,
    /// expired, or revoked, or when a host stage fails.
    pub async fn approve(
        &mut self,
        proposal_id: &ProposalId,
        decision: ApprovalDecision,
        decided_by: Actor,
        lifetime: DurationMillis,
    ) -> Result<ApprovalRecord, ControlError> {
        let now = self.now()?;
        let proposal = self.load_proposal(proposal_id).await?;
        validate_proposal_record(&self.interaction, &proposal, now)?;
        self.check_revoked(proposal.revocation_key())?;
        let expires_at = now.checked_add(lifetime)?.min(proposal.expires_at());
        let approval = ApprovalRecord::new(
            ApprovalId::new(self.next_id(IdKind::Approval)?)?,
            &proposal,
            decision,
            decided_by,
            now,
            expires_at,
        )?;
        self.policy
            .approve(&proposal, &approval)
            .await
            .map_err(policy_error)?;
        match self
            .store
            .insert_approval(approval.clone())
            .await
            .map_err(store_error)?
        {
            StoreInsert::Inserted => Ok(approval),
            StoreInsert::Existing(_) => Err(ControlError::Conflict("approval id collision")),
        }
    }

    /// Produces bounded execution authority from a live approval.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when the approval chain is invalid, denied,
    /// expired, or revoked, or when a host stage fails.
    pub async fn grant(
        &mut self,
        approval_id: &ApprovalId,
        granted_by: Actor,
        lifetime: DurationMillis,
    ) -> Result<GrantRecord, ControlError> {
        let now = self.now()?;
        let approval = self.load_approval(approval_id).await?;
        let proposal = self.load_proposal(approval.proposal_id()).await?;
        validate_approval_chain(&self.interaction, &proposal, &approval, now)?;
        self.check_revoked(proposal.revocation_key())?;
        if approval.decision() != ApprovalDecision::Approved {
            return Err(ControlError::Denied);
        }
        let expires_at = now
            .checked_add(lifetime)?
            .min(approval.expires_at())
            .min(proposal.expires_at());
        let grant = GrantRecord::new(
            GrantId::new(self.next_id(IdKind::Grant)?)?,
            &approval,
            granted_by,
            now,
            expires_at,
        )?;
        self.policy
            .grant(&proposal, &approval, &grant)
            .await
            .map_err(policy_error)?;
        match self
            .store
            .insert_grant(grant.clone())
            .await
            .map_err(store_error)?
        {
            StoreInsert::Inserted => Ok(grant),
            StoreInsert::Existing(_) => Err(ControlError::Conflict("grant id collision")),
        }
    }

    pub(super) fn check_revoked(&self, key: Option<&str>) -> Result<(), ControlError> {
        if eval_is_revoked(&self.revocation, key) {
            return Err(ControlError::Revoked("authority root is revoked"));
        }
        Ok(())
    }

    pub(super) async fn load_proposal(
        &self,
        id: &ProposalId,
    ) -> Result<ProposalRecord, ControlError> {
        self.store
            .proposal(id)
            .await
            .map_err(store_error)?
            .ok_or(ControlError::NotFound("proposal"))
    }

    pub(super) async fn load_approval(
        &self,
        id: &ApprovalId,
    ) -> Result<ApprovalRecord, ControlError> {
        self.store
            .approval(id)
            .await
            .map_err(store_error)?
            .ok_or(ControlError::NotFound("approval"))
    }

    pub(super) async fn load_grant(&self, id: &GrantId) -> Result<GrantRecord, ControlError> {
        self.store
            .grant(id)
            .await
            .map_err(store_error)?
            .ok_or(ControlError::NotFound("grant"))
    }

    pub(super) fn now(&self) -> Result<Timestamp, ControlError> {
        self.clock
            .now()
            .map_err(|error| ControlError::Clock(error.to_string()))
    }

    pub(super) fn next_id(&mut self, kind: IdKind) -> Result<String, ControlError> {
        self.ids
            .next_id(kind)
            .map_err(|error| ControlError::IdSource(error.to_string()))
    }
}
