//! Cursor construction, encoding and parsing must agree on canonical tokens.

use kizunasync_protocol::CursorToken;
use proptest::prelude::*;

fn check_cursor(start: Option<u64>, mark: u64, holes: &[u64]) -> Result<(), TestCaseError> {
    let mut wire = start.map_or_else(|| mark.to_string(), |s| format!("{s}:{mark}"));
    if !holes.is_empty() {
        wire.push('~');
        wire.push_str(
            &holes
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join("."),
        );
    }
    let built = match start {
        None => CursorToken::new(mark, holes.to_vec()),
        Some(s) => CursorToken::continuation(s, mark, holes.to_vec()),
    };
    let accepted =
        holes.windows(2).all(|w| w[0] < w[1]) && holes.iter().all(|h| (1..mark).contains(h));
    let parsed = CursorToken::parse(&wire);
    prop_assert_eq!(built.is_ok(), accepted);
    prop_assert_eq!(parsed.is_ok(), accepted);
    if accepted {
        let token = parsed?;
        prop_assert_eq!(token.start(), start);
        prop_assert_eq!(token.high_water(), mark);
        prop_assert_eq!(token.holes(), holes);
        prop_assert_eq!(built?, token);
        prop_assert_eq!(CursorToken::parse(&wire)?.encode(), wire);
    }
    Ok(())
}

proptest! {
    #[test]
    fn constructors_match_hole_windows_and_round_trip(
        mark in any::<u64>(), start in any::<u64>(),
        holes in prop::collection::vec(any::<u64>(), 0..=8),
    ) {
        check_cursor(None, mark, &holes)?;
        check_cursor(Some(start), mark, &holes)?;
    }

    #[test]
    fn continuations_round_trip_and_reject_corruptions(
        start in any::<u64>(),
        holes in prop::collection::btree_set(1u64..u64::MAX - 1, 1..=8)
    ) {
        let holes: Vec<_> = holes.into_iter().collect();
        let last = holes.last().copied().unwrap_or_default();
        let mark = last + 1;
        for origin in [None, Some(start), Some(mark + 1)] {
            check_cursor(origin, mark, &holes)?;
        }
        let wire = CursorToken::continuation(start, mark, holes)?.encode();
        for broken in [format!("0{wire}"), format!("+{wire}"), format!("-{wire}"), format!("{wire}:"),
            format!("{wire}."), format!("{wire}.{mark}"), format!("{wire}.{last}"), format!("{mark}~")] {
            prop_assert!(CursorToken::parse(&broken).is_err(), "accepted {}", broken);
        }
    }
}
