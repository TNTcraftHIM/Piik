//! Portable archives at the native storage boundary. The caller owns staging
//! paths and commits a validated result through its existing Domain/Room turn.
use anyhow::{bail, Result};
use piik_channel_core::{
    attachment::AttachmentHash,
    backup::{
        CopyHistoryImport, DomainMetadata, HistoryImport, Metadata, RetainedFile, RoomMetadata, StoredUser, RECORD_BYTES,
    },
    storage::StoreResult,
    wire::Command,
    AttachmentDescriptor, RoomBackup,
};
use serde::{de::DeserializeOwned, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{BufRead, BufReader, Read, Seek, Write},
    path::{Path, PathBuf},
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

const MANIFEST: &str = "manifest.json";
const HISTORY: &str = "history.ndjson";
const SETTINGS: &str = "settings.json";
const USERS: &str = "users.ndjson";

/// The SQLite handle closes before its disposable directory is removed, even
/// when an HTTP caller disappears while the owning actor consumes the snapshot.
pub struct RoomSnapshot {
    pub room: RoomBackup,
    pub directory: tempfile::TempDir,
}

pub enum StagedBackup {
    Domain(DomainMetadata),
    Room {
        snapshot: RoomBackup,
        /// One verified file per digest. Message identities remain in metadata.
        content: BTreeMap<String, PathBuf>,
    },
}

/// STORE keeps Piik's native and Browser writers interoperable without a
/// compression engine. The output can be a file or a bounded HTTP stream.
pub fn write_domain(metadata: &DomainMetadata, output: impl Write) -> Result<()> {
    let manifest = metadata.archive_metadata().map_err(anyhow::Error::msg)?;
    let mut zip = ZipWriter::new_stream(output);
    zip.start_file(MANIFEST, options())?;
    zip.write_all(&record(&Metadata::Domain(manifest))?)?;
    zip.start_file(USERS, options().large_file(true))?;
    for user in metadata.users() {
        zip.write_all(&record(user)?)?;
        zip.write_all(b"\n")?;
    }
    zip.finish()?;
    Ok(())
}

/// Inventory comes from readable retained copies, never from descriptions alone.
/// The opener is called once per digest; its bytes must match the confirmed row.
pub fn write_room<R: Read>(
    snapshot: &RoomBackup,
    inventory: &[RetainedFile],
    output: impl Write,
    mut open: impl FnMut(&RetainedFile) -> Result<R>,
) -> Result<()> {
    let mut metadata = snapshot.metadata().clone();
    metadata.retained_files = inventory.to_vec();
    let mut import = HistoryImport::new(&metadata).map_err(anyhow::Error::msg)?;
    let mut zip = ZipWriter::new_stream(output);
    zip.start_file(MANIFEST, options())?;
    zip.write_all(&record(&Metadata::Room(metadata))?)?;
    zip.start_file(HISTORY, options().large_file(true))?;
    snapshot
        .for_each_row(|row| {
            import.accept(&row)?;
            zip.write_all(&record(&row).map_err(anyhow::Error::into_boxed_dyn_error)?)?;
            zip.write_all(b"\n")?;
            Ok(())
        })
        .map_err(anyhow::Error::from_boxed)?;
    import.finish().map_err(anyhow::Error::msg)?;
    let mut written = BTreeSet::new();
    for file in inventory {
        let hash = file.attachment.sha256.to_ascii_lowercase();
        if written.insert(hash.clone()) {
            zip.start_file(format!("content/{hash}"), options())?;
            copy_verified(open(file)?, &mut zip, &file.attachment)?;
        }
    }
    zip.finish()?;
    Ok(())
}

/// Read into an empty caller-owned directory. An error leaves only disposable
/// staging files; no live writer or authority is touched here.
pub fn stage(input: impl Read + Seek, directory: &Path) -> Result<StagedBackup> {
    stage_archive(input, directory, false)
}

pub fn stage_hosted_room(input: impl Read + Seek, directory: &Path) -> Result<StagedBackup> {
    stage_archive(input, directory, true)
}

fn stage_archive(
    input: impl Read + Seek,
    directory: &Path,
    hosted_room: bool,
) -> Result<StagedBackup> {
    let (mut zip, metadata) = read_archive(input, false)?;
    if hosted_room {
        match &metadata {
            Metadata::Room(room) if room.retained_files.is_empty() => {}
            Metadata::Room(_) => bail!("invalid_backup_entries"),
            _ => bail!("expected_room_backup"),
        }
    }
    match metadata {
        Metadata::RoomCopy(_) => bail!("expected_room_backup"),
        Metadata::Domain(domain) => {
            let users = records::<StoredUser>(BufReader::new(zip.by_name(USERS)?))
                .collect::<StoreResult<Vec<_>>>()
                .map_err(anyhow::Error::from_boxed)?;
            Ok(StagedBackup::Domain(
                domain.into_metadata(users).map_err(anyhow::Error::msg)?,
            ))
        }
        Metadata::Room(room) => {
            let history = BufReader::new(zip.by_name(HISTORY)?);
            let snapshot = RoomBackup::stage(
                &directory.join("room.sqlite"),
                room.clone(),
                records(history),
            )
            .map_err(anyhow::Error::from_boxed)?;
            let mut content = BTreeMap::new();
            for file in &room.retained_files {
                let hash = file.attachment.sha256.to_ascii_lowercase();
                if !content.contains_key(&hash) {
                    let path = directory.join(&hash);
                    let output = File::options().write(true).create_new(true).open(&path)?;
                    copy_verified(
                        zip.by_name(&format!("content/{hash}"))?,
                        output,
                        &file.attachment,
                    )?;
                    content.insert(hash, path);
                }
            }
            Ok(StagedBackup::Room { snapshot, content })
        }
    }
}

pub struct RoomCopySubmission<R> {
    zip: ZipArchive<R>,
    import: CopyHistoryImport,
}

impl<R: Read + Seek> RoomCopySubmission<R> {
    /// Stage the opened history under the new room's server-owned authority.
    pub fn stage(mut self, directory: &Path, destination: RoomMetadata) -> Result<RoomBackup> {
        let history = BufReader::new(self.zip.by_name(HISTORY)?);
        let rows = records(history).map(|row| Ok(self.import.accept(row?)?));
        let snapshot = RoomBackup::stage(&directory.join("room.sqlite"), destination, rows)
            .map_err(anyhow::Error::from_boxed)?;
        self.import.finish().map_err(anyhow::Error::msg)?;
        Ok(snapshot)
    }
}

pub fn open_room_copy<R: Read + Seek>(input: R) -> Result<(Command, RoomCopySubmission<R>)> {
    let (mut zip, metadata) = read_archive(input, true)?;
    let Metadata::RoomCopy(copy) = metadata else {
        bail!("expected_room_copy");
    };
    if !copy.retained_files.is_empty() {
        bail!("invalid_backup_entries");
    }
    let settings = serde_json::from_slice(&read_record(zip.by_name(SETTINGS)?)?)?;
    if !matches!(settings, Command::CreateRoom { .. }) {
        bail!("expected_create_room");
    }
    let import = CopyHistoryImport::new(copy).map_err(anyhow::Error::msg)?;
    Ok((settings, RoomCopySubmission { zip, import }))
}

fn read_archive<R: Read + Seek>(input: R, copy_submission: bool) -> Result<(ZipArchive<R>, Metadata)> {
    let mut zip = ZipArchive::new(input)?;
    if zip.has_duplicate_names() {
        bail!("invalid_backup_entries");
    }
    let metadata: Metadata = serde_json::from_slice(&read_record(zip.by_name(MANIFEST)?)?)?;
    metadata.validate().map_err(anyhow::Error::msg)?;
    let mut expected = BTreeSet::from([MANIFEST.to_owned()]);
    if copy_submission {
        expected.insert(SETTINGS.into());
    }
    if matches!(metadata, Metadata::RoomCopy(_)) {
        expected.insert(HISTORY.into());
    }
    if matches!(metadata, Metadata::Domain(_)) {
        expected.insert(USERS.into());
    }
    if let Metadata::Room(room) = &metadata {
        expected.insert(HISTORY.into());
        for file in &room.retained_files {
            expected.insert(format!(
                "content/{}",
                file.attachment.sha256.to_ascii_lowercase()
            ));
        }
    }
    if zip.len() != expected.len()
        || zip
            .file_names()
            .any(|name| name.map_or(true, |name| !expected.contains(name.as_ref())))
    {
        bail!("invalid_backup_entries");
    }
    for index in 0..zip.len() {
        let entry = zip.by_index(index)?;
        if !entry.is_file() || entry.compression() != CompressionMethod::Stored {
            bail!("unsupported_backup_entry");
        }
    }
    Ok((zip, metadata))
}

fn options() -> SimpleFileOptions {
    SimpleFileOptions::default().compression_method(CompressionMethod::Stored)
}

fn record(value: &impl Serialize) -> Result<Vec<u8>> {
    let bytes = serde_json::to_vec(value)?;
    if bytes.len() > RECORD_BYTES {
        bail!("backup_record_too_large");
    }
    Ok(bytes)
}

fn read_record(input: impl Read) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    input
        .take(RECORD_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > RECORD_BYTES {
        bail!("backup_record_too_large");
    }
    Ok(bytes)
}

fn records<T: DeserializeOwned>(mut input: impl BufRead) -> impl Iterator<Item = StoreResult<T>> {
    std::iter::from_fn(move || {
        let mut line = Vec::new();
        let result = input
            .by_ref()
            .take(RECORD_BYTES as u64 + 2)
            .read_until(b'\n', &mut line);
        match result {
            Ok(0) => None,
            Err(error) => Some(Err(error.into())),
            Ok(_) => {
                if line.last() == Some(&b'\n') {
                    line.pop();
                }
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                Some(if line.len() > RECORD_BYTES {
                    Err("backup_record_too_large".into())
                } else {
                    serde_json::from_slice(&line).map_err(Into::into)
                })
            }
        }
    })
}

fn copy_verified(
    mut input: impl Read,
    mut output: impl Write,
    descriptor: &AttachmentDescriptor,
) -> Result<()> {
    let mut hash = AttachmentHash::default();
    let mut size = 0;
    let mut buffer = [0; 8192];
    loop {
        let read = input.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        size += read as u64;
        if size > descriptor.size {
            bail!("backup_content_mismatch");
        }
        hash.update(&buffer[..read]);
        output.write_all(&buffer[..read])?;
    }
    if size != descriptor.size || !hash.finish().eq_ignore_ascii_case(&descriptor.sha256) {
        bail!("backup_content_mismatch");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use piik_channel_core::{
        attachment::sha256_hex,
        backup::{HistoryRow, OwnCredential, RoomMetadata},
        history::{MessageReactions, StoredMessage},
        wire::{ChatMessage, RoomAccess},
        Authority, RoomState,
    };
    use std::io::Cursor;
    use uuid::Uuid;

    fn room() -> (RoomMetadata, Vec<HistoryRow>, Vec<RetainedFile>) {
        let owner = Uuid::new_v4();
        let attachment = AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "retained.bin".into(),
            size: 3,
            media_type: "application/octet-stream".into(),
            sha256: sha256_hex(b"abc"),
        };
        let original_image = AttachmentDescriptor {
            id: Uuid::new_v4(),
            name: "original.png".into(),
            size: 1_000_000,
            media_type: "image/png".into(),
            sha256: "a".repeat(64),
        };
        let rows = (1..=55)
            .map(|seq| HistoryRow::Message(piik_channel_core::backup::LiveHistoryRow {
                nonce: format!("retry-{seq}"),
                message: StoredMessage {
                    message: ChatMessage {
                        edited_at: None,
                        mentions: vec![],
                        reply: None,
                        inline_images: if seq == 2 {
                            BTreeMap::from([(
                                original_image.id,
                                piik_channel_core::attachment::ImageRendition {
                                    data: "UklGRmFiY2RXRUJQcHJldmlldw==".into(),
                                    media_type: "image/webp".into(),
                                    original: false,
                                    width: 1024,
                                    height: 768,
                                },
                            )])
                        } else {
                            Default::default()
                        },
                        seq,
                        id: Uuid::new_v4(),
                        user_id: owner,
                        archived_author_name: (seq == 1).then(|| "Archived author".into()),
                        text: format!("Message {seq}"),
                        time: seq,
                        attachments: if seq == 1 || seq == 55 {
                            vec![attachment.clone()]
                        } else if seq == 2 {
                            vec![original_image.clone()]
                        } else {
                            vec![]
                        },
                    },
                    reactions: MessageReactions {
                        revision: 1,
                        counts: BTreeMap::from([("wave".into(), 1)]),
                    },
                },
            }))
            .collect();
        let inventory = [1, 55]
            .into_iter()
            .map(|message_seq| RetainedFile {
                message_seq,
                attachment: attachment.clone(),
            })
            .collect();
        let metadata = RoomMetadata {
            version: RoomMetadata::VERSION,
            domain_id: Uuid::new_v4(),
            policy: RoomState::new(
                "living".into(),
                "Living".into(),
                Default::default(),
                owner,
                RoomAccess::Private,
                false,
                Some("password".into()),
            )
            .unwrap(),
            own_credential: Some(OwnCredential {
                user_id: owner,
                credential: "own-credential".into(),
            }),
            retained_files: vec![],
        };
        (metadata, rows, inventory)
    }

    fn pack(entries: Vec<(&str, Vec<u8>)>) -> Vec<u8> {
        let mut bytes = vec![];
        let mut zip = ZipWriter::new_stream(&mut bytes);
        for (name, data) in entries {
            zip.start_file(name, options()).unwrap();
            zip.write_all(&data).unwrap();
        }
        zip.finish().unwrap();
        bytes
    }

    #[test]
    fn stage_copy_preserves_history_under_destination_authority() -> Result<()> {
        let (destination, rows, _) = room();
        let folder = tempfile::tempdir()?;
        let manifest = record(&Metadata::RoomCopy(piik_channel_core::backup::RoomCopyMetadata {
            version: 2,
            room_info: None,
            authors: BTreeMap::new(),
            retained_files: vec![],
        }))?;
        let settings = serde_json::json!({
            "type": "create_room",
            "room": { "id": "new-room", "name": "Copy", "icon": "couch",
                "creatorId": destination.policy.creator_id, "access": "private",
                "hidden": false, "hasPassword": true },
            "password": "synthetic", "allowServiceRelay": true
        });
        let archive = |history| pack(vec![
            (MANIFEST, manifest.clone()), (HISTORY, history),
            (SETTINGS, serde_json::to_vec(&settings).unwrap()),
        ]);
        let portable = pack(vec![(MANIFEST, manifest.clone()), (HISTORY, vec![])]);
        assert!(open_room_copy(Cursor::new(portable)).is_err());
        let wrong = pack(vec![(MANIFEST, manifest.clone()), (HISTORY, vec![]),
            (SETTINGS, br#"{"type":"leave"}"#.to_vec())]);
        assert!(open_room_copy(Cursor::new(wrong)).is_err());
        let full = pack(vec![
            (MANIFEST, record(&Metadata::Room(destination.clone()))?),
            (HISTORY, vec![]),
        ]);
        assert!(open_room_copy(Cursor::new(full)).is_err());
        let malformed = tempfile::tempdir()?;
        let invalid = archive(b"invalid".to_vec());
        assert!(open_room_copy(Cursor::new(invalid))?.1.stage(malformed.path(), destination.clone()).is_err());
        let mut history = Vec::new();
        for row in &rows {
            history.extend(record(row)?);
            history.push(b'\n');
        }
        let (settings, submission) = open_room_copy(Cursor::new(archive(history)))?;
        let Command::CreateRoom { room, password, allow_service_relay, .. } = settings else {
            panic!("expected create_room");
        };
        assert_eq!(room.name, "Copy");
        assert_eq!(password.as_deref(), Some("synthetic"));
        assert_eq!(allow_service_relay, Some(true));
        let snapshot = submission.stage(folder.path(), destination.clone())?;
        assert_eq!(snapshot.metadata().domain_id, destination.domain_id);
        let mut count = 0;
        snapshot.for_each_row(|row| {
            let (HistoryRow::Message(copy), HistoryRow::Message(source)) = (row, &rows[count]) else {
                panic!("expected message");
            };
            assert_ne!(copy.message.message.user_id, source.message.message.user_id);
            assert_ne!(copy.nonce, source.nonce);
            assert_eq!(copy.message.message.inline_images, source.message.message.inline_images);
            count += 1;
            Ok(())
        }).map_err(anyhow::Error::from_boxed)?;
        assert_eq!(count, rows.len());
        Ok(())
    }

    #[test]
    fn named_room_archive_retains_all_rows_retry_identity_reactions_and_verified_content(
    ) -> Result<()> {
        let folder = std::env::temp_dir().join(format!("piik-room-archive-{}", Uuid::new_v4()));
        std::fs::create_dir(&folder)?;
        let (metadata, mut rows, inventory) = room();
        let deleted = piik_channel_core::backup::DeletedHistoryRow {
            seq: 56,
            retry_key: piik_channel_core::history::retry_key(metadata.policy.creator_id, "retired send"),
        };
        rows.push(piik_channel_core::backup::HistoryRow::Deleted(deleted));
        let snapshot = RoomBackup::stage(
            &folder.join("source.sqlite"),
            metadata,
            rows.iter().cloned().map(Ok),
        )
        .map_err(anyhow::Error::from_boxed)?;
        let mut bytes = vec![]; // Write-only: no seekable archive buffer is required.
        let mut opens = 0;
        write_room(&snapshot, &inventory, &mut bytes, |_| {
            opens += 1;
            Ok(Cursor::new(b"abc"))
        })?;
        assert_eq!(opens, 1, "identical content is stored once");
        let directory = folder.join("import");
        std::fs::create_dir(&directory)?;
        let rejected = stage_hosted_room(Cursor::new(&bytes), &directory);
        assert_eq!(rejected.err().unwrap().to_string(), "invalid_backup_entries");
        assert_eq!(std::fs::read_dir(&directory)?.count(), 0);
        let hosted = folder.join("hosted");
        std::fs::create_dir(&hosted)?;
        let mut history_only = vec![];
        write_room(&snapshot, &[], &mut history_only, |_| Ok(Cursor::new(b"")))?;
        assert!(matches!(stage_hosted_room(Cursor::new(history_only), &hosted)?, StagedBackup::Room { .. }));
        let StagedBackup::Room {
            snapshot: restored,
            content,
        } = stage(Cursor::new(bytes), &directory)?
        else {
            panic!("room expected");
        };
        assert_eq!(restored.metadata().policy.id, "living");
        assert_eq!(restored.metadata().retained_files, inventory);
        assert_eq!(
            restored
                .metadata()
                .own_credential
                .as_ref()
                .unwrap()
                .credential,
            "own-credential"
        );
        let mut actual = vec![];
        restored
            .for_each_row(|row| {
                actual.push(row);
                Ok(())
            })
            .map_err(anyhow::Error::from_boxed)?;
        assert_eq!(serde_json::to_value(actual)?, serde_json::to_value(rows)?);
        assert_eq!(content.len(), 1);
        assert_eq!(std::fs::read(content.values().next().unwrap())?, b"abc");

        let mut wrong = inventory.clone();
        wrong[0].attachment.name = "not the confirmed description".into();
        assert!(
            write_room(&snapshot, &wrong, Vec::new(), |_| Ok(Cursor::new(b"abc")))
                .unwrap_err()
                .to_string()
                .contains("backup_content_not_in_history")
        );
        assert!(
            write_room(&snapshot, &inventory, Vec::new(), |_| Ok(Cursor::new(
                b"abd"
            )))
            .unwrap_err()
            .to_string()
            .contains("backup_content_mismatch")
        );
        drop((snapshot, restored));
        std::fs::remove_dir_all(folder)?;
        Ok(())
    }

    #[test]
    fn archive_staging_rejects_unverified_content_and_bounds_each_record() -> Result<()> {
        let folder = std::env::temp_dir().join(format!("piik-rejected-archive-{}", Uuid::new_v4()));
        std::fs::create_dir(&folder)?;
        let (mut metadata, rows, inventory) = room();
        metadata.retained_files = inventory[..1].to_vec();
        let manifest = record(&Metadata::Room(metadata.clone()))?;
        let history = record(&rows[0])?;
        let content_name = format!("content/{}", inventory[0].attachment.sha256);
        let bytes = pack(vec![
            (MANIFEST, manifest.clone()),
            (HISTORY, history.clone()),
            (&content_name, b"abd".to_vec()),
        ]);
        assert!(stage(Cursor::new(bytes), &folder)
            .err()
            .unwrap()
            .to_string()
            .contains("backup_content_mismatch"));
        let bytes = pack(vec![
            (MANIFEST, manifest),
            (HISTORY, history),
            (&content_name, b"abc".to_vec()),
            ("../outside", vec![]),
        ]);
        assert!(stage(Cursor::new(bytes), &folder)
            .err()
            .unwrap()
            .to_string()
            .contains("invalid_backup_entries"));

        assert!(read_record(Cursor::new(vec![b' '; RECORD_BYTES + 1]))
            .unwrap_err()
            .to_string()
            .contains("backup_record_too_large"));
        assert!(
            records::<HistoryRow>(Cursor::new(vec![b' '; RECORD_BYTES + 3]))
                .next()
                .unwrap()
                .err()
                .unwrap()
                .to_string()
                .contains("backup_record_too_large")
        );
        assert!(record(&"x".repeat(RECORD_BYTES))
            .unwrap_err()
            .to_string()
            .contains("backup_record_too_large"));
        let mut import = HistoryImport::new(&metadata).unwrap();
        import.accept(&rows[1]).unwrap();
        assert_eq!(import.accept(&rows[0]), Err("invalid_backup_history_order"));
        assert_eq!(import.finish(), Err("backup_content_not_in_history"));
        let missing = folder.join("missing.sqlite");
        assert!(RoomBackup::stage(&missing, metadata.clone(), std::iter::empty()).is_err());
        assert!(piik_channel_core::storage::Storage::open(&missing)
            .map_err(anyhow::Error::from_boxed)?
            .load()
            .map_err(anyhow::Error::from_boxed)?
            .is_none());
        metadata
            .retained_files
            .push(metadata.retained_files[0].clone());
        assert_eq!(metadata.validate(), Err("invalid_backup_content"));
        metadata.retained_files[1].message_seq = 55;
        metadata.retained_files[1].attachment.size += 1;
        assert_eq!(metadata.validate(), Err("invalid_backup_content"));
        std::fs::remove_dir_all(folder)?;
        Ok(())
    }

    #[test]
    fn domain_archive_contains_only_its_own_authority() -> Result<()> {
        use base64::Engine;
        use piik_channel_core::{wire::{Event, Request}, PRODUCT_VERSION};
        let mut authority = Authority::new("owner".into(), vec![]).unwrap();
        let mut png = base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==")?;
        png.resize(
            (piik_channel_core::wire::IDENTITY_IMAGE_URL_BYTES - "data:image/png;base64,".len())
                / 4
                * 3,
            0,
        );
        let avatar = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        );
        let mut identities = Vec::new();
        for index in 0..200 {
            let connection = Uuid::new_v4();
            let request = serde_json::json!({"type":"join","major":PRODUCT_VERSION.major,"minor":PRODUCT_VERSION.minor,"canUsePeerTransport":false,"name":format!("Friend {index}"),"ownerKey":(index==0).then_some("owner"),"signingKey":vec![1;32]});
            let effects =
                authority.handle(connection, Request::parse(&request.to_string()).unwrap(), 0);
            let (credential, _) = effects
                .events
                .into_iter()
                .find_map(|(_, event)| match event {
                    Event::Welcome {
                        credential,
                        self_profile,
                        ..
                    } => Some((credential, self_profile)),
                    _ => None,
                })
                .unwrap();
            let update = serde_json::json!({"type":"set_profile","name":format!("Friend {index}"),"avatar":avatar});
            let updated =
                authority.handle(connection, Request::parse(&update.to_string()).unwrap(), 0);
            assert!(!updated
                .events
                .iter()
                .any(|(_, event)| matches!(event, Event::Error { .. })));
            let profile = authority
                .user_for_credential(&credential)
                .unwrap()
                .profile();
            identities.push((credential, profile));
            authority.handle(
                connection,
                Request::parse(r#"{"type":"leave"}"#).unwrap(),
                0,
            );
        }
        let metadata = authority.export_backup();
        assert!(serde_json::to_vec(&metadata)?.len() > RECORD_BYTES);
        let mut bytes = vec![];
        write_domain(&metadata, &mut bytes)?;
        let archive_bytes = bytes.len();
        let mut inspect = ZipArchive::new(Cursor::new(&bytes))?;
        assert!(inspect.by_name(MANIFEST)?.size() < RECORD_BYTES as u64);
        assert!(inspect.by_name(USERS)?.size() > RECORD_BYTES as u64);
        drop(inspect);
        let StagedBackup::Domain(restored) = stage(Cursor::new(bytes), Path::new("unused"))? else {
            panic!("domain expected");
        };
        assert_eq!(
            serde_json::to_value(&restored)?,
            serde_json::to_value(&metadata)?
        );
        let reopened = restored.into_authority(vec![]).unwrap();
        for (credential, expected) in identities {
            let actual = reopened.user_for_credential(&credential).unwrap().profile();
            assert_eq!(
                serde_json::to_value(actual)?,
                serde_json::to_value(expected)?
            );
        }
        let manifest = record(&Metadata::Domain(metadata.archive_metadata().unwrap()))?;
        let owner = metadata
            .users()
            .iter()
            .find(|user| {
                user.id
                    == metadata
                        .clone()
                        .into_authority(vec![])
                        .unwrap()
                        .identity()
                        .1
            })
            .unwrap();
        let line = record(owner)?;
        for rows in [
            b"{}\n".to_vec(),
            [line.as_slice(), b"\n", line.as_slice(), b"\n"].concat(),
            Vec::new(),
        ] {
            assert!(stage(
                Cursor::new(pack(vec![(MANIFEST, manifest.clone()), (USERS, rows)])),
                Path::new("unused")
            )
            .is_err());
        }
        let old = serde_json::to_value(&metadata)?;
        let mut old = old.as_object().unwrap().clone();
        old.insert("kind".into(), "domain".into());
        assert!(stage(
            Cursor::new(pack(vec![(MANIFEST, serde_json::to_vec(&old)?)])),
            Path::new("unused")
        )
        .is_err());
        eprintln!(
            "200-user domain archive: {archive_bytes} bytes; bounded manifest and streamed users"
        );
        let bytes = pack(vec![
            (
                MANIFEST,
                record(&Metadata::Domain(metadata.archive_metadata().unwrap()))?,
            ),
            (HISTORY, vec![]),
        ]);
        assert!(stage(Cursor::new(bytes), Path::new("unused"))
            .err()
            .unwrap()
            .to_string()
            .contains("invalid_backup_entries"));
        Ok(())
    }
}
