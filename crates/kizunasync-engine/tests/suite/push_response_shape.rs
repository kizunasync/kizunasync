//! A malformed batch reply fails loud and changes nothing.
//!
//! The reconcile paths rewrite the rows of every member of a batch, so a reply
//! the client misreads does not merely return the wrong answer: it clears local
//! writes the server may still hold. Every guard therefore runs BEFORE the
//! first store write, and the property holds each damaged reply to its typed
//! code and to an outbox, rows, journal, watermark and event stream left as
//! they were.

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::support::property::{check_cases, drive};
use crate::support::pull::page;
use crate::support::push::engine_with;
use async_trait::async_trait;
use kizunasync_engine::error_catalog::{
    MALFORMED_PUSH_RESPONSE, UNKNOWN_BATCH_OFFENDER, UNKNOWN_VERDICT_REASON, VERDICT_BIJECTION,
};
use kizunasync_engine::{EngineError, ProtocolRemote, SyncEngine};
use kizunasync_protocol::{
    BatchOutcome, Op, PullRequest, PullResponse, PushRequest, PushResponse, RowChange, Signal,
    Verdict,
};
use kizunasync_store::LocalMutation;
use proptest::prelude::*;
use proptest::test_runner::TestCaseResult;
use serde_json::{Map, json};
use std::sync::{Arc, Mutex};

const REASONS: [&str; 6] = [
    "CONSTRAINT",
    "PRECONDITION",
    "DELETE_WINS",
    "SUPERSEDED",
    "RLS_DENIED",
    "COLUMN_DENIED",
];

/// The one way a well-formed reply is spoiled.
#[derive(Clone, Copy, Debug)]
enum Damage {
    Drop,
    Duplicate,
    Swap,
    Rename,
    UnknownKind,
    RejectedWithoutReason,
    RejectedWithUnknownReason,
    OutcomeApplied,
    OutcomeEmpty,
    AbortWithUnknownReason,
    AbortWithoutReason,
    OffenderOutsideTheBatch,
    NoOffender,
    NeitherArm,
    AbortWithVerdicts,
    SignalWithVerdicts,
    SignalWithAbort,
    SignalWithAbortAndVerdicts,
    AbortOfAnUnbatchedRequest,
}

const DAMAGES: [Damage; 19] = [
    Damage::Drop,
    Damage::Duplicate,
    Damage::Swap,
    Damage::Rename,
    Damage::UnknownKind,
    Damage::RejectedWithoutReason,
    Damage::RejectedWithUnknownReason,
    Damage::OutcomeApplied,
    Damage::OutcomeEmpty,
    Damage::AbortWithUnknownReason,
    Damage::AbortWithoutReason,
    Damage::OffenderOutsideTheBatch,
    Damage::NoOffender,
    Damage::NeitherArm,
    Damage::AbortWithVerdicts,
    Damage::SignalWithVerdicts,
    Damage::SignalWithAbort,
    Damage::SignalWithAbortAndVerdicts,
    Damage::AbortOfAnUnbatchedRequest,
];

impl Damage {
    const fn code(self) -> &'static str {
        match self {
            Self::Drop | Self::Duplicate | Self::Swap | Self::Rename => VERDICT_BIJECTION,
            Self::UnknownKind
            | Self::RejectedWithoutReason
            | Self::RejectedWithUnknownReason
            | Self::AbortWithUnknownReason
            | Self::AbortWithoutReason => UNKNOWN_VERDICT_REASON,
            Self::OutcomeApplied
            | Self::OutcomeEmpty
            | Self::NeitherArm
            | Self::AbortWithVerdicts
            | Self::SignalWithVerdicts
            | Self::SignalWithAbort
            | Self::SignalWithAbortAndVerdicts
            | Self::AbortOfAnUnbatchedRequest => MALFORMED_PUSH_RESPONSE,
            Self::OffenderOutsideTheBatch | Self::NoOffender => UNKNOWN_BATCH_OFFENDER,
        }
    }

    /// Whether the damaged reply is an abort (`Some(true)`), a verdict list (`Some(false)`), or either.
    const fn of_an_abort(self) -> Option<bool> {
        match self {
            Self::OutcomeApplied
            | Self::OutcomeEmpty
            | Self::AbortWithUnknownReason
            | Self::AbortWithoutReason
            | Self::OffenderOutsideTheBatch
            | Self::NoOffender
            | Self::AbortWithVerdicts
            | Self::SignalWithAbort
            | Self::SignalWithAbortAndVerdicts
            | Self::AbortOfAnUnbatchedRequest => Some(true),
            Self::NeitherArm => None,
            _ => Some(false),
        }
    }
}

/// The reply before any damage, and the damage.
#[derive(Clone, Debug)]
struct Reply {
    abort: bool,
    /// Per mutation, the index of its reject reason, or `None` for applied.
    fates: Vec<Option<usize>>,
    /// The member the damage and an abort land on.
    pick: usize,
    damage: Option<Damage>,
}

impl Reply {
    fn answer(&self, req: &PushRequest) -> PushResponse {
        let sent = &req.batch.mutations;
        let at = self.pick % sent.len();
        let mut reply = PushResponse {
            verdicts: None,
            signal: None,
            batch: None,
            unreadable: vec![],
        };
        if self.abort {
            reply.batch = Some(BatchOutcome {
                outcome: "aborted".into(),
                offender_mutation_id: Some(sent[at].mutation_id.clone()),
                reason: Some("PRECONDITION".into()),
                server_row: Some(sent[at].columns.clone()),
            });
        }
        if !self.abort
            || matches!(
                self.damage,
                Some(Damage::AbortWithVerdicts | Damage::SignalWithAbortAndVerdicts)
            )
        {
            let verdicts = sent.iter().zip(self.fates.iter().cycle());
            let verdicts = verdicts.map(|(mutation, fate)| Verdict {
                mutation_id: mutation.mutation_id.clone(),
                verdict: if fate.is_some() {
                    "rejected"
                } else {
                    "applied"
                }
                .into(),
                reason: fate.map(|reason| REASONS[reason].into()),
                server_row: Some(mutation.columns.clone()),
            });
            reply.verdicts = Some(verdicts.collect());
        }
        if let Some(damage) = self.damage {
            spoil(&mut reply, damage, at);
        }
        reply
    }
}

fn spoil(reply: &mut PushResponse, damage: Damage, at: usize) {
    if matches!(damage, Damage::NeitherArm) {
        reply.verdicts = None;
        reply.batch = None;
    }
    if matches!(
        damage,
        Damage::SignalWithVerdicts | Damage::SignalWithAbort | Damage::SignalWithAbortAndVerdicts
    ) {
        reply.signal = Some(Signal {
            signal_type: "RESET_REQUIRED".into(),
        });
    }
    if let Some(verdicts) = &mut reply.verdicts {
        match damage {
            Damage::Drop => drop(verdicts.remove(at)),
            Damage::Duplicate => verdicts.push(verdicts[at].clone()),
            Damage::Swap => {
                let next = (at + 1) % verdicts.len();
                verdicts.swap(at, next);
            }
            Damage::Rename => verdicts[at].mutation_id = "nobody".into(),
            Damage::UnknownKind => verdicts[at].verdict = "deferred".into(),
            Damage::RejectedWithoutReason => {
                verdicts[at].verdict = "rejected".into();
                verdicts[at].reason = None;
            }
            Damage::RejectedWithUnknownReason => {
                verdicts[at].verdict = "rejected".into();
                verdicts[at].reason = Some("TIRED".into());
            }
            _ => {}
        }
    }
    if let Some(abort) = &mut reply.batch {
        match damage {
            Damage::OutcomeApplied => abort.outcome = "applied".into(),
            Damage::OutcomeEmpty => abort.outcome = String::new(),
            Damage::AbortWithUnknownReason => abort.reason = Some("TIRED".into()),
            Damage::AbortWithoutReason => abort.reason = None,
            Damage::OffenderOutsideTheBatch => abort.offender_mutation_id = Some("nobody".into()),
            Damage::NoOffender => abort.offender_mutation_id = None,
            _ => {}
        }
    }
}

/// Holds four rows, and answers a push with the reply the case is about.
struct SpoilingRemote(Mutex<Reply>);

#[async_trait]
impl ProtocolRemote for SpoilingRemote {
    async fn pull(&self, _req: PullRequest) -> Result<PullResponse, EngineError> {
        let mut answer = page("1", false, &[]);
        answer.rows = (0..4)
            .map(|key| RowChange {
                table: "todos".into(),
                pk: format!("p{key}"),
                seq: "1".into(),
                columns: Map::from_iter([("title".into(), json!("seeded"))]),
                deleted: false,
            })
            .collect();
        Ok(answer)
    }

    async fn push(&self, req: PushRequest) -> Result<PushResponse, EngineError> {
        Ok(self.0.lock().expect("reply").answer(&req))
    }
}

/// What a reply could have changed.
fn state(engine: &SyncEngine) -> Result<String, EngineError> {
    Ok(format!(
        "{:?}",
        (
            engine.read_local_rows("todos")?,
            engine.list_outbox(100)?,
            engine.list_rejections(true)?,
            engine.last_mutation_id()?,
            engine.is_soft_blocked()?,
            engine.soft_block_reason()?,
            engine.recent_event_names(),
        )
    ))
}

/// The keys an outbox of updates writes over how many of the rows, whether it is one batch, and the reply.
type Case = (Vec<usize>, usize, bool, Reply);

async fn reconciles_only_an_answer((mut keys, rows, atomic, mut reply): Case) -> TestCaseResult {
    let of_an_abort = reply.damage.and_then(Damage::of_an_abort);
    reply.abort = of_an_abort.unwrap_or(reply.abort && atomic);
    let atomic = match reply.damage {
        Some(Damage::AbortOfAnUnbatchedRequest) => false,
        _ => atomic || reply.abort,
    };
    if matches!(reply.damage, Some(Damage::Swap)) && keys.len() < 2 {
        keys.push(0);
    }
    let damage = reply.damage;
    let remote = Arc::new(SpoilingRemote(Mutex::new(reply)));
    let engine = engine_with(remote);
    engine.pull_once().await?;
    for (n, key) in keys.iter().enumerate() {
        engine.apply(LocalMutation {
            table: "todos".into(),
            pk: format!("p{}", key % rows),
            op: Op::Update,
            columns: Map::from_iter([("title".into(), json!(format!("t{n}")))]),
            transforms: None,
            precondition: None,
            batch_id: atomic.then(|| "b".into()),
            hlc: None,
            mutation_id: Some(format!("m{n}")),
        })?;
    }
    let before = state(&engine)?;

    let pushed = engine.push_once().await;

    match damage {
        None => {
            pushed?;
            prop_assert_eq!(engine.get_outbox_depth()?, 0);
        }
        Some(damage) => {
            let code = match pushed {
                Err(error @ EngineError::Protocol { .. }) => Some(error.code()),
                other => return Err(TestCaseError::fail(format!("{damage:?}: {other:?}"))),
            };
            prop_assert_eq!(code.as_deref(), Some(damage.code()), "{:?}", damage);
            prop_assert_eq!(state(&engine)?, before, "{:?}", damage);
        }
    }
    Ok(())
}

#[test]
fn a_push_reply_is_reconciled_only_when_it_answers_the_request() {
    let case = |writes: usize, atomic, damage| {
        let reply = Reply {
            abort: false,
            fates: vec![None, Some(0)],
            pick: 1,
            damage,
        };
        ((0..writes).collect::<Vec<_>>(), 4, atomic, reply)
    };
    let mut pinned: Vec<Case> = DAMAGES
        .into_iter()
        .flat_map(|damage| [case(2, false, Some(damage)), case(2, true, Some(damage))])
        .collect();
    pinned.extend([
        case(1, false, Some(Damage::Drop)),
        case(3, false, Some(Damage::Drop)),
        case(2, false, Some(Damage::Duplicate)),
        case(2, false, None),
        case(2, true, None),
    ]);
    let reply = (
        any::<bool>(),
        prop::collection::vec(prop::option::of(0..REASONS.len()), 1..=6),
        0usize..6,
        prop::option::weighted(0.75, prop::sample::select(DAMAGES.to_vec())),
    )
        .prop_map(|(abort, fates, pick, damage)| Reply {
            abort,
            fates,
            pick,
            damage,
        });
    let strategy = (
        prop::collection::vec(0usize..4, 1..=6),
        1usize..=4,
        any::<bool>(),
        reply,
    );

    check_cases(128, pinned, &strategy, |case| {
        drive(reconciles_only_an_answer(case))
    });
}
