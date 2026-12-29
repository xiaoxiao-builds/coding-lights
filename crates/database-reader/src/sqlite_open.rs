use coding_lights_os_lite::sqlite_snapshot::{SnapshotLimits, SqliteSnapshotLease};
use rusqlite::{Connection, OpenFlags};
use std::io;
use std::path::Path;
use std::thread;
use std::time::Duration;

const ACQUIRE_DRIFT_BACKOFF_MS: [u64; 3] = [15, 30, 60];

#[derive(Debug)]
pub enum SnapshotOpenError {
    NotFound,
    Unsupported,
    TooLarge,
    Drift,
    Io,
    Sqlite,
}

impl SnapshotOpenError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::NotFound => "database_missing",
            Self::Unsupported => "snapshot_unsupported",
            Self::TooLarge => "database_too_large",
            Self::Drift => "snapshot_drift",
            Self::Io => "snapshot_io_error",
            Self::Sqlite => "sqlite_error",
        }
    }
}

fn map_acquire_error(err: io::Error) -> SnapshotOpenError {
    match err.kind() {
        io::ErrorKind::NotFound => SnapshotOpenError::NotFound,
        io::ErrorKind::Unsupported => SnapshotOpenError::Unsupported,
        io::ErrorKind::InvalidData => {
            let msg = err.to_string();
            if msg.contains("too large") {
                SnapshotOpenError::TooLarge
            } else if msg.contains("changed") {
                SnapshotOpenError::Drift
            } else {
                SnapshotOpenError::Io
            }
        }
        _ => SnapshotOpenError::Io,
    }
}

fn acquire_stable_lease(
    database_path: &Path,
    scope: &str,
    limits: SnapshotLimits,
) -> Result<SqliteSnapshotLease, SnapshotOpenError> {
    for (idx, delay_ms) in ACQUIRE_DRIFT_BACKOFF_MS
        .iter()
        .copied()
        .chain(std::iter::once(0))
        .enumerate()
    {
        match SqliteSnapshotLease::acquire(database_path, scope, limits).map_err(map_acquire_error)
        {
            Ok(lease) => return Ok(lease),
            Err(SnapshotOpenError::Drift) if idx < ACQUIRE_DRIFT_BACKOFF_MS.len() => {
                thread::sleep(Duration::from_millis(delay_ms));
            }
            Err(err) => return Err(err),
        }
    }
    Err(SnapshotOpenError::Drift)
}

/// Opens an external third-party SQLite database strictly through a private `0700` APFS CoW
/// snapshot lease with `SQLITE_OPEN_READ_ONLY`, `trusted_schema = OFF`, `query_only = ON`,
/// and zero extension loading.
///
/// `SqliteSnapshotLease::acquire` verifies zero live-DB drift across cloning `main` + `-wal`
/// (with brief bounded retry if the active AI tool wrote a WAL frame during the ~0.3ms clone).
/// Once cloned, APFS copy-on-write physically isolates the snapshot from later writes to the
/// live vendor database, so querying does not falsely fail when the AI tool continues streaming.
/// Never falls back to opening the live vendor database.
pub fn with_stable_snapshot<T, F>(
    database_path: &Path,
    scope: &str,
    limits: SnapshotLimits,
    inspect: F,
) -> Result<T, SnapshotOpenError>
where
    F: FnOnce(&Connection) -> Result<T, SnapshotOpenError>,
{
    let lease = acquire_stable_lease(database_path, scope, limits)?;

    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(lease.snapshot_db_path(), flags)
        .map_err(|_| SnapshotOpenError::Sqlite)?;

    conn.execute_batch(
        "PRAGMA trusted_schema = OFF;\nPRAGMA query_only = ON;\nPRAGMA busy_timeout = 0;",
    )
    .map_err(|_| SnapshotOpenError::Sqlite)?;

    let result = inspect(&conn);
    let _ = conn.close();

    match result {
        Ok(value) => {
            lease.finish().map_err(|_| SnapshotOpenError::Io)?;
            Ok(value)
        }
        Err(err) => {
            drop(lease);
            Err(err)
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::DirBuilderExt;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn live_wal_writes_after_apfs_clone_do_not_falsely_fail_snapshot_inspection() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "cl-sqlite-open-cow-{}-{nanos}",
            std::process::id()
        ));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .expect("create temp dir");
        let db_path = dir.join("active.db");

        let live = Connection::open(&db_path).expect("open live db");
        live.execute_batch(
            "PRAGMA journal_mode = WAL;\
             CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT);\
             INSERT INTO items (id, val) VALUES (1, 'before_clone');",
        )
        .expect("seed live db");

        let limits = SnapshotLimits {
            max_family_bytes: Some(16 * 1024 * 1024),
            ..Default::default()
        };
        let observed = with_stable_snapshot(&db_path, "antigravity", limits, |snap_conn| {
            // Simulate an active AI tool streaming new WAL writes while our isolated APFS clone is queried.
            live.execute("INSERT INTO items (id, val) VALUES (2, 'during_query')", [])
                .expect("live write during snapshot read");
            let count: i64 = snap_conn
                .query_row("SELECT COUNT(*) FROM items", [], |r| r.get(0))
                .map_err(|_| SnapshotOpenError::Sqlite)?;
            let first: String = snap_conn
                .query_row("SELECT val FROM items WHERE id = 1", [], |r| r.get(0))
                .map_err(|_| SnapshotOpenError::Sqlite)?;
            Ok((count, first))
        })
        .expect("APFS CoW snapshot must succeed despite concurrent live WAL writes during query");

        assert_eq!(observed, (1, "before_clone".to_owned()));
        drop(live);
        let _ = fs::remove_dir_all(&dir);
    }
}
