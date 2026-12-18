//! Shared SQLite opening, WAL+FULL durability, checkpointing, and safe file retirement.
use rusqlite::{Connection, OpenFlags};
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Default SQLite busy wait across all Piik stores so transient reader/writer overlap
/// resolves cleanly instead of failing immediately with `SQLITE_BUSY`.
pub const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

/// SQLite extended error codes indicating a database needs write-mode recovery before read-only
/// access: `SQLITE_READONLY_RECOVERY` (WAL, 8 | (1 << 8) = 264) and `SQLITE_READONLY_ROLLBACK`
/// (legacy DELETE-mode hot rollback journal, 8 | (3 << 8) = 776).
const SQLITE_READONLY_RECOVERY: i32 = 264;
const SQLITE_READONLY_ROLLBACK: i32 = 776;

/// Resolve the existing parent directory before SQLite opens or creates journals/sidecars
/// so Windows long paths (`\\?\...`) work consistently across all stores.
pub fn canonical_db_path(path: &Path) -> io::Result<PathBuf> {
    if path == Path::new(":memory:") {
        return Ok(path.to_path_buf());
    }
    match path.file_name() {
        Some(name) => {
            let parent = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            Ok(std::fs::canonicalize(parent)?.join(name))
        }
        None => Ok(path.to_path_buf()),
    }
}

pub fn open_canonical(path: &Path, flags: OpenFlags) -> super::StoreResult<Connection> {
    let normalized = canonical_db_path(path)?;
    Ok(Connection::open_with_flags(&normalized, flags)?)
}

/// Enable Piik's standard durable WAL configuration ONLY after `user_version` (and empty-table
/// checks for version 0) have passed, so unknown newer databases are never mutated on page 1.
pub fn enable_wal_full(conn: &Connection, is_memory: bool) -> rusqlite::Result<()> {
    if !is_memory {
        conn.execute_batch("PRAGMA journal_mode = WAL;")?;
    }
    conn.execute_batch(
        "PRAGMA synchronous = FULL;
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;",
    )?;
    Ok(())
}

/// Configure a disposable or pre-publish staging database in DELETE journal mode so all data
/// stays self-contained in the single `.sqlite` file prior to atomic rename (`persist_noclobber`)
/// and backup destinations never fail with `SQLITE_READONLY` on page-size mismatch.
pub fn configure_staging(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "PRAGMA synchronous = FULL;
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;",
    )?;
    Ok(())
}

/// Run `PRAGMA wal_checkpoint(TRUNCATE)`. Returns `Ok(true)` when the WAL was fully truncated
/// (`busy == 0`), or `Ok(false)` when another active reader prevented truncation.
pub fn checkpoint_truncate(conn: &Connection) -> rusqlite::Result<bool> {
    let (busy, _log, _checkpointed): (i64, i64, i64) =
        conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;
    Ok(busy == 0)
}

/// Close a SQLite connection while surfacing close failures (`SQLITE_BUSY`, etc.) instead of
/// silently discarding them on `Drop`.
pub fn close_checked(conn: Connection) -> rusqlite::Result<()> {
    conn.close().map_err(|(_, error)| error)
}

/// Remove any lingering `-wal`/`-shm`/`-journal` sidecars first, then the main `.sqlite` file,
/// ONLY after the caller has checkpointed and closed all writers while holding its advisory
/// `.lock` file. Removing sidecars before the main file prevents an orphan `-wal` from surviving
/// a mid-delete crash and attaching to a recreated database at the same path.
pub fn remove_database_files(path: &Path) -> io::Result<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = path.as_os_str().to_os_string();
        sidecar.push(suffix);
        remove_if_present(Path::new(&sidecar))?;
    }
    std::fs::remove_file(path)?;
    Ok(())
}

pub fn is_readonly_recovery(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut current = Some(error);
    while let Some(err) = current {
        if let Some(sqlite) = err.downcast_ref::<rusqlite::Error>() {
            if sqlite.sqlite_error().is_some_and(|detail| {
                matches!(
                    detail.extended_code,
                    SQLITE_READONLY_RECOVERY | SQLITE_READONLY_ROLLBACK
                )
            }) {
                return true;
            }
        }
        current = err.source();
    }
    false
}

/// Remove stale scratch directories or files with `prefix` inside `tmp_dir` on startup.
/// Missing `tmp_dir` is ignored; individual entry failures are returned so the caller can log
/// without aborting startup.
pub fn sweep_temp_prefix(tmp_dir: &Path, prefix: &str) -> io::Result<()> {
    let entries = match std::fs::read_dir(tmp_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let mut first_error = None;
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                first_error.get_or_insert(error);
                continue;
            }
        };
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !name.starts_with(prefix) {
            continue;
        }
        let path = entry.path();
        let removed = match entry.file_type() {
            Ok(kind) if kind.is_dir() => std::fs::remove_dir_all(&path),
            _ => remove_if_present(&path),
        };
        if let Err(error) = removed {
            if error.kind() != io::ErrorKind::NotFound {
                first_error.get_or_insert(error);
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}
