//! Bounded stdin/stdout IPC framing between Blood and the native Wasmtime engine.

use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::limits::{Lifetime, LimitsConfig};

pub(crate) const MAX_COMPONENT_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const MAX_CONTROL_LINE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoadMessage {
    pub(crate) op: String,
    pub(crate) byte_len: usize,
    pub(crate) component_digest: String,
    pub(crate) interface: String,
    pub(crate) provided: Vec<String>,
    pub(crate) used: Vec<String>,
    pub(crate) lifetime: Lifetime,
    pub(crate) limits: LimitsConfig,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub(crate) enum HostCommand {
    Call { export: String, input: String },
    Close,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostReplyMessage {
    pub(crate) op: String,
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) text: String,
}

#[derive(Serialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub(crate) enum EngineEvent<'a> {
    Ready {
        #[serde(rename = "componentDigest")]
        component_digest: &'a str,
    },
    Phase {
        phase: &'a str,
    },
    Hostcall {
        name: &'a str,
        request: &'a str,
    },
    Error {
        certainty: &'a str,
        reason: &'a str,
    },
    Result {
        kind: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        certainty: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<&'a str>,
    },
}

pub(crate) struct IoChannel {
    reader: BufReader<io::Stdin>,
    writer: BufWriter<io::Stdout>,
}

impl IoChannel {
    pub(crate) fn new() -> Self {
        Self {
            reader: BufReader::new(io::stdin()),
            writer: BufWriter::new(io::stdout()),
        }
    }

    pub(crate) fn send(&mut self, event: &EngineEvent<'_>) -> io::Result<()> {
        let line = serde_json::to_string(event)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        self.writer.write_all(line.as_bytes())?;
        self.writer.write_all(b"\n")?;
        self.writer.flush()
    }

    pub(crate) fn read_line_bounded(&mut self, max_bytes: usize) -> io::Result<Option<String>> {
        let mut buf = Vec::new();
        loop {
            let available = self.reader.fill_buf()?;
            if available.is_empty() {
                if buf.is_empty() {
                    return Ok(None);
                }
                break;
            }
            if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                if buf.len().saturating_add(pos) > max_bytes {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "control line exceeded maximum size",
                    ));
                }
                buf.extend_from_slice(&available[..pos]);
                self.reader.consume(pos + 1);
                break;
            }
            let chunk_len = available.len();
            if buf.len().saturating_add(chunk_len) > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "control line exceeded maximum size",
                ));
            }
            buf.extend_from_slice(available);
            self.reader.consume(chunk_len);
        }
        String::from_utf8(buf)
            .map(Some)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))
    }

    pub(crate) fn read_exact_bytes(&mut self, len: usize) -> io::Result<Vec<u8>> {
        let mut bytes = vec![0u8; len];
        self.reader.read_exact(&mut bytes)?;
        Ok(bytes)
    }
}

pub(crate) fn send_error(io: &Arc<Mutex<IoChannel>>, certainty: &str, reason: &str) {
    if let Ok(mut guard) = io.lock() {
        let _ = guard.send(&EngineEvent::Error { certainty, reason });
    }
}

pub(crate) fn send_fault(io: &Arc<Mutex<IoChannel>>, certainty: &str, reason: &str) {
    if let Ok(mut guard) = io.lock() {
        let _ = guard.send(&EngineEvent::Result {
            kind: "fault",
            text: None,
            certainty: Some(certainty),
            reason: Some(reason),
        });
    }
}
