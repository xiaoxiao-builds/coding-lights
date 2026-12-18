use std::io;

pub fn run(args: &[String]) -> io::Result<()> {
    let [source, destination] = args else {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    };
    clone_file(source, destination)
}

#[cfg(not(target_os = "macos"))]
fn clone_file(_source: &str, _destination: &str) -> io::Result<()> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}

#[cfg(target_os = "macos")]
use macos::clone_file;

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{CStr, CString};
    use std::fs::{File, Metadata};
    use std::io;
    use std::mem::MaybeUninit;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::{Component, Path};

    const FILE_FLAGS: libc::c_int =
        libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;
    const DIRECTORY_FLAGS: libc::c_int =
        libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_DIRECTORY;
    const CLONE_NOFOLLOW: u32 = 0x0001;

    #[derive(Debug, PartialEq, Eq)]
    struct Fingerprint {
        device: u64,
        inode: u64,
        mode: u32,
        links: u64,
        uid: u32,
        gid: u32,
        size: u64,
        modified: (i64, i64),
        changed: (i64, i64),
    }

    impl From<&Metadata> for Fingerprint {
        fn from(value: &Metadata) -> Self {
            Self {
                device: value.dev(),
                inode: value.ino(),
                mode: value.mode(),
                links: value.nlink(),
                uid: value.uid(),
                gid: value.gid(),
                size: value.size(),
                modified: (value.mtime(), value.mtime_nsec()),
                changed: (value.ctime(), value.ctime_nsec()),
            }
        }
    }

    fn invalid() -> io::Error {
        io::Error::from(io::ErrorKind::InvalidData)
    }

    fn split_path(value: &str) -> io::Result<(&Path, CString)> {
        if !value.starts_with('/')
            || value.len() > 4096
            || value[1..].split('/').any(|name| matches!(name, "" | "." | ".."))
        {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }

        let path = Path::new(value);
        let parent = path.parent().ok_or_else(invalid)?;
        let leaf = path.file_name().ok_or_else(invalid)?;
        let leaf = CString::new(leaf.as_bytes())?;
        Ok((parent, leaf))
    }

    fn descriptor(fd: libc::c_int) -> io::Result<File> {
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: The successful open returned a new descriptor solely owned by this File.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    fn open_at(directory: &File, name: &CStr, flags: libc::c_int) -> io::Result<File> {
        // SAFETY: The directory stays open, the name is NUL terminated, and no creation flags are passed.
        descriptor(unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) })
    }

    fn open_directory(path: &Path) -> io::Result<File> {
        // SAFETY: Root is a fixed NUL-terminated path and no creation flags are passed.
        let mut directory = descriptor(unsafe { libc::open(c"/".as_ptr(), DIRECTORY_FLAGS) })?;
        for entry in path.components().skip(1) {
            let Component::Normal(entry) = entry else {
                return Err(invalid());
            };
            let name = CString::new(entry.as_bytes())?;
            directory = open_at(&directory, &name, DIRECTORY_FLAGS)?;
        }
        Ok(directory)
    }

    fn same_directory(left: &Metadata, right: &Metadata) -> bool {
        left.dev() == right.dev()
            && left.ino() == right.ino()
            && left.mode() == right.mode()
            && left.uid() == right.uid()
            && left.gid() == right.gid()
    }

    fn inspect_direct_at(directory: &File, name: &CStr) -> io::Result<libc::stat> {
        let mut buffer = MaybeUninit::uninit();
        // SAFETY: The directory and name stay live and the output points at a writable stat buffer.
        let result = unsafe {
            libc::fstatat(
                directory.as_raw_fd(),
                name.as_ptr(),
                buffer.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: A successful fstatat wrote the complete stat buffer.
        Ok(unsafe { buffer.assume_init() })
    }

    fn stat_matches(info: &Metadata, named: &libc::stat) -> bool {
        info.dev() == named.st_dev as u64
            && info.ino() == named.st_ino
            && info.mode() == u32::from(named.st_mode)
            && info.nlink() == u64::from(named.st_nlink)
            && info.uid() == named.st_uid
            && info.gid() == named.st_gid
            && info.size() == named.st_size as u64
            && info.mtime() == named.st_mtime
            && info.mtime_nsec() == named.st_mtime_nsec
            && info.ctime() == named.st_ctime
            && info.ctime_nsec() == named.st_ctime_nsec
    }

    fn require_file(info: &Metadata, uid: libc::uid_t) -> io::Result<()> {
        if !info.is_file() || info.nlink() != 1 || info.uid() != uid {
            return Err(invalid());
        }
        Ok(())
    }

    fn require_private_directory(info: &Metadata, uid: libc::uid_t) -> io::Result<()> {
        if !info.is_dir() || info.mode() & 0o7777 != 0o700 || info.uid() != uid {
            return Err(invalid());
        }
        Ok(())
    }

    fn recheck_source(
        directory_path: &Path,
        physical_directory: &Path,
        directory_info: &Metadata,
        leaf: &CStr,
        source: &File,
        before: &Metadata,
    ) -> io::Result<()> {
        if std::fs::canonicalize(directory_path)? != physical_directory {
            return Err(invalid());
        }
        let directory = open_directory(physical_directory)?;
        if !same_directory(directory_info, &directory.metadata()?)
            || Fingerprint::from(before) != Fingerprint::from(&source.metadata()?)
            || !stat_matches(before, &inspect_direct_at(&directory, leaf)?)
        {
            return Err(invalid());
        }
        Ok(())
    }

    fn native_clone(source: &File, directory: &File, leaf: &CStr) -> io::Result<()> {
        // SAFETY: Both descriptors stay open and leaf is a single NUL-terminated name.
        let result = unsafe {
            libc::fclonefileat(
                source.as_raw_fd(),
                directory.as_raw_fd(),
                leaf.as_ptr(),
                CLONE_NOFOLLOW,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn clone_file(source_path: &str, destination_path: &str) -> io::Result<()> {
        clone_file_with(source_path, destination_path, native_clone)
    }

    fn clone_file_with(
        source_path: &str,
        destination_path: &str,
        create_clone: impl FnOnce(&File, &File, &CStr) -> io::Result<()>,
    ) -> io::Result<()> {
        let (source_parent_path, source_leaf) = split_path(source_path)?;
        let (destination_parent_path, destination_leaf) = split_path(destination_path)?;
        // SAFETY: geteuid takes no arguments and only reads the process identity.
        let uid = unsafe { libc::geteuid() };

        // Keep stable platform aliases (for example macOS /var), but pin the physical path.
        let physical_source_parent = std::fs::canonicalize(source_parent_path)?;
        let source_parent = open_directory(&physical_source_parent)?;
        let source_parent_info = source_parent.metadata()?;
        let named_source = inspect_direct_at(&source_parent, &source_leaf)?;
        if named_source.st_mode & libc::S_IFMT != libc::S_IFREG {
            return Err(invalid());
        }
        // This descriptor is only used for file identity and fclonefileat.
        let source = open_at(&source_parent, &source_leaf, FILE_FLAGS)?;
        let source_info = source.metadata()?;
        require_file(&source_info, uid)?;
        if !stat_matches(&source_info, &named_source) {
            return Err(invalid());
        }

        let destination_parent = open_directory(destination_parent_path)?;
        let destination_parent_info = destination_parent.metadata()?;
        require_private_directory(&destination_parent_info, uid)?;
        if destination_parent_info.dev() != source_info.dev() {
            return Err(io::Error::from_raw_os_error(libc::EXDEV));
        }
        match inspect_direct_at(&destination_parent, &destination_leaf) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
            Ok(_) => return Err(io::Error::from(io::ErrorKind::AlreadyExists)),
        }
        recheck_source(
            source_parent_path,
            &physical_source_parent,
            &source_parent_info,
            &source_leaf,
            &source,
            &source_info,
        )?;

        create_clone(&source, &destination_parent, &destination_leaf)?;

        let new_file = open_at(&destination_parent, &destination_leaf, FILE_FLAGS)?;
        let new_info = new_file.metadata()?;
        require_file(&new_info, uid)?;
        if new_info.dev() != source_info.dev()
            || new_info.ino() == source_info.ino()
            || !stat_matches(&new_info, &inspect_direct_at(&destination_parent, &destination_leaf)?)
        {
            return Err(invalid());
        }

        let verify = || -> io::Result<()> {
            if new_info.size() != source_info.size() {
                return Err(invalid());
            }
            // SAFETY: The descriptor is a verified distinct file in a private directory.
            let result = unsafe { libc::fchmod(new_file.as_raw_fd(), 0o600) };
            if result != 0 {
                return Err(io::Error::last_os_error());
            }
            let private = new_file.metadata()?;
            require_file(&private, uid)?;
            let live_directory = open_directory(destination_parent_path)?;
            if private.mode() & 0o7777 != 0o600
                || !same_directory(&destination_parent_info, &live_directory.metadata()?)
                || !stat_matches(
                    &private,
                    &inspect_direct_at(&live_directory, &destination_leaf)?,
                )
            {
                return Err(invalid());
            }
            recheck_source(
                source_parent_path,
                &physical_source_parent,
                &source_parent_info,
                &source_leaf,
                &source,
                &source_info,
            )
        };
        if let Err(error) = verify() {
            if let Ok(current) = inspect_direct_at(&destination_parent, &destination_leaf)
                && current.st_dev as u64 == new_info.dev()
                && current.st_ino == new_info.ino()
            {
                // SAFETY: The operation is confined to the verified private destination directory.
                unsafe {
                    libc::unlinkat(destination_parent.as_raw_fd(), destination_leaf.as_ptr(), 0)
                };
            }
            return Err(error);
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::fs::{self, DirBuilder};
        use std::os::unix::fs::DirBuilderExt;
        use std::path::PathBuf;

        const SYNTHETIC: &[u8] = b"non-sensitive clone fixture";

        struct Fixture {
            root: PathBuf,
            source: PathBuf,
            private: PathBuf,
        }

        impl Fixture {
            fn new() -> Self {
                let mut nonce = [0u8; 16];
                getrandom::getrandom(&mut nonce).expect("fixture randomness");
                let root = fs::canonicalize(std::env::temp_dir())
                    .expect("physical fixture temp directory")
                    .join(format!("coding-lights-clone-{:032x}", u128::from_le_bytes(nonce)));
                DirBuilder::new().mode(0o700).create(&root).unwrap();
                let fixture = Self {
                    source: root.join("source.db"),
                    private: root.join("private"),
                    root,
                };
                DirBuilder::new().mode(0o700).create(&fixture.private).unwrap();
                fs::write(&fixture.source, SYNTHETIC).unwrap();
                fixture
            }
        }

        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.root);
            }
        }

        #[test]
        fn unsupported_clone_does_not_fall_back_to_reading_or_copying() {
            let fixture = Fixture::new();
            let destination = fixture.private.join("snapshot.db");
            let mut attempted = false;
            let error = clone_file_with(
                fixture.source.to_str().unwrap(),
                destination.to_str().unwrap(),
                |_, _, _| {
                    attempted = true;
                    Err(io::Error::from_raw_os_error(libc::ENOTSUP))
                },
            )
            .unwrap_err();
            assert!(attempted);
            assert_eq!(error.raw_os_error(), Some(libc::ENOTSUP));
            assert!(!destination.exists());
            assert_eq!(fs::read(&fixture.source).unwrap(), SYNTHETIC);
        }

        #[test]
        fn source_replacement_after_kernel_clone_discards_the_snapshot() {
            let fixture = Fixture::new();
            let destination = fixture.private.join("snapshot.db");
            let original = fixture.root.join("original.db");
            let mut attempted = false;
            let error = clone_file_with(
                fixture.source.to_str().unwrap(),
                destination.to_str().unwrap(),
                |source, directory, leaf| {
                    native_clone(source, directory, leaf)?;
                    attempted = true;
                    fs::rename(&fixture.source, &original)?;
                    fs::write(&fixture.source, b"replacement fixture")
                },
            )
            .unwrap_err();
            assert!(attempted, "the native kernel clone must run before replacement");
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert!(!destination.exists());
            assert_eq!(fs::read(original).unwrap(), SYNTHETIC);
            assert_eq!(fs::read(&fixture.source).unwrap(), b"replacement fixture");
        }

        #[test]
        fn destination_replacement_is_preserved_during_cleanup() {
            let fixture = Fixture::new();
            let destination = fixture.private.join("snapshot.db");
            let original_parent = fixture.root.join("original-private");
            let mut attempted = false;
            let error = clone_file_with(
                fixture.source.to_str().unwrap(),
                destination.to_str().unwrap(),
                |source, directory, leaf| {
                    native_clone(source, directory, leaf)?;
                    attempted = true;
                    fs::rename(&fixture.private, &original_parent)?;
                    DirBuilder::new().mode(0o700).create(&fixture.private)?;
                    fs::write(&destination, b"foreign fixture")
                },
            )
            .unwrap_err();
            assert!(attempted, "the native kernel clone must run before replacement");
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert!(!original_parent.join("snapshot.db").exists());
            assert_eq!(fs::read(destination).unwrap(), b"foreign fixture");
            assert_eq!(fs::read(&fixture.source).unwrap(), SYNTHETIC);
        }
    }
}
