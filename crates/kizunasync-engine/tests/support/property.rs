//! Async properties run one generated case at a time on the test thread.

use proptest::test_runner::TestCaseResult;

pub(super) fn drive(future: impl Future<Output = TestCaseResult>) -> TestCaseResult {
    tokio::runtime::Builder::new_current_thread()
        .build()?
        .block_on(future)
}
