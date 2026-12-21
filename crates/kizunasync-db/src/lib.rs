//! Shared Turso database connection used by every Kizuna engine host.
//!
//! Every call runs to completion on the calling thread: native callers reach the engine's own thread, and browser connections use synchronous worker-local I/O after asynchronous storage initialization.

#![forbid(unsafe_code)]

#[cfg(target_arch = "wasm32")]
pub mod browser;
mod connection;
mod error;
#[cfg(not(target_arch = "wasm32"))]
mod migration;
mod params;
mod row;
mod statement;
mod value;

pub use connection::Connection;
pub use error::{Error, OptionalExtension, Result};
pub use params::{Params, ToSql, params_from_iter};
pub use row::{FromValue, Row, RowIndex};
pub use statement::{MappedRows, Rows, Statement};
pub use value::Value;
