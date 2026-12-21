#![cfg(feature = "schemars")]
#![allow(unknown_lints, clippy::unused_async_trait_impl)]
//! Native module and host builders preserve the checked typed lifecycle.

use boundary_core::{
    ChangeFootprint, ChangesState, Handler, Interaction, NoError, ReadFootprint, ReadOnly,
    StaticInteractionId,
    handoff::{
        CheckedHandoff, HandoffInvocation, HandoffOutcome, HandoffTransport, HandoffTransportError,
        RemoteCaller, RemoteRequestError, TransportFault, checked_handoff,
    },
    interaction_id,
    lifecycle::{
        AdmitAll, HostBuilder, InstallationId, Module, RealizationId, RequestCapability,
        RequestCapabilityFault, RequestControlDigest, RequestIdentity, admit_all,
        compile_interaction, direct_realization, handle, identified_request_realization,
    },
};
use futures::executor::block_on;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    error::Error,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

#[derive(Deserialize, JsonSchema, Serialize)]
#[serde(deny_unknown_fields)]
struct ReadList {
    attempt: String,
}

#[derive(Deserialize, JsonSchema, Serialize)]
#[serde(deny_unknown_fields)]
struct SaveList {
    request_key: String,
    titles: Vec<String>,
}

macro_rules! value_interaction {
    ($type:ty, $id:literal, $effect:ty, $footprint:expr) => {
        impl Interaction for $type {
            const ID: StaticInteractionId = interaction_id!($id);
            type Effect = $effect;
            type Output = Value;
            type Error = NoError;
            type InputCodec = boundary_core::JsonCodec<Self>;
            type OutputCodec = boundary_core::JsonCodec<Value>;
            type ErrorCodec = NoError;

            fn footprint() -> <$effect as boundary_core::EffectClass>::Footprint {
                $footprint
            }
        }
    };
}

value_interaction!(
    ReadList,
    "lists.receipt",
    ReadOnly,
    ReadFootprint::new(&["lists"])
);
value_interaction!(
    SaveList,
    "lists.save",
    ChangesState,
    ChangeFootprint::new(&["lists"], &["lists"])
);

struct ReceiptReader;
impl Handler<ReadList, ()> for ReceiptReader {
    async fn handle(&self, _context: &(), _input: ReadList) -> Result<Value, NoError> {
        Ok(json!({"saved": true, "revision": 7}))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ShortlistReceipt {
    request_key: String,
    titles: Vec<String>,
}

#[derive(Default)]
struct ShortlistStore {
    writes: usize,
    receipts: BTreeMap<String, ShortlistReceipt>,
}

struct SaveRequester(Arc<Mutex<ShortlistStore>>);
impl RequestCapability<SaveList, ()> for SaveRequester {
    async fn request<'a>(
        &'a self,
        _context: &'a (),
        input: SaveList,
    ) -> Result<Value, RequestCapabilityFault> {
        if let Ok(mut store) = self.0.lock() {
            store.writes += 1;
            store.receipts.insert(
                input.request_key.clone(),
                ShortlistReceipt {
                    request_key: input.request_key,
                    titles: input.titles.clone(),
                },
            );
        }
        Ok(json!({"preview": input.titles, "status": "awaiting-review"}))
    }
}

struct LostReplyTransport<'a> {
    server: CheckedHandoff<'a, (), AdmitAll>,
    sends: AtomicUsize,
    dispatch: bool,
}

impl HandoffTransport for LostReplyTransport<'_> {
    async fn invoke(
        &self,
        invocation: HandoffInvocation,
    ) -> Result<HandoffOutcome, HandoffTransportError> {
        self.sends.fetch_add(1, Ordering::SeqCst);
        if self.dispatch {
            let _ = self.server.invoke(invocation, &()).await;
        }
        Err(TransportFault.into())
    }
}

#[test]
fn one_module_selects_direct_receipt_and_request_save() -> Result<(), Box<dyn Error>> {
    block_on(async {
        let receipt = compile_interaction::<ReadList>()?;
        let save = compile_interaction::<SaveList>()?;
        let selection = Module::new()
            .direct("receipt", &receipt)?
            .request("save", &save)?
            .project()?;
        let host = HostBuilder::new(InstallationId::new("shortlist:host:1")?)
            .contribute(direct_realization(
                &receipt,
                RealizationId::new("lists:receipt:v1")?,
                ReceiptReader,
            ))
            .contribute(identified_request_realization(
                &save,
                RealizationId::new("lists:save-request:v1")?,
                RequestIdentity::new(
                    RequestControlDigest::parse(format!("sha256:{}", "1".repeat(64)))?,
                    boundary_core::PortableSchema::any(),
                ),
                SaveRequester(Arc::new(Mutex::new(ShortlistStore::default()))),
            ))
            .build(&selection, admit_all())?;

        let receipt_handle = handle(&selection, "receipt", &receipt)?;
        let save_handle = handle(&selection, "save", &save)?;
        let caller = host.binding().caller();
        assert_eq!(
            caller
                .call(
                    &(),
                    &receipt_handle,
                    ReadList {
                        attempt: "a-1".to_owned(),
                    },
                )
                .await?,
            json!({"saved": true, "revision": 7})
        );
        assert_eq!(
            caller
                .request(
                    &(),
                    &save_handle,
                    SaveList {
                        request_key: "shortlist:local-1".to_owned(),
                        titles: vec!["One".to_owned(), "Two".to_owned()],
                    },
                )
                .await?,
            json!({
                "preview": ["One", "Two"],
                "status": "awaiting-review"
            })
        );
        Ok(())
    })
}

#[test]
fn lost_request_reply_recovers_by_receipt_without_retry() -> Result<(), Box<dyn Error>> {
    block_on(async {
        let receipt = compile_interaction::<ReadList>()?;
        let save = compile_interaction::<SaveList>()?;
        let selection = Module::new()
            .direct("receipt", &receipt)?
            .request("save", &save)?
            .project()?;

        let store = Arc::new(Mutex::new(ShortlistStore::default()));
        let host = HostBuilder::new(InstallationId::new("shortlist:lost-reply:1")?)
            .contribute(direct_realization(
                &receipt,
                RealizationId::new("lists:lost-reply-receipt:v1")?,
                ReceiptReader,
            ))
            .contribute(identified_request_realization(
                &save,
                RealizationId::new("lists:lost-reply-save:v1")?,
                RequestIdentity::new(
                    RequestControlDigest::parse(format!("sha256:{}", "4".repeat(64)))?,
                    boundary_core::PortableSchema::any(),
                ),
                SaveRequester(Arc::clone(&store)),
            ))
            .build(&selection, admit_all())?;
        let save_handle = handle(&selection, "save", &save)?;
        let transport = LostReplyTransport {
            server: checked_handoff(host.binding()),
            sends: AtomicUsize::new(0),
            dispatch: true,
        };
        let remote = RemoteCaller::new(host.binding().manifest().clone(), transport);
        let error = remote
            .request(
                &save_handle,
                SaveList {
                    request_key: "shortlist:request-2".to_owned(),
                    titles: vec!["Three".to_owned(), "Four".to_owned()],
                },
            )
            .await
            .err()
            .ok_or("response is lost after the server writes the receipt")?;

        assert!(matches!(error, RemoteRequestError::Transport(_)));
        assert_eq!(
            error.certainty(),
            boundary_core::lifecycle::InvocationCertainty::Unknown
        );
        assert_eq!(remote.transport().sends.load(Ordering::SeqCst), 1);
        let store = store.lock().map_err(|_| "shortlist store lock poisoned")?;
        assert_eq!(store.writes, 1);
        let receipt = store
            .receipts
            .get("shortlist:request-2")
            .ok_or("matching shortlist receipt is missing")?;
        assert_eq!(receipt.request_key, "shortlist:request-2");
        assert_eq!(receipt.titles, ["Three", "Four"]);
        Ok(())
    })
}

#[test]
fn missing_request_receipt_keeps_lost_reply_unknown() -> Result<(), Box<dyn Error>> {
    block_on(async {
        let receipt = compile_interaction::<ReadList>()?;
        let save = compile_interaction::<SaveList>()?;
        let selection = Module::new()
            .direct("receipt", &receipt)?
            .request("save", &save)?
            .project()?;
        let store = Arc::new(Mutex::new(ShortlistStore::default()));
        let host = HostBuilder::new(InstallationId::new("shortlist:missing-receipt:1")?)
            .contribute(direct_realization(
                &receipt,
                RealizationId::new("lists:missing-receipt-read:v1")?,
                ReceiptReader,
            ))
            .contribute(identified_request_realization(
                &save,
                RealizationId::new("lists:missing-receipt-save:v1")?,
                RequestIdentity::new(
                    RequestControlDigest::parse(format!("sha256:{}", "5".repeat(64)))?,
                    boundary_core::PortableSchema::any(),
                ),
                SaveRequester(Arc::clone(&store)),
            ))
            .build(&selection, admit_all())?;
        let save_handle = handle(&selection, "save", &save)?;
        let transport = LostReplyTransport {
            server: checked_handoff(host.binding()),
            sends: AtomicUsize::new(0),
            dispatch: false,
        };
        let remote = RemoteCaller::new(host.binding().manifest().clone(), transport);
        let error = remote
            .request(
                &save_handle,
                SaveList {
                    request_key: "shortlist:no-evidence-3".to_owned(),
                    titles: vec!["Five".to_owned()],
                },
            )
            .await
            .err()
            .ok_or("transport failure gives no positive or negative evidence")?;
        assert_eq!(
            error.certainty(),
            boundary_core::lifecycle::InvocationCertainty::Unknown
        );
        assert_eq!(remote.transport().sends.load(Ordering::SeqCst), 1);
        let store = store.lock().map_err(|_| "shortlist store lock poisoned")?;
        assert_eq!(store.writes, 0);
        assert!(!store.receipts.contains_key("shortlist:no-evidence-3"));
        Ok(())
    })
}
