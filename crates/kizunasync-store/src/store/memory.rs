//! What a store keeps in memory beside its file: the decoded rows of the
//! tables it read lately, and how many writes wait in the outbox.
//!
//! Both are copies, and the file is the truth. A write reaches them once its
//! statement has succeeded, a rolled-back transaction drops whatever it
//! touched, and a commit another store of this process made to the same file
//! drops everything.

use crate::error::StoreError;
use kizunasync_query::TableImage;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

/// The row JSON all images of one store may stand for, in bytes.
const BUDGET: usize = if cfg!(any(
    target_arch = "wasm32",
    target_os = "ios",
    target_os = "android"
)) {
    8 << 20
} else {
    32 << 20
};

enum Slot {
    Held {
        image: TableImage,
        used: u64,
    },
    /// The table alone passes the budget, so its reads go to the file.
    TooLarge,
}

/// What an open transaction changed.
struct Touched {
    tables: BTreeSet<String>,
    queue: bool,
}

impl Touched {
    fn empty() -> Self {
        Self {
            tables: BTreeSet::new(),
            queue: false,
        }
    }

    fn is_empty(&self) -> bool {
        self.tables.is_empty() && !self.queue
    }
}

pub(crate) struct Memory {
    tables: RefCell<HashMap<String, Slot>>,
    budget: usize,
    uses: Cell<u64>,
    /// `None` when no transaction is open.
    transaction: RefCell<Option<Touched>>,
    /// The commits every store of this process made to the same file.
    commits: Arc<AtomicU64>,
    seen: Cell<u64>,
    /// The writes waiting in the outbox, once counted.
    queued: Cell<Option<usize>>,
}

impl Memory {
    pub(super) fn new(commits: Arc<AtomicU64>) -> Self {
        Self::with_budget(commits, BUDGET)
    }

    pub(super) fn with_budget(commits: Arc<AtomicU64>, budget: usize) -> Self {
        Self {
            tables: RefCell::default(),
            budget,
            uses: Cell::new(0),
            transaction: RefCell::new(None),
            queued: Cell::new(None),
            seen: Cell::new(commits.load(Ordering::Acquire)),
            commits,
        }
    }

    /// The writes waiting in the outbox, which `count` reads when unknown.
    pub(super) fn queued(
        &self,
        count: impl FnOnce() -> Result<usize, StoreError>,
    ) -> Result<usize, StoreError> {
        self.follow_other_stores();
        if let Some(queued) = self.queued.get() {
            return Ok(queued);
        }
        let queued = count()?;
        self.queued.set(Some(queued));
        Ok(queued)
    }

    /// One more write waits in the outbox.
    pub(super) fn enqueued(&self) {
        self.follow_other_stores();
        self.queued.set(self.queued.get().map(|queued| queued + 1));
        self.touch(|touched| touched.queue = true);
    }

    /// `removed` writes left the outbox.
    pub(super) fn dequeued(&self, removed: usize) {
        self.follow_other_stores();
        self.queued.set(
            self.queued
                .get()
                .and_then(|queued| queued.checked_sub(removed)),
        );
        self.touch(|touched| touched.queue = true);
    }

    /// Whether a read of `table` finds it decoded already.
    pub(super) fn holds(&self, table: &str) -> bool {
        self.follow_other_stores();
        matches!(self.tables.borrow().get(table), Some(Slot::Held { .. }))
    }

    /// The answer `read` gives over the image of `table`, which `load` fills
    /// when it is not held. `None` when the table is too large to hold.
    ///
    /// `read` must not write to the store: this call holds the image while
    /// `read` runs.
    pub(super) fn with<R>(
        &self,
        table: &str,
        load: impl FnOnce(usize) -> Result<Option<TableImage>, StoreError>,
        read: impl FnOnce(&TableImage) -> R,
    ) -> Result<Option<R>, StoreError> {
        if !self.holds(table) {
            if matches!(self.tables.borrow().get(table), Some(Slot::TooLarge)) {
                return Ok(None);
            }
            let slot = match load(self.budget)? {
                Some(image) => Slot::Held { image, used: 0 },
                None => Slot::TooLarge,
            };
            self.tables.borrow_mut().insert(table.to_owned(), slot);
        }

        let now = self.uses.get() + 1;
        self.uses.set(now);
        if let Some(Slot::Held { used, .. }) = self.tables.borrow_mut().get_mut(table) {
            *used = now;
        }
        self.fit_budget();
        Ok(match self.tables.borrow().get(table) {
            Some(Slot::Held { image, .. }) => Some(read(image)),
            Some(Slot::TooLarge) | None => None,
        })
    }

    /// A complete file scan can prove that a previously oversized table fits
    /// again, without a second scan or a speculative decode after every write.
    pub(super) fn scanned(&self, table: &str, bytes: usize) {
        // A nested file read can borrow an outer image. The next full scan can retry.
        if bytes <= self.budget
            && let Ok(mut tables) = self.tables.try_borrow_mut()
            && matches!(tables.get(table), Some(Slot::TooLarge))
        {
            tables.remove(table);
        }
    }

    /// The row under `pk` now reads `json`.
    pub(super) fn put(&self, table: &str, pk: &str, json: &str) -> Result<(), StoreError> {
        if let Some(Slot::Held { image, .. }) = self.tables.borrow_mut().get_mut(table) {
            image.put(pk, json)?;
        }
        self.fit_budget();
        self.touch(|touched| {
            touched.tables.insert(table.to_owned());
        });
        Ok(())
    }

    /// The row under `pk` is gone.
    pub(super) fn remove(&self, table: &str, pk: &str) {
        if let Some(Slot::Held { image, .. }) = self.tables.borrow_mut().get_mut(table) {
            image.remove(pk);
        }
        self.touch(|touched| {
            touched.tables.insert(table.to_owned());
        });
    }

    /// Every row of every table is gone, and so is the queue count.
    pub(super) fn clear(&self) {
        self.tables.borrow_mut().clear();
        self.queued.set(None);
        self.touch(|touched| touched.queue = true);
    }

    pub(crate) fn begin(&self) {
        self.follow_other_stores();
        *self.transaction.borrow_mut() = Some(Touched::empty());
    }

    /// Close the open transaction.
    pub(crate) fn end(&self, committed: bool) {
        let Some(touched) = self.transaction.borrow_mut().take() else {
            return;
        };
        if touched.is_empty() {
            return;
        }
        if committed {
            self.count_commit();
            return;
        }
        if touched.queue {
            self.queued.set(None);
        }
        self.tables
            .borrow_mut()
            .retain(|table, _| !touched.tables.contains(table));
    }

    fn touch(&self, mark: impl FnOnce(&mut Touched)) {
        let open = {
            let mut transaction = self.transaction.borrow_mut();
            if let Some(touched) = transaction.as_mut() {
                mark(touched);
                true
            } else {
                false
            }
        };
        if !open {
            self.count_commit();
        }
    }

    fn count_commit(&self) {
        let before = self.commits.fetch_add(1, Ordering::AcqRel);
        if before == self.seen.get() {
            self.seen.set(before + 1);
        }
    }

    fn follow_other_stores(&self) {
        let commits = self.commits.load(Ordering::Acquire);
        if commits != self.seen.get() {
            self.tables.borrow_mut().clear();
            self.queued.set(None);
            // A transaction can still read the earlier snapshot. Refresh again after it closes.
            if self.transaction.borrow().is_none() {
                self.seen.set(commits);
            }
        }
    }

    /// Drop the images read longest ago until the rest fit the budget.
    fn fit_budget(&self) {
        let mut tables = self.tables.borrow_mut();
        let held = |tables: &HashMap<String, Slot>| -> usize {
            tables
                .values()
                .map(|slot| match slot {
                    Slot::Held { image, .. } => image.bytes(),
                    Slot::TooLarge => 0,
                })
                .sum()
        };
        while held(&tables) > self.budget {
            let oldest = tables
                .iter()
                .filter_map(|(table, slot)| match slot {
                    Slot::Held { used, image } => Some((*used, table.clone(), image.bytes())),
                    Slot::TooLarge => None,
                })
                .min();
            let Some((_, table, bytes)) = oldest else {
                return;
            };
            if bytes > self.budget {
                tables.insert(table, Slot::TooLarge);
            } else {
                tables.remove(&table);
            }
        }
    }
}

/// The commit counter every store of this process opened on one file shares.
/// `:memory:` names no file, so each such open gets a counter of its own.
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn shared_commits(path: &std::path::Path) -> Arc<AtomicU64> {
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::{Mutex, PoisonError, Weak};

    static COUNTERS: Mutex<BTreeMap<PathBuf, Weak<AtomicU64>>> = Mutex::new(BTreeMap::new());

    if path.as_os_str() == ":memory:" {
        return Arc::new(AtomicU64::new(0));
    }

    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut counters = COUNTERS.lock().unwrap_or_else(PoisonError::into_inner);
    counters.retain(|_, counter| counter.strong_count() > 0);
    if let Some(counter) = counters.get(&path).and_then(Weak::upgrade) {
        return counter;
    }
    let counter = Arc::new(AtomicU64::new(0));
    counters.insert(path, Arc::downgrade(&counter));
    counter
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests;
