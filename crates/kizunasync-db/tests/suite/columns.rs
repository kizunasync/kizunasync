//! A row answers only for the columns its result has.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use kizunasync_db::{Connection, Error, Value};

fn refusal<T: std::fmt::Debug>(answer: kizunasync_db::Result<T>) -> String {
    match answer {
        Err(Error::Value(text)) => text,
        other => panic!("expected a refused column, got {other:?}"),
    }
}

#[test]
fn a_wrong_column_index_is_an_error() {
    let connection = Connection::open_in_memory().unwrap();
    for width in 1..=4_usize {
        let columns = (0..width)
            .map(|index| format!("'c{index}'"))
            .collect::<Vec<_>>()
            .join(", ");
        let mut statement = connection.prepare(&format!("SELECT {columns}")).unwrap();
        let mut rows = statement.query([]).unwrap();
        let row = rows.next().unwrap().unwrap();

        for index in 0..=6_usize {
            if index < width {
                let expected = format!("c{index}");
                assert_eq!(row.text(index).unwrap(), expected);
                assert_eq!(row.get::<_, Value>(index).unwrap(), Value::Text(expected));
            } else {
                let expected = format!("result has no column {index}");
                assert_eq!(refusal(row.text(index)), expected, "width {width}");
                assert_eq!(
                    refusal(row.get::<_, Value>(index)),
                    expected,
                    "width {width}"
                );
            }
        }
        assert_eq!(refusal(row.text(-1)), "negative column index");
        assert_eq!(refusal(row.get::<_, Value>(-1)), "negative column index");
    }
}
