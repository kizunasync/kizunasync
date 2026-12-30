//! The SQL values the store binds and reads.

use turso_core::Numeric;

/// A SQL value.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    /// SQL NULL.
    Null,
    /// A signed 64-bit integer.
    Integer(i64),
    /// A 64-bit float.
    Real(f64),
    /// UTF-8 text.
    Text(String),
    /// Raw bytes.
    Blob(Vec<u8>),
}

impl From<Value> for turso_core::Value {
    fn from(value: Value) -> Self {
        match value {
            Value::Null => Self::Null,
            Value::Integer(value) => Self::from_i64(value),
            Value::Real(value) => Self::from_f64(value),
            Value::Text(value) => Self::from_text(value),
            Value::Blob(value) => Self::from_blob(value.into_iter().collect()),
        }
    }
}

impl From<&turso_core::Value> for Value {
    fn from(value: &turso_core::Value) -> Self {
        match value {
            turso_core::Value::Null => Self::Null,
            turso_core::Value::Numeric(Numeric::Integer(value)) => Self::Integer(*value),
            turso_core::Value::Numeric(Numeric::Float(value)) => Self::Real(f64::from(*value)),
            turso_core::Value::Text(text) => Self::Text(text.as_str().to_owned()),
            turso_core::Value::Blob(bytes) => Self::Blob(Vec::from(bytes.as_slice())),
        }
    }
}
