//! A statement served from the cache answers like one prepared for the occasion, whatever happened to the schema in between.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use kizunasync_db::{Connection, Value};
use proptest::prelude::*;

#[derive(Debug, Clone)]
enum Step {
    Insert(i64, u8),
    Update(i64, u8),
    Delete(i64),
    AddColumn,
    CreateIndex,
    DropIndex,
    Begin,
    Commit,
    Rollback,
    Read(usize),
}

const SCHEMA: &str = "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, score INTEGER)";

const READS: [&str; 6] = [
    "SELECT * FROM t ORDER BY id",
    "SELECT count(*) FROM t",
    "SELECT * FROM t WHERE name = 'n1' ORDER BY id",
    "SELECT name, count(*) FROM t GROUP BY name ORDER BY name",
    "SELECT id, score FROM t WHERE score > 1 ORDER BY score, id",
    "SELECT * FROM t WHERE id = 1",
];

fn step() -> impl Strategy<Value = Step> {
    prop_oneof![
        3 => (0..6_i64, 0..4_u8).prop_map(|(id, n)| Step::Insert(id, n)),
        2 => (0..6_i64, 0..4_u8).prop_map(|(id, n)| Step::Update(id, n)),
        1 => (0..6_i64).prop_map(Step::Delete),
        2 => Just(Step::AddColumn),
        1 => Just(Step::CreateIndex),
        1 => Just(Step::DropIndex),
        1 => Just(Step::Begin),
        1 => Just(Step::Commit),
        1 => Just(Step::Rollback),
        6 => (0..READS.len()).prop_map(Step::Read),
    ]
}

/// The SQL of a writing step; `added` numbers the columns so each addition has its own name.
fn written(step: &Step, added: &mut usize) -> Option<String> {
    Some(match step {
        Step::Insert(id, n) => {
            format!("INSERT INTO t (id, name, score) VALUES ({id}, 'n{n}', {n})")
        }
        Step::Update(id, n) => format!("UPDATE t SET name = 'n{n}', score = {n} WHERE id = {id}"),
        Step::Delete(id) => format!("DELETE FROM t WHERE id = {id}"),
        Step::AddColumn => {
            *added += 1;
            format!("ALTER TABLE t ADD COLUMN c{added} INTEGER DEFAULT {added}")
        }
        Step::CreateIndex => "CREATE INDEX IF NOT EXISTS t_name ON t (name)".into(),
        Step::DropIndex => "DROP INDEX IF EXISTS t_name".into(),
        Step::Begin => "BEGIN".into(),
        Step::Commit => "COMMIT".into(),
        Step::Rollback => "ROLLBACK".into(),
        Step::Read(_) => return None,
    })
}

fn answer(connection: &Connection, sql: &str) -> Result<Vec<Vec<Value>>, String> {
    let mut statement = connection.prepare(sql).map_err(|error| error.to_string())?;
    let mut rows = statement.query([]).map_err(|error| error.to_string())?;
    let mut answered = Vec::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let mut values = Vec::new();
        while let Ok(value) = row.get::<_, Value>(values.len()) {
            values.push(value);
        }
        answered.push(values);
    }
    Ok(answered)
}

/// A database that ran `writes` without the cache, so the read prepared on it next is prepared for the first time.
fn replayed(writes: &[String]) -> Connection {
    let connection = Connection::open_in_memory().unwrap();
    connection.execute_batch(SCHEMA).unwrap();
    for sql in writes {
        let _ = connection.execute_batch(sql);
    }
    connection
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn a_cached_statement_answers_like_a_fresh_one_across_schema_changes(
        steps in proptest::collection::vec((step(), 0..READS.len()), 1..40),
    ) {
        let cached = Connection::open_in_memory().unwrap();
        cached.execute_batch(SCHEMA).unwrap();
        let mut writes = Vec::new();
        let mut added = 0;
        for (step, drawn) in steps {
            if let Some(sql) = written(&step, &mut added) {
                let _ = cached.execute(&sql, []);
                writes.push(sql);
            }
            let read = READS[match step {
                Step::Read(read) => read,
                _ => drawn,
            }];
            prop_assert_eq!(answer(&cached, read), answer(&replayed(&writes), read), "{}", read);
        }
    }
}
