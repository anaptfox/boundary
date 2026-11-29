use super::handler::Authorized;
use super::outcome::{policy_error, store_error};
use super::validation::{
    validate_approval_chain, validate_existing_proposal, validate_grant_chain,
    validate_proposal_record,
};
use super::{
    Actor, ApprovalDecision, ApprovalId, ApprovalRecord, AsyncAuthorityStore, AsyncControlPolicy,
    AsyncExecutionJournal, Clock, ControlError, ControlInteractionRef, DurationMillis, GrantId,
    GrantRecord, IdKind, IdSource, NormalizedInput, ProposalId, ProposalRecord, StoreInsert,
    Timestamp,
};

mod execute;

/// Asynchronous coordinator for durable authority, fenced application,
/// verification, and recovery.
///
/// Mirrors [`super::ControlledHandler`] for hosts backed by async database
/// pools or transactions without embedding any async runtime in `boundary-core`.
pub struct AsyncControlledHandler<S, C, I, P> {
    interaction: ControlInteractionRef,
    store: S,
    clock: C,
    ids: I,
    policy: P,
}

impl<S, C, I, P> AsyncControlledHandler<S, C, I, P>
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
        }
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

    /// Creates and durably records an authorization proposal.
    ///
    /// # Errors
    ///
    /// Returns [`ControlError`] when time, identity, policy, validation, or
    /// durable insertion fails.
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
    /// Returns [`ControlError`] when time, policy, validation, durable
    /// insertion, or exact-match verification fails.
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

    async fn insert_new_proposal(
        &mut self,
        proposal_id: ProposalId,
        input: NormalizedInput,
        requested_by: Actor,
        lifetime: DurationMillis,
        allow_exact_existing: bool,
    ) -> Result<ProposalRecord, ControlError> {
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
    /// Returns [`ControlError`] when the proposal is absent, mismatched, or
    /// expired, or when a host stage fails.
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
    /// Returns [`ControlError`] when the approval chain is invalid, denied, or
    /// expired, or when a host stage fails.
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

    async fn load_approval(&self, id: &ApprovalId) -> Result<ApprovalRecord, ControlError> {
        self.store
            .approval(id)
            .await
            .map_err(store_error)?
            .ok_or(ControlError::NotFound("approval"))
    }

    async fn load_grant(&self, id: &GrantId) -> Result<GrantRecord, ControlError> {
        self.store
            .grant(id)
            .await
            .map_err(store_error)?
            .ok_or(ControlError::NotFound("grant"))
    }

    pub(super) async fn load_authorized(
        &self,
        grant_id: &GrantId,
        now: Timestamp,
    ) -> Result<Authorized, ControlError> {
        let grant = self.load_grant(grant_id).await?;
        let approval = self.load_approval(grant.approval_id()).await?;
        let proposal = self.load_proposal(grant.proposal_id()).await?;
        validate_grant_chain(&self.interaction, &proposal, &approval, &grant, now)?;
        Ok(Authorized { proposal, grant })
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
