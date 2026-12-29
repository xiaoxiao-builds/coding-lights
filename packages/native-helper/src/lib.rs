//! Reusable settings transaction units. No live installer entry point.
pub mod managed_hooks;
#[cfg(target_os = "macos")]
pub mod settings_fd;

pub use coding_lights_os_lite::private_files::parse_strict_json_object as strict_json_object;
