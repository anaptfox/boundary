//! Standalone native Wasmtime runner for Blood's optional Wasm component host.
//!
//! Independent of the Rust and TypeScript Boundary implementations: depends
//! only on Wasmtime, serde_json, and sha2. Verifies exact component bytes via
//! SHA-256 before compilation, disables component-model async, enforces exact
//! `(string) -> result<string, string>` import/export signatures, and bounds
//! startup/call fuel, per-memory and aggregate memory, table/instance counts,
//! and per-invocation hostcall copy bytes.

#![forbid(unsafe_code)]

mod limits;
mod protocol;

use std::collections::BTreeSet;
use std::io;
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};
use wasmtime::component::types::ComponentItem;
use wasmtime::component::{Component, Instance, InstancePre, Linker};
use wasmtime::{Config, Engine, ResourceLimiter, Store};

use crate::limits::{GuestState, Lifetime, LimitsConfig};
use crate::protocol::{
    EngineEvent, HostCommand, HostReplyMessage, IoChannel, LoadMessage, MAX_COMPONENT_BYTES,
    MAX_CONTROL_LINE_BYTES, send_error, send_fault,
};

fn sha256_digest(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(7 + 64);
    out.push_str("sha256:");
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn build_engine() -> Result<Engine, String> {
    let mut config = Config::new();
    config.consume_fuel(true);
    config.wasm_features(wasmtime::WasmFeatures::CM_ASYNC, false);
    Engine::new(&config).map_err(|err| format!("{err:#}"))
}

fn check_and_collect_imports(
    engine: &Engine,
    component: &Component,
    interface: &str,
    provided: &BTreeSet<String>,
    expected_used: &BTreeSet<String>,
) -> Result<Vec<String>, String> {
    for name in expected_used {
        if !provided.contains(name) {
            return Err(format!("used import {name:?} is not in provided offer"));
        }
    }
    let mut actual_used = BTreeSet::new();
    let mut unmapped = Vec::new();
    for (import_name, item) in component.component_type().imports(engine) {
        match item.ty {
            ComponentItem::ComponentInstance(instance) => {
                for (func_name, _) in instance.exports(engine) {
                    if import_name == interface && provided.contains(func_name) {
                        actual_used.insert(func_name.to_owned());
                    } else {
                        unmapped.push(format!("{import_name}#{func_name}"));
                    }
                }
            }
            ComponentItem::ComponentFunc(_) | ComponentItem::CoreFunc(_) => {
                unmapped.push(import_name.to_owned());
            }
            _ => {}
        }
    }
    if !unmapped.is_empty() {
        unmapped.sort();
        return Err(format!("unmapped imports: {}", unmapped.join(", ")));
    }
    if actual_used != *expected_used {
        return Err("engine import set disagreed with Blood checked component".to_owned());
    }
    Ok(actual_used.into_iter().collect())
}

fn prepare_linker(
    engine: &Engine,
    component: &Component,
    interface: &str,
    used_imports: &[String],
    io: &Arc<Mutex<IoChannel>>,
) -> Result<InstancePre<GuestState>, String> {
    let mut linker: Linker<GuestState> = Linker::new(engine);
    if !used_imports.is_empty() {
        let mut instance = linker
            .instance(interface)
            .map_err(|err| format!("{err:#}"))?;
        for import_name in used_imports {
            let io_ref = Arc::clone(io);
            let name_owned = import_name.clone();
            instance
                .func_wrap(
                    import_name,
                    move |mut store,
                          (request,): (String,)|
                          -> wasmtime::Result<(Result<String, String>,)> {
                        store.data_mut().charge_hostcall(request.len(), "request")?;
                        let reply = {
                            let mut guard = io_ref
                                .lock()
                                .map_err(|_| wasmtime::Error::msg("ipc lock poisoned"))?;
                            guard
                                .send(&EngineEvent::Hostcall {
                                    name: &name_owned,
                                    request: &request,
                                })
                                .map_err(|err| {
                                    wasmtime::Error::msg(format!("ipc write failed: {err}"))
                                })?;
                            let Some(line) = guard
                                .read_line_bounded(MAX_CONTROL_LINE_BYTES)
                                .map_err(|err| {
                                    wasmtime::Error::msg(format!("ipc read failed: {err}"))
                                })?
                            else {
                                return Err(wasmtime::Error::msg(
                                    "host closed channel during hostcall",
                                ));
                            };
                            serde_json::from_str::<HostReplyMessage>(&line).map_err(|err| {
                                wasmtime::Error::msg(format!("invalid hostreply: {err}"))
                            })?
                        };
                        if reply.op != "hostreply" {
                            return Err(wasmtime::Error::msg(
                                "unexpected reply op during hostcall",
                            ));
                        }
                        let result = match reply.kind.as_str() {
                            "ok" => Ok(reply.text),
                            "err" => Err(reply.text),
                            "unknown" => {
                                return Err(wasmtime::Error::msg(format!(
                                    "host import {name_owned:?} uncertain: {}",
                                    reply.text
                                )));
                            }
                            other => {
                                return Err(wasmtime::Error::msg(format!(
                                    "unsupported hostreply kind {other:?}"
                                )));
                            }
                        };
                        let (Ok(payload) | Err(payload)) = &result;
                        store.data_mut().charge_hostcall(payload.len(), "reply")?;
                        Ok((result,))
                    },
                )
                .map_err(|err| format!("{err:#}"))?;
        }
    }
    linker
        .instantiate_pre(component)
        .map_err(|err| format!("{err:#}"))
}

fn build_instance(
    engine: &Engine,
    linked: &InstancePre<GuestState>,
    limits: LimitsConfig,
    io: &Arc<Mutex<IoChannel>>,
) -> Result<(Store<GuestState>, Instance), (&'static str, String)> {
    let mut store = Store::new(engine, GuestState::new(limits));
    store.limiter(|state| state as &mut dyn ResourceLimiter);
    store
        .set_fuel(limits.startup_fuel)
        .map_err(|err| ("not-started", format!("fuel budget rejected: {err}")))?;
    {
        let mut guard = io
            .lock()
            .map_err(|_| ("not-started", "ipc lock poisoned".to_owned()))?;
        guard
            .send(&EngineEvent::Phase { phase: "startup" })
            .map_err(|err| ("not-started", format!("ipc write failed: {err}")))?;
    }
    let instance = linked
        .instantiate(&mut store)
        .map_err(|err| ("unknown", format!("{err:#}")))?;
    Ok((store, instance))
}

fn read_load_request(io: &Arc<Mutex<IoChannel>>) -> io::Result<Option<(LoadMessage, Vec<u8>)>> {
    let mut guard = match io.lock() {
        Ok(g) => g,
        Err(_) => return Ok(None),
    };
    let Some(line) = guard.read_line_bounded(65_536)? else {
        return Ok(None);
    };
    let load = match serde_json::from_str::<LoadMessage>(&line) {
        Ok(msg) if msg.op == "load" => msg,
        Ok(_) => {
            let _ = guard.send(&EngineEvent::Error {
                certainty: "not-started",
                reason: "first message must be load",
            });
            return Ok(None);
        }
        Err(err) => {
            let reason = format!("invalid load header: {err}");
            let _ = guard.send(&EngineEvent::Error {
                certainty: "not-started",
                reason: &reason,
            });
            return Ok(None);
        }
    };
    if load.byte_len == 0 || load.byte_len > MAX_COMPONENT_BYTES {
        let _ = guard.send(&EngineEvent::Error {
            certainty: "not-started",
            reason: "component byte length out of bounds",
        });
        return Ok(None);
    }
    if let Err(msg) = load.limits.validate() {
        let _ = guard.send(&EngineEvent::Error {
            certainty: "not-started",
            reason: msg,
        });
        return Ok(None);
    }
    let bytes = match guard.read_exact_bytes(load.byte_len) {
        Ok(b) => b,
        Err(err) => {
            let reason = format!("truncated component bytes: {err}");
            let _ = guard.send(&EngineEvent::Error {
                certainty: "not-started",
                reason: &reason,
            });
            return Ok(None);
        }
    };
    Ok(Some((load, bytes)))
}

fn run() -> io::Result<()> {
    let io = Arc::new(Mutex::new(IoChannel::new()));
    let Some((load, bytes)) = read_load_request(&io)? else {
        return Ok(());
    };

    let actual_digest = sha256_digest(&bytes);
    if actual_digest != load.component_digest {
        send_error(
            &io,
            "not-started",
            "component bytes digest did not match checked digest",
        );
        return Ok(());
    }

    let engine = match build_engine() {
        Ok(engine) => engine,
        Err(reason) => {
            send_error(&io, "not-started", &reason);
            return Ok(());
        }
    };
    let component = match Component::from_binary(&engine, &bytes) {
        Ok(component) => component,
        Err(err) => {
            send_error(&io, "not-started", &format!("{err:#}"));
            return Ok(());
        }
    };
    let provided: BTreeSet<String> = load.provided.into_iter().collect();
    let expected_used: BTreeSet<String> = load.used.into_iter().collect();
    let used_imports = match check_and_collect_imports(
        &engine,
        &component,
        &load.interface,
        &provided,
        &expected_used,
    ) {
        Ok(used) => used,
        Err(reason) => {
            send_error(&io, "not-started", &reason);
            return Ok(());
        }
    };
    let linked = match prepare_linker(&engine, &component, &load.interface, &used_imports, &io) {
        Ok(linked) => linked,
        Err(reason) => {
            send_error(&io, "not-started", &reason);
            return Ok(());
        }
    };
    let mut live: Option<(Store<GuestState>, Instance)> =
        match build_instance(&engine, &linked, load.limits, &io) {
            Ok(pair) => Some(pair),
            Err((certainty, reason)) => {
                send_error(&io, certainty, &reason);
                return Ok(());
            }
        };
    let mut fresh = true;

    if let Ok(mut guard) = io.lock() {
        guard.send(&EngineEvent::Ready {
            component_digest: &actual_digest,
        })?;
    }

    loop {
        let line = {
            let mut guard = match io.lock() {
                Ok(g) => g,
                Err(_) => return Ok(()),
            };
            match guard.read_line_bounded(MAX_CONTROL_LINE_BYTES)? {
                Some(line) => line,
                None => return Ok(()),
            }
        };
        let cmd = match serde_json::from_str::<HostCommand>(&line) {
            Ok(cmd) => cmd,
            Err(err) => {
                send_fault(&io, "not-started", &format!("invalid command: {err}"));
                return Ok(());
            }
        };
        match cmd {
            HostCommand::Close => return Ok(()),
            HostCommand::Call { export, input } => {
                if live.is_none() || (load.lifetime == Lifetime::PerCall && !fresh) {
                    live = None;
                    match build_instance(&engine, &linked, load.limits, &io) {
                        Ok(pair) => live = Some(pair),
                        Err((certainty, reason)) => {
                            send_fault(&io, certainty, &reason);
                            continue;
                        }
                    }
                }
                fresh = false;

                let Some((store, instance)) = live.as_mut() else {
                    send_fault(&io, "not-started", "no live store");
                    continue;
                };
                if let Err(err) = store.set_fuel(load.limits.call_fuel) {
                    send_fault(&io, "unknown", &format!("fuel budget rejected: {err}"));
                    continue;
                }
                store.data_mut().reset_hostcall_budget();
                if let Ok(mut guard) = io.lock() {
                    let _ = guard.send(&EngineEvent::Phase { phase: "call" });
                }

                let func = match instance
                    .get_typed_func::<(String,), (Result<String, String>,)>(&mut *store, &export)
                {
                    Ok(func) => func,
                    Err(err) => {
                        send_fault(
                            &io,
                            "unknown",
                            &format!("unsupported or missing export {export:?}: {err:#}"),
                        );
                        continue;
                    }
                };
                let outcome = func.call(&mut *store, (input,));
                let mut guard = match io.lock() {
                    Ok(g) => g,
                    Err(_) => return Ok(()),
                };
                match outcome {
                    Ok((Ok(text),)) => guard.send(&EngineEvent::Result {
                        kind: "ok",
                        text: Some(&text),
                        certainty: None,
                        reason: None,
                    })?,
                    Ok((Err(text),)) => guard.send(&EngineEvent::Result {
                        kind: "err",
                        text: Some(&text),
                        certainty: None,
                        reason: None,
                    })?,
                    Err(err) => {
                        live = None;
                        let reason = format!("{err:#}");
                        guard.send(&EngineEvent::Result {
                            kind: "fault",
                            text: None,
                            certainty: Some("unknown"),
                            reason: Some(&reason),
                        })?;
                    }
                }
            }
        }
    }
}

fn main() {
    let _ = run();
}
