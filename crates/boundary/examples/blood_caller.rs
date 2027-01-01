//! Test transport for the independently compiled native Blood release service.
//! The typed Rust projection must match the Blood manifest before any dispatch.
use boundary::{
    ChangeFootprint, ChangesState, InputArity, Interaction, NoError, PortableSchema, ReadFootprint,
    ReadOnly, WireCodec, WireError,
    handoff::{
        HandoffInvocation, HandoffLimits, HandoffOutcome, HandoffTransport, HandoffTransportError,
        RemoteCallError, RemoteCaller, TransportFault, parse_bounded_json,
    },
    interaction_id,
    lifecycle::{BindingManifest, ProjectionModes, compile_interaction, project, select},
};
use futures::executor::block_on;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    error::Error,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Promote {
    version: String,
}

#[derive(Serialize, Deserialize)]
struct Live;

// These fixtures also build with the core crate's default features disabled.
trait Shape {
    fn schema() -> Value;
}
impl Shape for Live {
    fn schema() -> Value {
        json!({"type": "null"})
    }
}
impl Shape for String {
    fn schema() -> Value {
        json!({"type": "string"})
    }
}
impl Shape for Promote {
    fn schema() -> Value {
        json!({"type":"object", "properties":{"version":{"type":"string"}},
            "required":["version"], "additionalProperties":false})
    }
}

struct Codec;
impl<T: Shape + Serialize + serde::de::DeserializeOwned> WireCodec<T> for Codec {
    fn schema() -> Result<PortableSchema, WireError> {
        PortableSchema::from_value(T::schema()).map_err(|e| WireError::Schema(e.to_string()))
    }
    fn encode(value: &T) -> Result<Value, WireError> {
        serde_json::to_value(value).map_err(|e| WireError::Encode(e.to_string()))
    }
    fn decode(value: Value) -> Result<T, WireError> {
        serde_json::from_value(value).map_err(|e| WireError::Decode(e.to_string()))
    }
}

impl Interaction for Live {
    const ID: boundary::StaticInteractionId = interaction_id!("app.live");
    const INPUT_ARITY: InputArity = InputArity::Zero;
    type Output = String;
    type Error = NoError;
    type Effect = ReadOnly;
    type InputCodec = Codec;
    type OutputCodec = Codec;
    type ErrorCodec = NoError;
    fn footprint() -> ReadFootprint {
        ReadFootprint::new(&["production"])
    }
}

impl Interaction for Promote {
    const ID: boundary::StaticInteractionId = interaction_id!("app.promote");
    type Output = Self;
    type Error = NoError;
    type Effect = ChangesState;
    type InputCodec = Codec;
    type OutputCodec = Codec;
    type ErrorCodec = NoError;
    fn footprint() -> ChangeFootprint {
        ChangeFootprint::new(&["previews"], &["production"])
    }
}

struct Process<'a> {
    executable: &'a Path,
    role: &'static str,
}

impl Process<'_> {
    fn exchange(&self, input: &[u8]) -> Result<Vec<u8>, Box<dyn Error>> {
        let mut child = Command::new(self.executable)
            .env_clear()
            .env("ROLE", self.role)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let write = child.stdin.take().ok_or("missing stdin")?.write_all(input);
        let output = child.wait_with_output()?;
        write?;
        if !output.status.success() {
            return Err("Blood host exited unsuccessfully".into());
        }
        Ok(output.stdout)
    }
}

impl HandoffTransport for Process<'_> {
    fn invoke(
        &self,
        invocation: HandoffInvocation,
    ) -> impl Future<Output = Result<HandoffOutcome, HandoffTransportError>> + Send + '_ {
        let send = || {
            let wire = serde_json::to_vec(&invocation).map_err(|_| TransportFault)?;
            let reply = self.exchange(&wire).map_err(|_| TransportFault)?;
            HandoffOutcome::from_wire_bytes(&reply).map_err(|_| TransportFault.into())
        };
        std::future::ready(send())
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    let path = std::env::args_os()
        .nth(1)
        .ok_or("expected the native host executable")?;
    let executable = Path::new(&path);
    let guest = Process {
        executable,
        role: "guest",
    };
    let manifest: BindingManifest = serde_json::from_value(parse_bounded_json(
        &guest.exchange(b"inspect")?,
        HandoffLimits::DEFAULT,
    )?)?;
    let live = compile_interaction::<Live>()?;
    let promote = compile_interaction::<Promote>()?;
    let projection = project([
        select("live", &live, ProjectionModes::Direct)?,
        select("promote", &promote, ProjectionModes::DirectAndRequest)?,
    ])?;
    let read = projection.handles().get("live", &live)?;
    let change = projection.handles().get("promote", &promote)?;
    let owner = RemoteCaller::new(
        manifest.clone(),
        Process {
            executable,
            role: "owner",
        },
    );
    let agent = RemoteCaller::new(manifest, guest);
    let release = || Promote {
        version: "v2".to_owned(),
    };
    assert_eq!(block_on(agent.call(&read, Live))?, "v1");
    assert!(matches!(
        block_on(agent.call(&change, release())),
        Err(RemoteCallError::Denied { .. })
    ));
    assert_eq!(
        block_on(agent.request(&change, release()))?,
        json!({"version":"v2"})
    );
    assert_eq!(block_on(owner.call(&change, release()))?, release());
    println!("Rust typed caller verified Blood read, denial, proposal and promotion");
    Ok(())
}
