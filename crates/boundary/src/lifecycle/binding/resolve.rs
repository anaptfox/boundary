use super::{
    BoundInteraction, BoundRequest, Installation, InstallationAvailability, InstallationCatalog,
    InstalledInteraction, InteractionMode, ProjectedInteraction, Projection, UnrealizedIssue,
    UnrealizedReason, UnrealizedReport,
};
use crate::{Compatibility, Program, ProgramBuilder, contract_compatibility};

pub(super) fn revoked_installation_report<C: Sync + ?Sized>(
    projection: &Projection,
    installation: &Installation<C>,
) -> UnrealizedReport {
    let issues = projection
        .manifest()
        .interactions()
        .iter()
        .map(|selected| {
            UnrealizedIssue::new(
                selected.alias().to_owned(),
                selected.interaction_id().clone(),
                None,
                UnrealizedReason::InstallationRevoked,
                "the Installation was revoked before binding",
            )
        })
        .collect();
    UnrealizedReport::new(
        projection.manifest().clone(),
        installation.manifest().installation_id().clone(),
        issues,
    )
}

pub(super) fn resolve_interactions<C: Sync + ?Sized>(
    projection: &Projection,
    installation: &Installation<C>,
) -> (Vec<BoundInteraction>, Vec<UnrealizedIssue>) {
    let mut interactions = Vec::new();
    let mut issues = Vec::new();
    if installation.is_revoked() {
        for selected in projection.manifest().interactions() {
            issues.push(UnrealizedIssue::new(
                selected.alias().to_owned(),
                selected.interaction_id().clone(),
                None,
                UnrealizedReason::InstallationRevoked,
                "the Installation was revoked before binding",
            ));
        }
    }
    for selected in projection.manifest().interactions() {
        resolve_selected(
            selected,
            projection.manifest().program(),
            installation,
            &mut interactions,
            &mut issues,
        );
    }
    (interactions, issues)
}

fn resolve_selected<C: Sync + ?Sized>(
    selected: &ProjectedInteraction,
    expected_program: &Program,
    installation: &Installation<C>,
    interactions: &mut Vec<BoundInteraction>,
    issues: &mut Vec<UnrealizedIssue>,
) {
    let Some(installed) = installation.interaction(selected.interaction_id()) else {
        issues.push(UnrealizedIssue::new(
            selected.alias().to_owned(),
            selected.interaction_id().clone(),
            None,
            UnrealizedReason::MissingInteraction,
            "the Installation does not realize this interaction",
        ));
        return;
    };
    let Some(expected_descriptor) = expected_program.interaction(selected.interaction_id()) else {
        issues.push(UnrealizedIssue::new(
            selected.alias().to_owned(),
            selected.interaction_id().clone(),
            None,
            UnrealizedReason::InvalidLifecycleArtifact,
            "the Projection Program does not contain its selected interaction",
        ));
        return;
    };
    let Some(actual_descriptor) = installation
        .manifest()
        .program()
        .interaction(selected.interaction_id())
    else {
        issues.push(UnrealizedIssue::new(
            selected.alias().to_owned(),
            selected.interaction_id().clone(),
            None,
            UnrealizedReason::InvalidLifecycleArtifact,
            "the Installation Program does not contain its installed interaction",
        ));
        return;
    };
    if let Some(message) =
        incompatible_contract_message(expected_descriptor.contract(), actual_descriptor.contract())
    {
        issues.push(UnrealizedIssue::new(
            selected.alias().to_owned(),
            selected.interaction_id().clone(),
            None,
            UnrealizedReason::IncompatibleContract,
            message,
        ));
        return;
    }
    if installed.input_arity() != selected.input_arity() {
        issues.push(UnrealizedIssue::new(
            selected.alias().to_owned(),
            selected.interaction_id().clone(),
            None,
            UnrealizedReason::IncompatibleArity,
            "expected and actual input arities differ",
        ));
        return;
    }
    for mode in selected.modes().iter() {
        resolve_mode(selected, installed, mode, interactions, issues);
    }
}

fn resolve_mode(
    selected: &ProjectedInteraction,
    installed: &InstalledInteraction,
    mode: InteractionMode,
    interactions: &mut Vec<BoundInteraction>,
    issues: &mut Vec<UnrealizedIssue>,
) {
    let Some(realization_id) = installed.realization(mode) else {
        issues.push(UnrealizedIssue::new(
            selected.alias().to_owned(),
            selected.interaction_id().clone(),
            Some(mode),
            match mode {
                InteractionMode::Direct => UnrealizedReason::MissingDirect,
                InteractionMode::Request => UnrealizedReason::MissingRequest,
            },
            format!("the Installation does not realize {mode:?} mode").to_lowercase(),
        ));
        return;
    };
    match mode {
        InteractionMode::Direct => interactions.push(BoundInteraction::direct(
            selected.alias().to_owned(),
            selected.interaction_id().clone(),
            selected.contract_digest().clone(),
            installed.contract_digest().clone(),
            selected.input_arity(),
            realization_id.clone(),
        )),
        InteractionMode::Request => match installed.request_identity() {
            Some(identity) => interactions.push(BoundInteraction::request(
                selected.alias().to_owned(),
                selected.interaction_id().clone(),
                selected.contract_digest().clone(),
                installed.contract_digest().clone(),
                selected.input_arity(),
                realization_id.clone(),
                BoundRequest::new(
                    identity.control_digest().clone(),
                    identity.preview_schema().clone(),
                ),
            )),
            None => issues.push(UnrealizedIssue::new(
                selected.alias().to_owned(),
                selected.interaction_id().clone(),
                Some(InteractionMode::Request),
                UnrealizedReason::MismatchedRequestIdentity,
                "the request realization lacks exact control identity",
            )),
        },
    }
}

fn incompatible_contract_message(
    expected: &crate::InteractionContract,
    actual: &crate::InteractionContract,
) -> Option<String> {
    match contract_compatibility(expected, actual) {
        Compatibility::Compatible => None,
        Compatibility::Incompatible { path, reason } => Some(format!(
            "the installed contract is incompatible at {path}: {reason}"
        )),
    }
}

pub(super) fn actual_program<C: Sync + ?Sized>(
    projection: &Projection,
    installation: &Installation<C>,
) -> Result<Program, String> {
    // Successful resolution pins every distinct selection to an installed ID.
    let installed = installation.manifest().program();
    if projection.manifest().interactions().len() == installed.interactions().len() {
        return Ok(installed.clone());
    }
    let mut builder = ProgramBuilder::default();
    for selected in projection.manifest().interactions() {
        let descriptor = installation
            .manifest()
            .program()
            .interaction(selected.interaction_id())
            .ok_or_else(|| {
                "bound interaction disappeared from the Installation Program".to_owned()
            })?;
        builder = builder
            .descriptor(descriptor.clone())
            .map_err(|error| error.to_string())?;
    }
    builder.finish().map_err(|error| error.to_string())
}

pub(super) fn actual_catalog<C: Sync + ?Sized>(
    projection: &Projection,
    installation: &Installation<C>,
    actual_program: &crate::Program,
) -> Result<InstallationCatalog, String> {
    let mut availability = std::collections::BTreeMap::new();
    for selected in projection.manifest().interactions() {
        let installed = installation
            .interaction(selected.interaction_id())
            .ok_or_else(|| "bound interaction disappeared from its Installation".to_owned())?;
        let direct = selected
            .modes()
            .contains(InteractionMode::Direct)
            .then(|| installed.realization(InteractionMode::Direct).cloned())
            .flatten();
        let entry = if selected.modes().contains(InteractionMode::Request) {
            let identity = installed
                .request_identity()
                .ok_or_else(|| "bound request realization lost its control identity".to_owned())?;
            let realization_id = installed
                .realization(InteractionMode::Request)
                .cloned()
                .ok_or_else(|| "bound request realization lost its identity".to_owned())?;
            InstallationAvailability::controlled(
                direct,
                realization_id,
                identity.control_digest().clone(),
                identity.preview_schema().clone(),
            )
        } else {
            InstallationAvailability::direct_only(direct)
        };
        availability.insert(selected.interaction_id().clone(), entry);
    }
    InstallationCatalog::new(actual_program, availability)
}

pub(super) fn artifact_report<C: Sync + ?Sized>(
    projection: &Projection,
    installation: &Installation<C>,
    message: String,
) -> UnrealizedReport {
    let issues = projection
        .manifest()
        .interactions()
        .first()
        .map_or_default(|selected| {
            vec![UnrealizedIssue::new(
                selected.alias().to_owned(),
                selected.interaction_id().clone(),
                None,
                UnrealizedReason::InvalidLifecycleArtifact,
                message,
            )]
        });
    UnrealizedReport::new(
        projection.manifest().clone(),
        installation.manifest().installation_id().clone(),
        issues,
    )
}
