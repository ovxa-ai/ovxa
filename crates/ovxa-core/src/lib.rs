//! Domain types and deterministic business rules shared by the platform.
//!
//! Nothing in this crate performs I/O. Every verdict OVXA issues is computed
//! here from recorded inputs, so it can be recomputed later from the same
//! stored evidence.

pub mod agent;
pub mod cost;
pub mod evaluation;
pub mod outcome;
pub mod plan;
pub mod role;
pub mod scenario;
pub mod state;
pub mod stats;

use sha2::{Digest, Sha256};

/// Hex SHA-256 of a value's canonical JSON form (`serde_json` sorts map keys).
pub fn content_hash(value: &serde_json::Value) -> String {
    hex::encode(Sha256::digest(value.to_string().as_bytes()))
}
