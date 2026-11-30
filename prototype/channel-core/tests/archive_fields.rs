use piik_channel_core::{backup::HistoryRow, conversation::ConversationRecord};
use serde_json::{json, Value};
use uuid::Uuid;

#[test]
fn archive_byte_budget_counts_each_digest_once() {
    use piik_channel_core::backup::{RetainedFile, RoomCopyMetadata};
    use piik_channel_core::AttachmentDescriptor;

    let attachment = AttachmentDescriptor {
        id: Uuid::new_v4(),
        name: "video.bin".into(),
        size: 129 * 1024 * 1024,
        sha256: "a".repeat(64),
        media_type: "application/octet-stream".into(),
    };
    let mut copy = RoomCopyMetadata {
        version: 2,
        room_info: None,
        authors: Default::default(),
        retained_files: [1, 2]
            .into_iter()
            .map(|message_seq| RetainedFile {
                message_seq,
                attachment: attachment.clone(),
            })
            .collect(),
    };
    copy.retained_files[1].attachment.sha256.make_ascii_uppercase();
    assert_eq!(copy.validate(), Ok(()));

    copy.retained_files[1].attachment.size += 1;
    assert_eq!(copy.validate(), Err("invalid_backup_content"));

    copy.retained_files[1].attachment.sha256 = "b".repeat(64);
    assert_eq!(copy.validate(), Err("backup_content_limit"));
}

#[test]
fn live_messages_and_archived_history_share_fields_with_different_extension_rules() {
    let user = Uuid::new_v4();
    let image = Uuid::new_v4().to_string();
    let message = json!({
        "seq": 2, "id": Uuid::new_v4(), "userId": user, "text": "@Sam", "time": 1,
        "mentions": [{"userId": user, "start": 0, "end": 4}],
        "reply": {"seq": 1, "notify": false},
        "attachments": [{"id": image, "name": "pic.gif", "size": 10,
            "sha256": "a".repeat(64), "mediaType": "image/gif"}],
        "inlineImages": {(image.clone()): {"data": "R0lGODlhZGVm", "width": 1,
            "height": 1, "mediaType": "image/gif", "original": false}}
    });
    let archive = |mut message: Value| {
        message["nonce"] = json!("example");
        message["reactions"] = json!({"revision": 0, "counts": {}});
        serde_json::from_value::<HistoryRow>(message)
    };
    archive(message.clone()).unwrap().validate().unwrap();
    let rendition = format!("/inlineImages/{image}");
    for path in ["", "/reply", "/mentions/0", "/attachments/0", &rendition] {
        let mut extended = message.clone();
        extended.pointer_mut(path).unwrap()["captionLanguage"] = json!("en");
        let event = json!({"type": "live_message", "message": extended});
        assert!(matches!(
            serde_json::from_value::<ConversationRecord>(event).unwrap(),
            ConversationRecord::LiveMessage { .. }
        ));
        assert!(archive(extended).is_err(), "{path}");
    }
}