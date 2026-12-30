//! Assertions the integration tests share; `tests/postgres.rs` includes this file by path.

/// Assertions on printed text. A failure prints the whole text.
pub(crate) trait Says {
    /// The text holds `needle`.
    #[track_caller]
    fn says(&self, needle: &str);

    /// The text does not hold `needle`.
    #[track_caller]
    fn never_says(&self, needle: &str);
}

impl Says for str {
    fn says(&self, needle: &str) {
        assert!(self.contains(needle), "missing {needle:?} in:\n{self}");
    }

    fn never_says(&self, needle: &str) {
        assert!(!self.contains(needle), "unexpected {needle:?} in:\n{self}");
    }
}
