use std::sync::{Arc, Mutex};

use super::{BindingManifest, Projection};

// One successful root manifest per installation. Projection clones share a
// token; deserialization or a new selection creates a fresh one. A digest
// alone would miss documentation and annotations carried by the manifest.
#[derive(Default)]
pub(in crate::lifecycle) struct PreparedSlot(Mutex<Option<Prepared>>);

struct Prepared {
    token: Arc<()>,
    manifest: Arc<BindingManifest>,
}

impl PreparedSlot {
    pub(super) fn get(&self, projection: &Projection) -> Option<BindingManifest> {
        let manifest = {
            let slot = self.0.try_lock().ok()?;
            let prepared = slot.as_ref()?;
            if !Arc::ptr_eq(&prepared.token, &projection.token) {
                return None;
            }
            Arc::clone(&prepared.manifest)
        };
        Some((*manifest).clone())
    }

    pub(super) fn remember(&self, projection: &Projection, manifest: &BindingManifest) {
        let prepared = Prepared {
            token: Arc::clone(&projection.token),
            manifest: Arc::new(manifest.clone()),
        };
        if let Ok(mut slot) = self.0.try_lock() {
            *slot = Some(prepared);
        }
    }
}
