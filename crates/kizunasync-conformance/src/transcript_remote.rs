//! The remote the corpus harness drives, and the only place a transcript fault
//! becomes a failed RPC.
//!
//! `ScriptedRemote` already replays queued responses and records the last
//! request, which is everything the `rpc` steps need. What it has no notion of
//! is a dropped push acknowledgement: its `push` always answers. So this wraps
//! it and adds one thing (a pending push failure) rather than forking the
//! queues, the auto-applied verdicts and the `last_*` recording that the rest of
//! the harness reads through `inner()`.
//!
//! Mirrors `TranscriptRemote` in `packages/core/src/conformance/transcript-remote.ts`,
//! which fails the in-flight call for both fault kinds on both targets.

use async_trait::async_trait;
use kizunasync_engine::{EngineError, ProtocolRemote, ScriptedRemote};
use kizunasync_protocol::{PullRequest, PullResponse, PushRequest, PushResponse};
use std::sync::{Arc, Mutex};

/// `ScriptedRemote` plus a pending-push-failure queue.
pub struct TranscriptRemote {
    inner: Arc<ScriptedRemote>,
    push_errors: Mutex<Vec<EngineError>>,
}

impl TranscriptRemote {
    /// A remote with an empty response queue and no pending push failure.
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: Arc::new(ScriptedRemote::new()),
            push_errors: Mutex::new(Vec::new()),
        }
    }

    /// The scripted remote underneath: response queues and `last_pull` /
    /// `last_push`, which the `rpc` steps prime and assert against.
    #[must_use]
    pub fn inner(&self) -> &ScriptedRemote {
        &self.inner
    }

    /// Fail the next `push` with a retryable remote error (FIFO).
    ///
    /// The drop-ack fault: the server APPLIED the request (its bytes are
    /// asserted by the caller after the call returns) and the acknowledgement
    /// was lost, so the engine must leave the mutation queued and replay it on
    /// the transcript's next push step (push/003).
    pub fn fail_next_push(&self, message: impl Into<String>) {
        self.push_errors
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(EngineError::remote(message.into()));
    }

    /// Fail the next `pull` with a retryable remote error (FIFO).
    pub fn fail_next_pull(&self, message: impl Into<String>) {
        self.inner.fail_next_pull(message);
    }
}

impl Default for TranscriptRemote {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
impl ProtocolRemote for TranscriptRemote {
    async fn pull(&self, request: PullRequest) -> Result<PullResponse, EngineError> {
        self.inner.pull(request).await
    }

    async fn push(&self, request: PushRequest) -> Result<PushResponse, EngineError> {
        let pending = {
            let mut errors = self
                .push_errors
                .lock()
                .map_err(|_| EngineError::remote("lock"))?;
            if errors.is_empty() {
                None
            } else {
                Some(errors.remove(0))
            }
        };
        let Some(error) = pending else {
            return self.inner.push(request).await;
        };

        // A dropped acknowledgement still leaves the request recorded, so the
        // caller can assert the golden bytes the server saw. The response queue
        // is deliberately NOT consumed: the server applied this request and the
        // transcript's next push step replays it to collect the recorded verdicts.
        *self
            .inner
            .last_push
            .lock()
            .map_err(|_| EngineError::remote("lock"))? = Some(request);
        Err(error)
    }
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::VecDeque;

    fn push_of(mutation_id: &str) -> PushRequest {
        serde_json::from_value(json!({"schema_version": 1, "last_mutation_id": null,
        "batch": {"atomic": false, "mutations": [
            {"mutation_id": mutation_id, "table": "todos", "pk": "p1", "op": "insert"}
        ]}}))
        .unwrap()
    }

    /// Every sequence of up to six "queue a failure" and "push" operations.
    #[tokio::test]
    async fn push_failures_are_returned_first_in_first_out() {
        let mut sequences = 0;
        for length in 1..=6_u32 {
            for queues in 0..1_u32 << length {
                let remote = TranscriptRemote::new();
                let mut queued = VecDeque::new();
                for place in 0..length {
                    let message = format!("operation {place}");
                    if queues & (1 << place) != 0 {
                        remote.fail_next_push(message.clone());
                        queued.push_back(message);
                        continue;
                    }

                    let sent = push_of(&message);
                    let answer = remote.push(sent.clone()).await;
                    assert_eq!(*remote.inner().last_push.lock().unwrap(), Some(sent));
                    let cell = format!("{queues:b} of {length}, at {place}");
                    match (queued.pop_front(), answer) {
                        (Some(oldest), Err(EngineError::Remote { message, .. })) => {
                            assert_eq!(message, oldest, "{cell}");
                        }
                        (None, Ok(reply)) => {
                            let verdicts = reply.verdicts.expect("scripted verdicts");
                            assert_eq!(verdicts[0].mutation_id, message, "{cell}");
                        }
                        (oldest, answer) => panic!("{cell}: {oldest:?} queued, got {answer:?}"),
                    }
                }
                sequences += 1;
            }
        }
        assert_eq!(sequences, 126);
    }
}
