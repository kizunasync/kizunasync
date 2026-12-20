//! Async properties run one generated case at a time on the test thread.

use proptest::prelude::*;
use proptest::test_runner::{TestCaseResult, TestRunner};

pub fn drive(future: impl Future<Output = TestCaseResult>) -> TestCaseResult {
    tokio::runtime::Builder::new_current_thread()
        .build()?
        .block_on(future)
}

/// Check every `pinned` case, then `cases` drawn from `strategy`.
pub fn check_cases<S>(
    cases: u32,
    pinned: Vec<S::Value>,
    strategy: &S,
    check: impl Fn(S::Value) -> TestCaseResult,
) where
    S: Strategy,
    S::Value: Clone + std::fmt::Debug,
{
    for case in pinned {
        if let Err(error) = check(case.clone()) {
            panic!("pinned case {case:?}: {error}");
        }
    }
    let mut runner = TestRunner::new(ProptestConfig::with_cases(cases));
    if let Err(error) = runner.run(strategy, check) {
        panic!("{error}");
    }
}
