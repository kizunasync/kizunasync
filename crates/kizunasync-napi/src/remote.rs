//! [`ProtocolRemote`] backed by the JavaScript remote the embedder injected.
//!
//! The whole point of the bridge: the Rust engine speaks the protocol, the
//! `TypeScript` adapter (`createRpcRemote`, a test fake, …) owns the transport,
//! its auth and its retry classification. Each call marshals the request to JSON,
//! invokes the JS function through a threadsafe function, and awaits the promise
//! it returns, so the JS event loop stays free while the engine thread waits.

use async_trait::async_trait;
use kizunasync_engine::remote_reply::WireReply;
use kizunasync_engine::{EngineError, ProtocolRemote, remote_envelope};
use kizunasync_protocol::{PullRequest, PullResponse, PushRequest, PushResponse};
use napi::Status;
use napi::bindgen_prelude::{FnArgs, Promise};
use napi::threadsafe_function::ThreadsafeFunction;

/// The arguments of a remote callback: the request JSON and the store's owner
/// subject, `null` for a store with none. The owner is not part of the wire body.
pub type RemoteArgs = FnArgs<(String, Option<String>)>;

/// A JS remote callback: `(requestJson, owner) => Promise<envelopeJson>`.
///
/// The last two parameters: `false` passes the request as the first argument, with no error argument before it; `true` keeps the callback unreferenced from the event loop, so a live engine never keeps the process alive.
pub type RemoteCallback =
    ThreadsafeFunction<RemoteArgs, Promise<String>, RemoteArgs, Status, false, true>;

/// The JS event sink: `(eventJson) => void`, unreferenced like [`RemoteCallback`].
pub type EventCallback = ThreadsafeFunction<String, Promise<String>, String, Status, false, true>;

pub struct JsRemote {
    pull: RemoteCallback,
    push: RemoteCallback,
}

impl JsRemote {
    #[must_use]
    pub const fn new(pull: RemoteCallback, push: RemoteCallback) -> Self {
        Self { pull, push }
    }

    async fn call<Response: WireReply>(
        callback: &RemoteCallback,
        operation: &str,
        request: String,
        owner: Option<&str>,
    ) -> Result<Response, EngineError> {
        let args = FnArgs::from((request, owner.map(str::to_owned)));
        let promise = callback.call_async_catch(args).await.map_err(|error| {
            // A closing/aborted threadsafe function or a synchronously throwing
            // callback: environmental, so the queued write stays queued.
            EngineError::remote(format!("{operation}: js remote unavailable ({error})"))
        })?;

        let raw = promise
            .await
            .map_err(|error| EngineError::remote(format!("{operation}: {error}")))?;

        remote_envelope::parse(&raw, operation)
    }
}

#[async_trait]
impl ProtocolRemote for JsRemote {
    async fn pull(&self, req: PullRequest) -> Result<PullResponse, EngineError> {
        self.pull_for(None, req).await
    }

    async fn push(&self, req: PushRequest) -> Result<PushResponse, EngineError> {
        self.push_for(None, req).await
    }

    async fn pull_for(
        &self,
        owner: Option<&str>,
        req: PullRequest,
    ) -> Result<PullResponse, EngineError> {
        Self::call(&self.pull, "pull", serde_json::to_string(&req)?, owner).await
    }

    async fn push_for(
        &self,
        owner: Option<&str>,
        req: PushRequest,
    ) -> Result<PushResponse, EngineError> {
        Self::call(&self.push, "push", serde_json::to_string(&req)?, owner).await
    }
}
