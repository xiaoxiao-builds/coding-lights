//! Thin re-export of single-source workspace & Git worktree identity resolution
//! from `coding-lights-os-lite::workspace` (zero Tokio, zero SQLite).
#[cfg(target_os = "macos")]
pub use coding_lights_os_lite::workspace::resolve_workspace_batch;
pub use coding_lights_os_lite::workspace::{
    ProjectIdentity as Project, account_home, checked_absolute, configured_identity,
    normalize_workspace, path_is_within, physical_path,
    resolve_workspace_for_support as resolve_workspace, workspace_within,
};

#[cfg(test)]
pub(crate) fn test_project(id: &str, name: &str, path: &str) -> Project {
    Project {
        project_id: id.to_owned(),
        project_name: name.to_owned(),
        project_path: path.to_owned(),
        canonical_path: path.to_owned(),
        explicit_project_id: false,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::physical_path;
    use std::fs;
    use std::path::PathBuf;

    pub(crate) struct Fixture {
        pub(crate) root: PathBuf,
    }

    impl Fixture {
        pub(crate) fn new() -> Self {
            let mut nonce = [0u8; 16];
            getrandom::getrandom(&mut nonce).expect("fixture randomness");
            let root = physical_path(&std::env::temp_dir())
                .expect("physical fixture temp path")
                .join(format!(
                    "coding-lights-project-{:032x}",
                    u128::from_le_bytes(nonce)
                ));
            fs::create_dir(&root).expect("unique fixture directory");
            Self { root }
        }

        pub(crate) fn directory(&self, name: &str) -> PathBuf {
            let path = name
                .split('/')
                .fold(self.root.clone(), |acc, part| acc.join(part));
            fs::create_dir_all(&path).expect("fixture directory");
            path
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}
