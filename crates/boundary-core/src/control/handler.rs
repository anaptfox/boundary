use super::outcome::{policy_error, store_error};
use super::validation::validate_existing_proposal;
use super::{
    Actor, ApprovalDecision, ApprovalId, ApprovalRecord, AuthorityStore, Clock, ControlError,
    ControlInteractionRef, ControlPolicy, DurationMillis, ExecutionJournal, GrantId, GrantRecord,
    IdKind, IdSource, NormalizedInput, ProposalId, ProposalRecord, StoreInsert, Timestamp,
};

mod execute;

pub(super) struct Authorized {
    pub(super) proposal: ProposalRecord,
    pub(super) grant: GrantRecord,
}

/// Coordinates durable authority, fenced application, verification, and recovery.
///
/// The handler does not implement an interaction and does not modify a program.
/// Hosts explicitly wrap a changing interaction and provide persistence, time,
/// identity, policy, and effect adapters.
pub struct ControlledHandler<S, C, I, P> {
    interaction: ControlInteractionRef,
    store: S,
    clock: C,
    ids: I,
    policy: P,
}

impl<S, C, I, P> ControlledHandler<S, C, I, P>
where
    S: AuthorityStore + ExecutionJournal,
    C: Clock,
    I: IdSource,
    P: ControlPolicy,
{
    /// Installs control around one exact changing-interaction contract.
    #[must_use]
    pub fn new(interaction: ControlInteractionRef, store: S, clock: C, ids: I, policy: P) -> Self {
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
    pub fn request(
        &mut self,
        input: NormalizedInput,
        requested_by: Actor,
        lifetime: DurationMillis,
    ) -> Result<ProposalRecord, ControlError> {
        let id = ProposalId::new(self.next_id(IdKind::Proposal)?)?;
        self.insert_new_proposal(id, input, requested_by, lifetime, false)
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
    pub fn request_with_id(
        &mut self,
        proposal_id: ProposalId,
        input: NormalizedInput,
        requested_by: Actor,
        lifetime: DurationMillis,
    ) -> Result<ProposalRecord, ControlError> {
        self.insert_new_proposal(proposal_id, input, requested_by, lifetime, true)
    }

    fn insert_new_proposal(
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
        self.policy.request(&proposal).map_err(policy_error)?;
        match self
            .store
            .insert_proposal(proposal.clone())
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
    pub fn approve(
        &mut self,
        proposal_id: &ProposalId,
        decision: ApprovalDecision,
        decided_by: Actor,
        lifetime: DurationMillis,
    ) -> Result<ApprovalRecord, ControlError> {
        let now = self.now()?;
        let proposal = self.load_proposal(proposal_id)?;
        self.validate_proposal(&proposal, now)?;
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
            .map_err(policy_error)?;
        match self
            .store
            .insert_approval(approval.clone())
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
    pub fn grant(
        &mut self,
        approval_id: &ApprovalId,
        granted_by: Actor,
        lifetime: DurationMillis,
    ) -> Result<GrantRecord, ControlError> {
        let now = self.now()?;
        let approval = self.load_approval(approval_id)?;
        let proposal = self.load_proposal(approval.proposal_id())?;
        self.validate_approval(&proposal, &approval, now)?;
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
            .map_err(policy_error)?;
        match self
            .store
            .insert_grant(grant.clone())
            .map_err(store_error)?
        {
            StoreInsert::Inserted => Ok(grant),
            StoreInsert::Existing(_) => Err(ControlError::Conflict("grant id collision")),
        }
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
