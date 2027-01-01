//! Round-trip the packed Blood consumer's manifests through native Rust validation.
use boundary::lifecycle::{BindingManifest, InstallationManifest, ProjectionManifest};
use serde::{Deserialize, Serialize};
use std::{error::Error, io};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifests {
    developer_projection: ProjectionManifest,
    agent_projection: ProjectionManifest,
    installation: InstallationManifest,
    developer_binding: BindingManifest,
    agent_binding: BindingManifest,
}

fn main() -> Result<(), Box<dyn Error>> {
    let manifests: Manifests = serde_json::from_reader(io::stdin().lock())?;
    serde_json::to_writer(io::stdout().lock(), &manifests)?;
    Ok(())
}
