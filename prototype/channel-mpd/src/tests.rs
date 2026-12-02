use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
fn limits() -> Limits {
    Limits {
        manifest_bytes: 1024 * 1024,
        heap_bytes: 64 * 1024 * 1024,
        stack_bytes: 1024 * 1024,
    }
}
fn base() -> Url {
    Url::parse("https://owned.invalid/root.mpd").unwrap()
}
fn bindings(tracks: &[ResolvedTrack]) -> Result<BTreeMap<String, Uuid>> {
    let mut ids = BTreeMap::new();
    for resource in tracks.iter().flat_map(ResolvedTrack::resources) {
        ids.entry(resource.url.clone()).or_insert_with(Uuid::new_v4);
    }
    Ok(ids)
}
#[test]
fn opaque_selected_resources_and_static_input_remain_source_owned() {
    let xml = include_str!("../fixtures/bbb.mpd").to_owned();
    let doc = MpdSnapshot::inspect(
        Uuid::new_v4(),
        xml.clone(),
        base(),
        limits(),
        Arc::new(|| false),
    )
    .unwrap();
    let selected: Vec<_> = doc
        .choices()
        .iter()
        .filter(|c| {
            matches!(
                c.info.label.as_str(),
                "bbb_30fps_1280x720_4000k" | "bbb_a64k"
            )
        })
        .map(|c| c.id)
        .collect();
    doc.prepare_selected(&selected, Arc::new(|| false), |tracks| {
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks.iter().map(|t| t.segments.len()).sum::<usize>(), 318);
        assert!(tracks.iter().flat_map(ResolvedTrack::resources).all(|r| !r.url.contains("8000k")));
        bindings(tracks)
    }).unwrap();
    let replacement =
        MpdSnapshot::inspect(Uuid::new_v4(), xml, base(), limits(), Arc::new(|| false)).unwrap();
    assert!(replacement
        .prepare_selected(&selected, Arc::new(|| false), bindings)
        .err()
        .unwrap()
        .to_string()
        .contains("source_changed"));
}
#[test]
fn active_cancellation_interrupts_native_parser_and_subsequent_parse_succeeds() {
    let polls = Arc::new(AtomicUsize::new(0));
    let observed = polls.clone();
    let result = MpdSnapshot::inspect(
        Uuid::new_v4(),
        include_str!("../fixtures/bbb.mpd").into(),
        base(),
        limits(),
        // Let preflight finish, then cancel at the first QuickJS interrupt poll.
        Arc::new(move || observed.fetch_add(1, Ordering::Relaxed) > 0),
    );
    assert_eq!(result.err().unwrap().to_string(), "watch_source_retired");
    assert!(
        polls.load(Ordering::Relaxed) >= 3,
        "expected preflight, an interrupt poll, and the post-drop check"
    );
    assert!(MpdSnapshot::inspect(
        Uuid::new_v4(),
        include_str!("../fixtures/envivio.mpd").into(),
        base(),
        limits(),
        Arc::new(|| false)
    )
    .is_ok());
}
#[test]
fn engine_budget_fails_closed() {
    let mut small = limits();
    small.heap_bytes = 32 * 1024;
    let result = MpdSnapshot::inspect(
        Uuid::new_v4(),
        include_str!("../fixtures/bbb.mpd").into(),
        base(),
        small,
        Arc::new(|| false),
    );
    assert!(result.is_err());
}
#[test]
fn parser_has_no_network_file_process_or_module_capability() {
    let rt = Runtime::new().unwrap();
    let ctx = Context::full(&rt).unwrap();
    ctx.with(|c| {let absent:bool=c.eval("['fetch','XMLHttpRequest','require','process','std','os'].every(k=>typeof globalThis[k]==='undefined')").unwrap();assert!(absent)});
}
#[test]
fn logical_tracks_cover_all_periods_and_serialize_selected_closure() {
    let xml = include_str!("../fixtures/clear-multiperiod.mpd").to_owned();
    let doc =
        MpdSnapshot::inspect(Uuid::new_v4(), xml, base(), limits(), Arc::new(|| false)).unwrap();
    assert_eq!(doc.choices().len(), 5);
    let ids = ["default_video1200_1_960x540", "default_audio96_2"].map(|label| {
        doc.choices()
            .iter()
            .find(|c| c.info.label == label)
            .unwrap()
            .id
    });
    let denied = doc.prepare_selected(&ids, Arc::new(|| false), |_| anyhow::bail!("watch_resource_limit"));
    assert_eq!(denied.unwrap_err().to_string(), "watch_resource_limit");
    let xml = doc.prepare_selected(&ids, Arc::new(|| false), |tracks| {
        assert_eq!(tracks.len(), 10);
        bindings(tracks)
    }).unwrap();
    assert_eq!(xml.matches("<Period ").count(), 5);
    assert_eq!(xml.matches("<Representation ").count(), 10);
    assert!(!xml.contains("default_video2000"));
    assert!(!xml.contains("https://example.com"));
    assert!(xml.contains("SegmentTimeline"));
}
#[test]
fn declared_unsupported_and_malformed_sources_have_fixed_distinct_errors() {
    let xml = include_str!("../fixtures/bbb.mpd");
    let unsupported = MpdSnapshot::inspect(
        Uuid::new_v4(),
        xml.replace("type=\"static\"", "type=\"dynamic\""),
        base(),
        limits(),
        Arc::new(|| false),
    );
    assert_eq!(
        unsupported.err().unwrap().to_string(),
        "watch_mpd_unsupported"
    );
    let malformed = MpdSnapshot::inspect(
        Uuid::new_v4(),
        "<not-mpd>private-query-token".into(),
        base(),
        limits(),
        Arc::new(|| false),
    );
    assert_eq!(malformed.err().unwrap().to_string(), "watch_mpd_invalid");
}

#[test]
fn static_mpd_without_a_complete_track_is_unsupported() {
    let result = MpdSnapshot::inspect(
        Uuid::new_v4(),
        include_str!("../fixtures/no-whole-track.mpd").into(),
        base(),
        limits(),
        Arc::new(|| false),
    );
    assert_eq!(result.err().unwrap().to_string(), "watch_mpd_unsupported");
}

#[test]
fn viewer_manifest_projects_playback_metadata() {
    let fixture = include_str!("../fixtures/clear-multiperiod.mpd");
    let serialize = |extra: &str| {
        let xml = fixture.replacen("<Period ", &format!("{extra}<Period "), 1);
        assert_ne!(xml, fixture);
        let doc = MpdSnapshot::inspect(Uuid::new_v4(), xml, base(), limits(), Arc::new(|| false))?;
        let ids = [doc.choices()[0].id];
        doc.prepare_selected(&ids, Arc::new(|| false), bindings)
    };
    let output = serialize(r#"<!--fixture-note--><ProgramInformation><Title>fixture-title</Title></ProgramInformation><EventStream schemeIdUri="urn:fixture:event"/><ext:Annotation xmlns:ext="urn:fixture:ext">fixture-extension</ext:Annotation>"#).unwrap();
    for marker in [
        "fixture-note",
        "fixture-title",
        "urn:fixture:event",
        "fixture-extension",
    ] {
        assert!(!output.contains(marker));
    }
    assert_eq!(serialize(r#"<EssentialProperty schemeIdUri="urn:fixture:unsupported"/>"#).unwrap_err().to_string(),
        "watch_mpd_unsupported");
}
