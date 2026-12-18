use piik_core::storage::{report_storage_error, sqlite as sqlite_store};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use std::{
    fs, io,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
};
use uuid::Uuid;
use windows::Win32::{
    Foundation::HANDLE,
    Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandleEx, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_INFO, FILE_READ_ATTRIBUTES,
    },
};

const MAX_DEVICE_RECEIPTS: i64 = 4096;
const RECEIPT_SCHEMA: i64 = 1;

fn schema(db: &Connection) -> rusqlite::Result<i64> {
    db.pragma_query_value(None, "user_version", |row| row.get(0))
}

pub(crate) struct ReceiptBook(PathBuf);
impl ReceiptBook {
    pub(crate) fn new(directory: PathBuf) -> Self {
        Self(directory)
    }
    fn db(&self) -> PathBuf {
        self.0.join("download-receipts.sqlite")
    }
    pub(super) fn remember(&self, origin: &str, path: &Path) -> Option<Uuid> {
        let (created, modified, size, identity) = stamp(path).ok()??;
        let path_str = path.to_str()?;
        match self.remember_checked(origin, path_str, created, modified, size, &identity) {
            Ok(token) => token,
            Err(error) => {
                report_storage_error("remember-receipt", "receipt-store", error.as_ref());
                None
            }
        }
    }

    fn remember_checked(
        &self,
        origin: &str,
        path_str: &str,
        created: i64,
        modified: i64,
        size: i64,
        identity: &[u8],
    ) -> piik_core::storage::StoreResult<Option<Uuid>> {
        fs::create_dir_all(&self.0)?;
        let mut db = sqlite_store::open_canonical(&self.db(), OpenFlags::default())?;
        db.busy_timeout(sqlite_store::BUSY_TIMEOUT)?;
        let version = schema(&db)?;
        match version {
            RECEIPT_SCHEMA => {
                sqlite_store::enable_wal_full(&db, false)?;
            }
            0 => {
                let tables: u32 = db.query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='table'",
                    [],
                    |row| row.get(0),
                )?;
                if tables != 0 {
                    return Ok(None);
                }
                sqlite_store::enable_wal_full(&db, false)?;
            }
            _ => return Ok(None),
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if version == 0 {
            tx.execute_batch(
                "CREATE TABLE receipts (
                   token TEXT PRIMARY KEY, origin TEXT, path TEXT, created INTEGER,
                   modified INTEGER, size INTEGER, identity BLOB)",
            )?;
            tx.pragma_update(None, "user_version", RECEIPT_SCHEMA)?;
        }
        let token = Uuid::new_v4();
        tx.execute(
            "INSERT INTO receipts(token, origin, path, created, modified, size, identity)
             VALUES(?, ?, ?, ?, ?, ?, ?)",
            params![
                token.to_string(),
                origin,
                path_str,
                created,
                modified,
                size,
                identity
            ],
        )?;
        tx.execute(
            "DELETE FROM receipts WHERE rowid <=
             (SELECT rowid FROM receipts ORDER BY rowid DESC LIMIT 1 OFFSET ?)",
            [MAX_DEVICE_RECEIPTS],
        )?;
        tx.commit()?;
        Ok(Some(token))
    }
    pub(crate) fn resolve(&self, origin: &str, token: Uuid) -> anyhow::Result<Option<PathBuf>> {
        let store = self.db();
        let db = match sqlite_store::open_canonical(
            &store,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            Err(_) if matches!(store.try_exists(), Ok(false)) => return Ok(None),
            Ok(db) => db,
            Err(error) => return Err(anyhow::Error::from_boxed(error)),
        };
        db.busy_timeout(sqlite_store::BUSY_TIMEOUT)?;
        if schema(&db)? != RECEIPT_SCHEMA {
            return Ok(None);
        }
        let entry = db
            .query_row(
                "SELECT path, created, modified, size, identity FROM receipts WHERE token = ? AND origin = ?",
                params![token.to_string(), origin],
                |r| Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))),
            )
            .optional()?;
        let Some((path, expected)) = entry else {
            return Ok(None);
        };
        let path = PathBuf::from(path);
        Ok((stamp(&path)? == Some(expected)).then_some(path))
    }
}
fn stamp(path: &Path) -> io::Result<Option<(i64, i64, i64, Vec<u8>)>> {
    if !path.is_absolute() {
        return Ok(None);
    }
    let file = match fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES.0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)
    {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    let m = file.metadata()?;
    if !m.is_file() || m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return Ok(None);
    }
    let mut info = FILE_ID_INFO::default();
    // The handle remains open while Windows fills the complete FILE_ID_INFO structure.
    unsafe {
        GetFileInformationByHandleEx(
            HANDLE(file.as_raw_handle()),
            FileIdInfo,
            (&raw mut info).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    }?;
    if info.FileId.Identifier == [0; 16] {
        return Ok(None);
    }
    let identity = [
        info.VolumeSerialNumber.to_le_bytes().as_slice(),
        info.FileId.Identifier.as_slice(),
    ]
    .concat();
    Ok(Some((
        m.creation_time() as i64,
        m.last_write_time() as i64,
        m.file_size() as i64,
        identity,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::fs::FileTimesExt;
    #[test]
    fn future_stores_are_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let book = ReceiptBook::new(dir.path().to_owned());
        let path = dir.path().join("file.txt");
        fs::write(&path, b"synthetic").unwrap();
        let fresh = book.remember("https://test.invalid", &path).unwrap();
        assert_eq!(
            book.resolve("https://test.invalid", fresh).unwrap(),
            Some(path.clone())
        );
        let db = Connection::open(book.db()).unwrap();
        let mode: String = db
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        assert_eq!(mode.to_ascii_lowercase(), "wal");
        db.pragma_update(None, "user_version", 2).unwrap();
        drop(db);
        let before = fs::read(book.db()).unwrap();
        assert!(book
            .resolve("https://test.invalid", fresh)
            .unwrap()
            .is_none());
        assert!(book.remember("https://test.invalid", &path).is_none());
        assert_eq!(fs::read(book.db()).unwrap(), before);
    }
    #[test]
    fn replace_file_preserving_metadata_invalidates_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("download.txt");
        let replacement = dir.path().join("replacement.txt");
        fs::write(&path, b"first").unwrap();
        fs::write(&replacement, b"other").unwrap();
        let before = fs::metadata(&path).unwrap();
        let file = fs::OpenOptions::new()
            .write(true)
            .open(&replacement)
            .unwrap();
        file.set_times(
            fs::FileTimes::new()
                .set_created(before.created().unwrap())
                .set_modified(before.modified().unwrap()),
        )
        .unwrap();
        drop(file);
        let book = ReceiptBook::new(dir.path().join("store"));
        let token = book.remember("https://test.invalid", &path).unwrap();
        unsafe {
            windows::Win32::Storage::FileSystem::ReplaceFileW(
                &windows_core::HSTRING::from(path.as_os_str()),
                &windows_core::HSTRING::from(replacement.as_os_str()),
                None,
                Default::default(),
                None,
                None,
            )
            .unwrap()
        };
        let after = fs::metadata(&path).unwrap();
        assert_eq!(
            (
                before.creation_time(),
                before.last_write_time(),
                before.file_size()
            ),
            (
                after.creation_time(),
                after.last_write_time(),
                after.file_size()
            )
        );
        assert!(book
            .resolve("https://test.invalid", token)
            .unwrap()
            .is_none());
    }
}
