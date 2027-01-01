//! Test-only, single-call stdio peer. The launcher supplies a live manifest,
//! forwards one native invocation and returns its untrusted outcome.
#[cfg(feature = "derive")]
#[allow(dead_code)] // Reuse the host's seven declarations, without constructing any handlers.
#[path = "cross_language_todo/domain.rs"]
mod domain;

#[cfg(not(feature = "derive"))]
fn main() -> Result<(), &'static str> {
    Err("todo_caller requires --features derive")
}

#[cfg(feature = "derive")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    peer::run()
}

#[cfg(feature = "derive")]
mod peer {
    use super::domain::{
        ClearCompleted, CreateTodo, ListTodos, RemoveTodo, RenameTodo, SetAllCompleted,
        SetCompleted, TodoList,
    };
    use boundary::{
        handoff::{
            HandoffInvocation, HandoffLimits, HandoffOutcome, HandoffTransport,
            HandoffTransportError, RemoteCaller, TransportFault, parse_bounded_json,
        },
        lifecycle::{BindingManifest, ProjectionModes, compile_interaction, project, select},
    };
    use futures::executor::block_on;
    use std::{
        error::Error,
        io::{self, BufRead, Read, Write},
    };

    fn frame() -> Result<Vec<u8>, Box<dyn Error>> {
        let mut bytes = Vec::new();
        let cap = u64::try_from(HandoffLimits::DEFAULT.max_payload_bytes())?;
        io::stdin()
            .lock()
            .take(cap + 1)
            .read_until(b'\n', &mut bytes)?;
        if bytes.pop() != Some(b'\n') {
            return Err("missing or oversized Todo frame".into());
        }
        Ok(bytes)
    }

    fn send(value: &impl serde::Serialize) -> Result<(), Box<dyn Error>> {
        let mut out = io::stdout().lock();
        serde_json::to_writer(&mut out, value)?;
        out.write_all(b"\n")?;
        out.flush()?;
        Ok(())
    }

    struct Stdio;
    impl HandoffTransport for Stdio {
        fn invoke(
            &self,
            invocation: HandoffInvocation,
        ) -> impl Future<Output = Result<HandoffOutcome, HandoffTransportError>> + Send + '_
        {
            let exchange = || {
                send(&invocation).map_err(|_| TransportFault)?;
                let bytes = frame().map_err(|_| TransportFault)?;
                HandoffOutcome::from_wire_bytes(&bytes).map_err(|_| TransportFault.into())
            };
            std::future::ready(exchange())
        }
    }

    pub(super) fn run() -> Result<(), Box<dyn Error>> {
        let manifest: BindingManifest =
            serde_json::from_value(parse_bounded_json(&frame()?, HandoffLimits::DEFAULT)?)?;
        // RemoteCaller checks the complete projection digest, including all
        // aliases, selected modes, arities and locally compiled contracts.
        let list = compile_interaction::<ListTodos>()?;
        let mode = ProjectionModes::Direct;
        let projection = project([
            select("list", &list, mode)?,
            select("create", &compile_interaction::<CreateTodo>()?, mode)?,
            select("rename", &compile_interaction::<RenameTodo>()?, mode)?,
            select(
                "setCompleted",
                &compile_interaction::<SetCompleted>()?,
                mode,
            )?,
            select("remove", &compile_interaction::<RemoveTodo>()?, mode)?,
            select(
                "setAllCompleted",
                &compile_interaction::<SetAllCompleted>()?,
                mode,
            )?,
            select(
                "clearCompleted",
                &compile_interaction::<ClearCompleted>()?,
                mode,
            )?,
        ])?;
        let handle = projection.handles().get("list", &list)?;
        let caller = RemoteCaller::new(manifest, Stdio);
        let input: ListTodos = serde_json::from_str(r#"{"filter":"all"}"#)?;
        let output: TodoList = block_on(caller.call(&handle, input))?;
        send(&output)
    }
}
