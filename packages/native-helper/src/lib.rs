//! Reusable settings transaction units. No live installer entry point.
pub mod managed_hooks;
#[cfg(target_os = "macos")]
pub mod settings_fd;
mod strict_json;

pub use strict_json::json as strict_json_object;
