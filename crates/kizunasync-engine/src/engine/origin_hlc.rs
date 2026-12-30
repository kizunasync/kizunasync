//! The origin hybrid logical clock (HLC, Kulkarni et al. 2014) a device stamps
//! its `hlc`-table writes with, and the form the store keeps it in.
//!
//! The wire stamp is `<rfc3339 ms>|<counter>|<node>`; the store keeps
//! `<millis>|<counter>|<node>` under [`kizunasync_store::ORIGIN_HLC_KEY`], so
//! reading the last stamp back needs no RFC 3339 parser.

use crate::time::format_rfc3339_millis;

/// How far ahead of the wall clock a kept physical time may sit and still be
/// honored. Beyond it the kept time is read as a clock fault and discarded, the
/// paper's answer to a violated drift bound, rather than stamping every later
/// write under a time the device may never reach.
const MAX_DRIFT_MS: i64 = 3_600_000;

/// The last origin stamp a device minted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OriginClock {
    physical_ms: i64,
    counter: u64,
    node: String,
}

impl OriginClock {
    /// The kept stamp, or `None` when the store holds none. A value this engine
    /// cannot read is treated as none, so the device takes a fresh node rather
    /// than refusing every write to an `hlc` table.
    pub(crate) fn from_meta(value: &str) -> Option<Self> {
        let mut parts = value.splitn(3, '|');
        let physical_ms = parts.next()?.parse().ok()?;
        let counter = parts.next()?.parse().ok()?;
        let node = parts.next().filter(|node| !node.is_empty())?;
        Some(Self {
            physical_ms,
            counter,
            node: node.to_string(),
        })
    }

    /// The stamp that follows `last` at wall time `now_ms`: the physical part is
    /// the later of the two, the counter moves on while the physical part holds
    /// and starts over when the wall clock passes it. `mint_node` runs only for
    /// a device's first stamp.
    pub(crate) fn next(
        last: Option<Self>,
        now_ms: i64,
        mint_node: impl FnOnce() -> String,
    ) -> Self {
        let Some(last) = last else {
            return Self {
                physical_ms: now_ms,
                counter: 0,
                node: mint_node(),
            };
        };
        if last.physical_ms.saturating_sub(now_ms) > MAX_DRIFT_MS {
            return Self {
                physical_ms: now_ms,
                counter: 0,
                node: last.node,
            };
        }

        let physical_ms = last.physical_ms.max(now_ms);
        let counter = if physical_ms == last.physical_ms {
            last.counter.saturating_add(1)
        } else {
            0
        };
        Self {
            physical_ms,
            counter,
            node: last.node,
        }
    }

    /// The value the store keeps.
    pub(crate) fn to_meta(&self) -> String {
        format!("{}|{}|{}", self.physical_ms, self.counter, self.node)
    }

    /// The stamp the mutation carries on the wire.
    pub(crate) fn to_wire(&self) -> String {
        format!(
            "{}|{}|{}",
            format_rfc3339_millis(self.physical_ms),
            self.counter,
            self.node
        )
    }
}

// Test assertions: an unwrap, expect, or panic here reports a broken test,
// not a runtime fault.
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::{MAX_DRIFT_MS, OriginClock};

    const NOW_MS: i64 = 1_704_067_200_000;

    fn clock(physical_ms: i64, counter: u64) -> OriginClock {
        OriginClock {
            physical_ms,
            counter,
            node: "node".into(),
        }
    }

    fn no_mint() -> String {
        panic!("a device with a kept stamp minted a second node")
    }

    #[test]
    fn the_kept_value_round_trips() {
        let kept = clock(NOW_MS, 7);
        assert_eq!(kept.to_meta(), "1704067200000|7|node");
        assert_eq!(OriginClock::from_meta(&kept.to_meta()), Some(kept));
    }

    #[test]
    fn an_absent_or_unreadable_value_reads_as_no_stamp() {
        for value in [
            "",
            "1704067200000",
            "1704067200000|7",
            "1704067200000|7|",
            "2024-01-01T00:00:00.000Z|7|node",
            "1704067200000|-1|node",
        ] {
            assert_eq!(OriginClock::from_meta(value), None, "{value:?}");
        }
    }

    #[test]
    fn the_first_stamp_mints_the_node_at_the_wall_clock() {
        assert_eq!(
            OriginClock::next(None, NOW_MS, || "node".into()),
            clock(NOW_MS, 0)
        );
    }

    #[test]
    fn the_counter_moves_on_while_the_physical_part_holds() {
        let last = Some(clock(NOW_MS, 3));
        assert_eq!(
            OriginClock::next(last.clone(), NOW_MS, no_mint),
            clock(NOW_MS, 4)
        );
        assert_eq!(
            OriginClock::next(last, NOW_MS - 1, no_mint),
            clock(NOW_MS, 4)
        );
    }

    #[test]
    fn the_counter_starts_over_when_the_wall_clock_passes_the_last_stamp() {
        assert_eq!(
            OriginClock::next(Some(clock(NOW_MS, 3)), NOW_MS + 1, no_mint),
            clock(NOW_MS + 1, 0)
        );
    }

    #[test]
    fn a_kept_time_beyond_the_drift_bound_is_discarded_and_the_node_kept() {
        let ahead = NOW_MS + MAX_DRIFT_MS;
        assert_eq!(
            OriginClock::next(Some(clock(ahead, 3)), NOW_MS, no_mint),
            clock(ahead, 4),
            "exactly at the bound is honored"
        );
        assert_eq!(
            OriginClock::next(Some(clock(ahead + 1, 3)), NOW_MS, no_mint),
            clock(NOW_MS, 0)
        );
    }

    // MARK: - Properties

    use crate::engine::tests::check_cases;
    use proptest::prelude::*;
    use proptest::sample::select;
    use proptest::test_runner::TestCaseResult;

    /// 9999-12-31T23:59:59.999Z.
    const LAST_MS: i64 = 253_402_300_799_999;

    /// The UTC text of an instant from 1970 on, counted off in whole years, then
    /// whole months.
    fn utc_text(physical_ms: i64) -> String {
        let leap = |year: i64| year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
        let mut days = physical_ms / 86_400_000;
        let of_day = physical_ms % 86_400_000;
        let mut year = 1970;
        while days >= 365 + i64::from(leap(year)) {
            days -= 365 + i64::from(leap(year));
            year += 1;
        }
        let february = 28 + i64::from(leap(year));
        let mut month = 1;
        for length in [31, february, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] {
            if days < length {
                break;
            }
            days -= length;
            month += 1;
        }
        format!(
            "{year:04}-{month:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            days + 1,
            of_day / 3_600_000,
            of_day / 60_000 % 60,
            of_day / 1_000 % 60,
            of_day % 1_000,
        )
    }

    type Stamp = (i64, i64, String);

    fn physical_ms() -> impl Strategy<Value = i64> {
        prop_oneof![
            select(vec![0, LAST_MS, 951_782_400_000, 4_107_542_399_999]),
            (1..=253_402_300_800_i64).prop_map(|second| second * 1_000 - 1),
            (1..=2_932_897_i64).prop_map(|day| day * 86_400_000 - 1),
            0..=LAST_MS,
        ]
    }

    fn counter() -> impl Strategy<Value = i64> {
        prop_oneof![select(vec![0, 9, 10, i64::MAX]), 0..=i64::MAX]
    }

    fn node() -> impl Strategy<Value = String> {
        let printable = any::<char>().prop_filter("printable", |c| !c.is_control());
        proptest::collection::vec(prop_oneof![1 => Just('|'), 8 => printable], 1..=40)
            .prop_map(String::from_iter)
    }

    fn stamp_pair() -> impl Strategy<Value = (Stamp, Stamp)> {
        let apart = (physical_ms(), counter(), physical_ms(), counter());
        let same_time = (physical_ms(), counter(), counter()).prop_map(|(at, a, b)| (at, a, at, b));
        let one_digit_apart = (physical_ms(), 1..=18_u32)
            .prop_map(|(at, digits)| (at, 10_i64.pow(digits) - 1, at, 10_i64.pow(digits)));
        (
            prop_oneof![apart, same_time, one_digit_apart],
            node(),
            node(),
        )
            .prop_map(|((at_a, a, at_b, b), node_a, node_b)| ((at_a, a, node_a), (at_b, b, node_b)))
    }

    /// The `(iso text, counter)` a wire stamp sorts by, once the stamp spells
    /// its own clock and survives the store.
    fn wire_order((physical_ms, counter, node): &Stamp) -> Result<(String, u64), TestCaseError> {
        let clock = OriginClock {
            physical_ms: *physical_ms,
            counter: u64::try_from(*counter).unwrap(),
            node: node.clone(),
        };
        let wire = clock.to_wire();
        prop_assert_eq!(
            &wire,
            &format!("{}|{counter}|{node}", utc_text(*physical_ms))
        );
        let mut parts = wire.splitn(3, '|');
        let iso = parts.next().unwrap().to_string();
        prop_assert_eq!(iso.len(), 24);
        let wire_counter = parts.next().unwrap().parse().unwrap();
        prop_assert_eq!(OriginClock::from_meta(&clock.to_meta()), Some(clock));
        Ok((iso, wire_counter))
    }

    fn check_stamp_order((a, b): (Stamp, Stamp)) -> TestCaseResult {
        let order = wire_order(&a)?.cmp(&wire_order(&b)?);
        prop_assert_eq!(order, (a.0, a.1).cmp(&(b.0, b.1)));
        Ok(())
    }

    #[test]
    fn stamps_sort_as_their_clocks_and_survive_the_store() {
        let pin = |a: (i64, i64), b: (i64, i64)| {
            (
                (a.0, a.1, "node".to_string()),
                (b.0, b.1, "a|b|".to_string()),
            )
        };
        let pinned = vec![
            pin((0, 0), (9, 0)),
            pin((9, 0), (10, 0)),
            pin((1_704_067_200_005, 2), (1_704_067_200_005, 10)),
            pin((951_782_400_000, 9), (4_107_542_399_999, i64::MAX)),
            pin((LAST_MS, i64::MAX), (LAST_MS, 0)),
        ];
        check_cases(2000, pinned, &stamp_pair(), check_stamp_order);
    }
}

#[cfg(kani)]
mod proofs {
    use super::{MAX_DRIFT_MS, OriginClock};

    #[kani::proof]
    fn origin_clock_progress() {
        let physical_ms: i64 = kani::any();
        let counter: u64 = kani::any();
        let now: i64 = kani::any();
        let last = OriginClock {
            physical_ms,
            counter,
            node: String::from("n"),
        };
        let next = OriginClock::next(Some(last), now, String::new);
        assert_eq!(next.node, "n");
        assert!(next.physical_ms >= now);
        let stamp = (next.physical_ms, next.counter);
        if i128::from(physical_ms) - i128::from(now) > i128::from(MAX_DRIFT_MS) || now > physical_ms
        {
            assert_eq!(stamp, (now, 0));
        } else if counter == u64::MAX {
            assert_eq!(stamp, (physical_ms, counter));
        } else {
            assert!(stamp > (physical_ms, counter));
        }
    }
}
