use piik_native::{
    capture::VideoCodec,
    input::SourceView,
    peer::{PreparationAttempt, SourceAudioState, UnsupportedVideoFormat},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ControlEvent {
    TemporaryAddress {
        address: Option<Value>,
    },
    NativeEndpoint {
        session_id: Option<Uuid>,
    },
    PageCandidates(CandidateCatalog),
    PageSelectionLost {
        page_id: Uuid,
        candidate_id: Uuid,
    },
    PageSample {
        page_id: Uuid,
        candidate_id: Uuid,
        event: MediaEvent,
    },
    PageBlocked {
        page_id: Uuid,
        candidate_id: Uuid,
    },
    PageMediaChanged {
        page_id: Uuid,
    },
    PageShareRequested {
        page_id: Uuid,
    },
    PageClosed {
        page_id: Uuid,
    },
    ExternalInputState {
        publication_id: Uuid,
        #[serde(flatten)]
        state: ExternalState,
        #[serde(flatten)]
        failure: Option<ExternalFailure>,
    },
    PickerReady {
        request_id: String,
        capture_id: Uuid,
    },
    InputState {
        publication_id: Uuid,
        state: SourceView,
    },
    CaptureAudioState {
        publication_id: Uuid,
        state: SourceAudioState,
    },
    CaptureAudioFailed {
        publication_id: Uuid,
    },
    CaptureOverload {
        publication_id: Uuid,
        overloaded: bool,
    },
    CaptureRebound {
        previous_publication_id: Uuid,
        publication_id: Uuid,
        capture_id: Uuid,
        session_id: Uuid,
        room_id: String,
    },
    CaptureEnded {
        publication_id: Uuid,
        capture_id: Uuid,
        failed: bool,
    },
    NativePreparation {
        attempts: Vec<PreparationAttempt>,
    },
    RelayCapacity(piik_native::session::RelayCapacityState),
    VoiceShortcut {
        action: Action,
        activated_at_ms: u64,
    },
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum ExternalState {
    Waiting,
    Prepared(ExternalSource),
    Live(ExternalSource),
    Closed,
    Error,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSource {
    pub(super) capture_id: Uuid,
    pub(super) session_id: Uuid,
    pub(super) codec: VideoCodec,
}

#[derive(Serialize)]
#[serde(tag = "error", rename_all = "snake_case")]
pub enum ExternalFailure {
    RoomUnavailable,
    ExternalInputFailed,
    ExternalVideoOfferUnsupported,
    ExternalVideoFormatUnsupported {
        #[serde(
            rename = "unsupportedVideoFormat",
            skip_serializing_if = "Option::is_none"
        )]
        format: Option<UnsupportedVideoFormat>,
    },
}

#[derive(Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateCatalog {
    pub page_id: Uuid,
    pub url: String,
    pub candidates: Vec<CandidateDescription>,
}

#[derive(Clone, PartialEq, Serialize)]
pub struct CandidateDescription {
    pub id: Uuid,
    #[serde(rename = "pageURL")]
    pub page_url: Option<String>,
    pub title: String,
    pub url: Option<String>,
    pub duration: Option<f64>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaEvent {
    Emptied,
    Loadedmetadata,
    Loadeddata,
    Play,
    Playing,
    Pause,
    Seeked,
    Ratechange,
    Volumechange,
    Ended,
    Waiting,
    Error,
}

impl ControlEvent {
    pub(crate) fn into_value(self) -> Value {
        serde_json::to_value(self).expect("control event serializes to JSON")
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    ToggleMicrophone,
    ToggleListening,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_events_match_wire_text() {
        use crate::app::captures::capture_end_event;
        use piik_native::{input::Mode, peer::SourceMicrophoneSettings};

        let publication_id = Uuid::from_u128(1);
        let capture_id = Uuid::from_u128(2);
        let input = |stop_shortcut_label| ControlEvent::InputState {
            publication_id,
            state: SourceView {
                mode: Mode::Off,
                platform: "windows",
                requests: vec![],
                gamepad: None,
                simultaneous: false,
                can_set_stop_shortcut: true,
                stop_shortcut: None,
                stop_shortcut_label,
            },
        };
        let identity = Some((capture_id, Uuid::from_u128(3)));
        let external = |active, prepared, closed, error, format| {
            crate::app::external_input_event(
                publication_id,
                active,
                prepared,
                closed,
                error,
                format,
            )
        };
        let format = Some(UnsupportedVideoFormat {
            codec: "h264",
            profile_idc: 110,
            constraint_flags: 0,
            level_idc: 52,
        });
        let page_id = Uuid::from_u128(1);
        let candidate_id = Uuid::from_u128(2);
        let catalog = |page_url, url, duration| {
            ControlEvent::PageCandidates(CandidateCatalog {
                page_id,
                url: "https://site.test/open".into(),
                candidates: vec![CandidateDescription {
                    id: candidate_id,
                    title: "Video".into(),
                    page_url,
                    url,
                    duration,
                }],
            })
        };
        for (event, expected) in [
            (
                ControlEvent::NativePreparation { attempts: vec![] },
                r#"{"attempts":[],"type":"native_preparation"}"#,
            ),
            (
                ControlEvent::RelayCapacity(piik_native::session::RelayCapacityState {
                    session_id: publication_id,
                    relay_override: Some(1),
                    seq: 2,
                    min_valid_seq: 1,
                    retained: Some([(publication_id, piik_core::forwarding::ForwardingKind::Voice, capture_id)].into()),
                }),
                r#"{"minValidSeq":1,"relayOverride":1,"retained":[["00000000-0000-0000-0000-000000000001","voice","00000000-0000-0000-0000-000000000002"]],"seq":2,"sessionId":"00000000-0000-0000-0000-000000000001","type":"relay_capacity"}"#,
            ),
            (
                ControlEvent::VoiceShortcut {
                    action: Action::ToggleMicrophone,
                    activated_at_ms: 123,
                },
                r#"{"action":"toggle_microphone","activatedAtMs":123,"type":"voice_shortcut"}"#,
            ),
            (
                ControlEvent::VoiceShortcut {
                    action: Action::ToggleListening,
                    activated_at_ms: 456,
                },
                r#"{"action":"toggle_listening","activatedAtMs":456,"type":"voice_shortcut"}"#,
            ),
            (
                ControlEvent::PickerReady {
                    request_id: "pick".into(),
                    capture_id,
                },
                r#"{"captureId":"00000000-0000-0000-0000-000000000002","requestId":"pick","type":"picker_ready"}"#,
            ),
            (
                input(None),
                r#"{"publicationId":"00000000-0000-0000-0000-000000000001","state":{"canSetStopShortcut":true,"mode":"off","platform":"windows","requests":[],"simultaneous":false},"type":"input_state"}"#,
            ),
            (
                input(Some(None)),
                r#"{"publicationId":"00000000-0000-0000-0000-000000000001","state":{"canSetStopShortcut":true,"mode":"off","platform":"windows","requests":[],"simultaneous":false,"stopShortcutLabel":null},"type":"input_state"}"#,
            ),
            (
                input(Some(Some("F1".into()))),
                r#"{"publicationId":"00000000-0000-0000-0000-000000000001","state":{"canSetStopShortcut":true,"mode":"off","platform":"windows","requests":[],"simultaneous":false,"stopShortcutLabel":"F1"},"type":"input_state"}"#,
            ),
            (
                ControlEvent::CaptureAudioState {
                    publication_id,
                    state: SourceAudioState {
                        source_audio: true,
                        microphone: SourceMicrophoneSettings {
                            enabled: true,
                            device_id: "mic".into(),
                            volume: 0.5,
                        },
                    },
                },
                r#"{"publicationId":"00000000-0000-0000-0000-000000000001","state":{"microphone":{"deviceId":"mic","enabled":true,"volume":0.5},"sourceAudio":true},"type":"capture_audio_state"}"#,
            ),
            (
                ControlEvent::CaptureAudioFailed { publication_id },
                r#"{"publicationId":"00000000-0000-0000-0000-000000000001","type":"capture_audio_failed"}"#,
            ),
            (
                ControlEvent::CaptureOverload {
                    publication_id,
                    overloaded: true,
                },
                r#"{"overloaded":true,"publicationId":"00000000-0000-0000-0000-000000000001","type":"capture_overload"}"#,
            ),
            (
                ControlEvent::CaptureRebound {
                    previous_publication_id: Uuid::from_u128(4),
                    publication_id,
                    capture_id,
                    session_id: Uuid::from_u128(3),
                    room_id: "room".into(),
                },
                r#"{"captureId":"00000000-0000-0000-0000-000000000002","previousPublicationId":"00000000-0000-0000-0000-000000000004","publicationId":"00000000-0000-0000-0000-000000000001","roomId":"room","sessionId":"00000000-0000-0000-0000-000000000003","type":"capture_rebound"}"#,
            ),
            (
                capture_end_event(publication_id, capture_id, None),
                r#"{"captureId":"00000000-0000-0000-0000-000000000002","failed":false,"publicationId":"00000000-0000-0000-0000-000000000001","type":"capture_ended"}"#,
            ),
            (
                capture_end_event(publication_id, capture_id, Some(Ok(()))),
                r#"{"captureId":"00000000-0000-0000-0000-000000000002","failed":false,"publicationId":"00000000-0000-0000-0000-000000000001","type":"capture_ended"}"#,
            ),
            (
                capture_end_event(publication_id, capture_id, Some(Err("ended".into()))),
                r#"{"captureId":"00000000-0000-0000-0000-000000000002","failed":true,"publicationId":"00000000-0000-0000-0000-000000000001","type":"capture_ended"}"#,
            ),
            (
                external(None, None, false, None, None),
                r#"{"publicationId":"00000000-0000-0000-0000-000000000001","state":"waiting","type":"external_input_state"}"#,
            ),
            (
                external(identity, identity, true, None, None),
                r#"{"publicationId":"00000000-0000-0000-0000-000000000001","state":"closed","type":"external_input_state"}"#,
            ),
            (
                external(None, identity, false, None, None),
                r#"{"captureId":"00000000-0000-0000-0000-000000000002","codec":"h264","publicationId":"00000000-0000-0000-0000-000000000001","sessionId":"00000000-0000-0000-0000-000000000003","state":"prepared","type":"external_input_state"}"#,
            ),
            (
                external(identity, None, false, None, None),
                r#"{"captureId":"00000000-0000-0000-0000-000000000002","codec":"h264","publicationId":"00000000-0000-0000-0000-000000000001","sessionId":"00000000-0000-0000-0000-000000000003","state":"live","type":"external_input_state"}"#,
            ),
            (
                external(None, None, true, Some("room_unavailable"), None),
                r#"{"error":"room_unavailable","publicationId":"00000000-0000-0000-0000-000000000001","state":"closed","type":"external_input_state"}"#,
            ),
            (
                external(
                    None,
                    None,
                    false,
                    Some("external_video_offer_unsupported"),
                    None,
                ),
                r#"{"error":"external_video_offer_unsupported","publicationId":"00000000-0000-0000-0000-000000000001","state":"error","type":"external_input_state"}"#,
            ),
            (
                external(None, None, false, Some("decoder detail"), format),
                r#"{"error":"external_input_failed","publicationId":"00000000-0000-0000-0000-000000000001","state":"error","type":"external_input_state"}"#,
            ),
            (
                external(
                    None,
                    None,
                    false,
                    Some("external_video_format_unsupported"),
                    None,
                ),
                r#"{"error":"external_video_format_unsupported","publicationId":"00000000-0000-0000-0000-000000000001","state":"error","type":"external_input_state"}"#,
            ),
            (
                external(
                    identity,
                    None,
                    false,
                    Some("external_video_format_unsupported"),
                    format,
                ),
                r#"{"captureId":"00000000-0000-0000-0000-000000000002","codec":"h264","error":"external_video_format_unsupported","publicationId":"00000000-0000-0000-0000-000000000001","sessionId":"00000000-0000-0000-0000-000000000003","state":"live","type":"external_input_state","unsupportedVideoFormat":{"codec":"h264","constraintFlags":0,"levelIdc":52,"profileIdc":110}}"#,
            ),
            (
                ControlEvent::PageMediaChanged { page_id },
                r#"{"pageId":"00000000-0000-0000-0000-000000000001","type":"page_media_changed"}"#,
            ),
            (
                ControlEvent::PageSelectionLost {
                    page_id,
                    candidate_id,
                },
                r#"{"candidateId":"00000000-0000-0000-0000-000000000002","pageId":"00000000-0000-0000-0000-000000000001","type":"page_selection_lost"}"#,
            ),
            (
                ControlEvent::PageSample {
                    page_id,
                    candidate_id,
                    event: MediaEvent::Loadedmetadata,
                },
                r#"{"candidateId":"00000000-0000-0000-0000-000000000002","event":"loadedmetadata","pageId":"00000000-0000-0000-0000-000000000001","type":"page_sample"}"#,
            ),
            (
                ControlEvent::PageShareRequested { page_id },
                r#"{"pageId":"00000000-0000-0000-0000-000000000001","type":"page_share_requested"}"#,
            ),
            (
                ControlEvent::PageClosed { page_id },
                r#"{"pageId":"00000000-0000-0000-0000-000000000001","type":"page_closed"}"#,
            ),
            (
                ControlEvent::PageBlocked {
                    page_id,
                    candidate_id,
                },
                r#"{"candidateId":"00000000-0000-0000-0000-000000000002","pageId":"00000000-0000-0000-0000-000000000001","type":"page_blocked"}"#,
            ),
            (
                catalog(None, None, None),
                r#"{"candidates":[{"duration":null,"id":"00000000-0000-0000-0000-000000000002","pageURL":null,"title":"Video","url":null}],"pageId":"00000000-0000-0000-0000-000000000001","type":"page_candidates","url":"https://site.test/open"}"#,
            ),
            (
                catalog(
                    Some("https://site.test/view".into()),
                    Some("https://site.test/video".into()),
                    Some(30.5),
                ),
                r#"{"candidates":[{"duration":30.5,"id":"00000000-0000-0000-0000-000000000002","pageURL":"https://site.test/view","title":"Video","url":"https://site.test/video"}],"pageId":"00000000-0000-0000-0000-000000000001","type":"page_candidates","url":"https://site.test/open"}"#,
            ),
        ] {
            assert_eq!(event.into_value().to_string(), expected);
        }
    }
}
