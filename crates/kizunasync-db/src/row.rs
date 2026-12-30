//! A result row lent by the statement that produced it, and the decoding of its columns.

use crate::{Error, Result, Value};
use turso_core::Numeric;

/// A SQL result value decoded without implicit text/numeric coercion.
pub trait FromValue: Sized {
    /// Decode a single result value.
    ///
    /// # Errors
    /// Returns a type or range error.
    fn from_value(value: &turso_core::Value) -> Result<Self>;
}
fn wrong_type() -> Error {
    Error::Value("result column has the wrong type".into())
}
fn text_of(value: &turso_core::Value) -> Result<&str> {
    if let turso_core::Value::Text(text) = value {
        Ok(text.as_str())
    } else {
        Err(wrong_type())
    }
}
impl FromValue for Value {
    fn from_value(value: &turso_core::Value) -> Result<Self> {
        Ok(value.into())
    }
}
impl FromValue for String {
    fn from_value(value: &turso_core::Value) -> Result<Self> {
        text_of(value).map(str::to_owned)
    }
}
impl FromValue for Vec<u8> {
    fn from_value(value: &turso_core::Value) -> Result<Self> {
        if let turso_core::Value::Blob(bytes) = value {
            Ok(Vec::from(bytes.as_slice()))
        } else {
            Err(wrong_type())
        }
    }
}
impl FromValue for i64 {
    fn from_value(value: &turso_core::Value) -> Result<Self> {
        if let turso_core::Value::Numeric(Numeric::Integer(value)) = value {
            Ok(*value)
        } else {
            Err(wrong_type())
        }
    }
}
impl FromValue for bool {
    fn from_value(value: &turso_core::Value) -> Result<Self> {
        Ok(i64::from_value(value)? != 0)
    }
}
// SQLite's numeric read contract permits conversion from INTEGER to REAL.
#[allow(clippy::cast_precision_loss)]
impl FromValue for f64 {
    fn from_value(value: &turso_core::Value) -> Result<Self> {
        match value {
            turso_core::Value::Numeric(Numeric::Float(value)) => Ok(Self::from(*value)),
            turso_core::Value::Numeric(Numeric::Integer(value)) => Ok(*value as Self),
            _ => Err(wrong_type()),
        }
    }
}
impl<T: FromValue> FromValue for Option<T> {
    fn from_value(value: &turso_core::Value) -> Result<Self> {
        if matches!(value, turso_core::Value::Null) {
            Ok(None)
        } else {
            T::from_value(value).map(Some)
        }
    }
}
macro_rules! integers {
    ($($ty:ty),*) => {$(impl FromValue for $ty {
        fn from_value(value: &turso_core::Value) -> Result<Self> { Self::try_from(i64::from_value(value)?).map_err(|_| Error::Value("result integer is out of range".into())) }
    })*};
}
integers!(i8, i16, i32, isize, u8, u16, u32, u64, usize);

/// A zero-based result column index.
pub trait RowIndex {
    /// Validate and resolve the index.
    ///
    /// # Errors
    /// Returns an error for a negative index.
    fn index(self) -> Result<usize>;
}
impl RowIndex for usize {
    fn index(self) -> Result<usize> {
        Ok(self)
    }
}
impl RowIndex for i32 {
    fn index(self) -> Result<usize> {
        usize::try_from(self).map_err(|_| Error::Value("negative column index".into()))
    }
}

/// A row lent by a result cursor until the cursor advances.
pub struct Row<'statement>(&'statement turso_core::Row);

impl<'statement> Row<'statement> {
    pub(crate) fn new(row: &'statement turso_core::Row) -> Self {
        Self(row)
    }

    fn value(&self, index: usize) -> Result<&'statement turso_core::Value> {
        // The engine reads a column through a pointer and checks no bound: this check keeps a wrong index from reading foreign memory.
        if index < self.0.len() {
            Ok(self.0.get_value(index))
        } else {
            Err(Error::Value(format!("result has no column {index}")))
        }
    }

    /// Decode one result column.
    ///
    /// # Errors
    /// Returns an invalid-index, type or range error.
    pub fn get<I: RowIndex, T: FromValue>(&self, index: I) -> Result<T> {
        T::from_value(self.value(index.index()?)?)
    }

    /// The text of a column, without copying it.
    ///
    /// # Errors
    /// Returns an invalid-index error, or a type error for a column that holds no text.
    pub fn text<I: RowIndex>(&self, index: I) -> Result<&str> {
        text_of(self.value(index.index()?)?)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn values(&self) -> impl Iterator<Item = &'statement turso_core::Value> {
        self.0.get_values()
    }
}
macro_rules! tuple {
    ($($ty:ident:$index:literal),+) => {
        impl<$($ty: FromValue),+> TryFrom<&Row<'_>> for ($($ty,)+) {
            type Error = Error;
            fn try_from(row: &Row<'_>) -> Result<Self> { Ok(($(row.get::<_, $ty>($index)?,)+)) }
        }
    };
}
tuple!(A:0);
tuple!(A:0,B:1);
tuple!(A:0,B:1,C:2);
tuple!(A:0,B:1,C:2,D:3);
tuple!(A:0,B:1,C:2,D:3,E:4);
tuple!(A:0,B:1,C:2,D:3,E:4,F:5);
tuple!(A:0,B:1,C:2,D:3,E:4,F:5,G:6);
tuple!(A:0,B:1,C:2,D:3,E:4,F:5,G:6,H:7);
tuple!(A:0,B:1,C:2,D:3,E:4,F:5,G:6,H:7,I:8);
tuple!(A:0,B:1,C:2,D:3,E:4,F:5,G:6,H:7,I:8,J:9);
