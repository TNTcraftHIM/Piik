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
fn bindings(tracks: &[ResolvedTrack]) -> Result<(BTreeMap<String, Uuid>, ())> {
    let mut ids = BTreeMap::new();
    for resource in tracks.iter().flat_map(ResolvedTrack::resources) {
        ids.entry(resource.url.clone()).or_insert_with(Uuid::new_v4);
    }
    Ok((ids, ()))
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
    doc.project_selected(&selected, Arc::new(|| false), |tracks| {
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks.iter().map(|t| t.segments.len()).sum::<usize>(), 318);
        assert!(tracks.iter().flat_map(ResolvedTrack::resources).all(|r| !r.url.contains("8000k")));
        bindings(tracks)
    }).unwrap();
    let replacement =
        MpdSnapshot::inspect(Uuid::new_v4(), xml, base(), limits(), Arc::new(|| false)).unwrap();
    assert!(replacement
        .project_selected(&selected, Arc::new(|| false), bindings)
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
    let denied = doc.project_selected::<()>(&ids, Arc::new(|| false), |_| anyhow::bail!("watch_resource_limit"));
    assert_eq!(denied.unwrap_err().to_string(), "watch_resource_limit");
    let (_, xml) = doc.project_selected(&ids, Arc::new(|| false), |tracks| {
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
        doc.project_selected(&ids, Arc::new(|| false), bindings)
    };
    let (_, output) = serialize(r#"<!--fixture-note--><ProgramInformation><Title>fixture-title</Title></ProgramInformation><EventStream schemeIdUri="urn:fixture:event"/><ext:Annotation xmlns:ext="urn:fixture:ext">fixture-extension</ext:Annotation>"#).unwrap();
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

#[test]
fn automatic_tracks_keep_equivalent_representations_in_every_period() -> Result<()> {
    let doc = MpdSnapshot::inspect(
        Uuid::new_v4(),
        include_str!("../fixtures/auto-alternatives.mpd").into(),
        base(),
        limits(),
        Arc::new(|| false),
    )?;
    let id = |label: &str| doc.choices().iter().find(|c| c.info.label == label).unwrap().id;
    let video = id("avc");
    let audio = id("aac");
    let selected = doc.select_tracks(video, Some(audio), true)?;
    let pictures = [video, id("av1"), id("grows"), id("unknown"), id("wide"), id("hd")];
    assert_eq!(selected, [&pictures[..], &[audio, id("opus")]].concat());
    let (_, manifest) = doc.project_selected(&selected, Arc::new(|| false), bindings)?;
    assert_eq!(manifest.matches("<Representation ").count(), selected.len() * 2);
    assert!(manifest.contains("av01.0.08M.08") && manifest.contains("opus"));
    assert_eq!(doc.select_tracks(video, Some(audio), false)?, [video, audio]);
    assert_eq!(doc.select_tracks(video, None, false)?, [video]);
    assert_eq!(doc.select_tracks(video, None, true)?, pictures);
    Ok(())
}

#[test]
fn video_language_must_agree_across_periods() -> Result<()> {
    let xml = include_str!("../fixtures/auto-alternatives.mpd");
    let video = r#"mimeType="video/mp4""#;
    let tagged = xml.replace(video, r#"mimeType="video/mp4" lang="und""#);
    let inspect = |xml| MpdSnapshot::inspect(Uuid::new_v4(), xml, base(), limits(), Arc::new(|| false));
    let doc = inspect(tagged.clone())?;
    let avc = doc.choices().iter().find(|c| c.info.label == "avc").unwrap();
    assert_eq!(avc.info.language, "und");
    let selected = doc.select_tracks(avc.id, None, true)?;
    assert_eq!(selected.len(), 6);
    let (_, manifest) = doc.project_selected(&[avc.id], Arc::new(|| false), bindings)?;
    assert_eq!(manifest.matches(r#"lang="und""#).count(), 2);

    let switched = inspect(tagged.replacen(r#"lang="und""#, r#"lang="fr""#, 1))?;
    assert!(!switched.choices().iter().any(|c| c.info.label == "avc"));
    assert!(switched.choices().iter().any(|c| c.info.label == "angle"));
    assert!(switched.choices().iter().any(|c| c.info.label == "aac" && c.info.language == "en"));
    Ok(())
}

#[test]
fn oversized_automatic_projection_admits_only_default_resources() -> Result<()> {
    let xml = include_str!("../fixtures/oversized-alternatives.mpd");
    let stop: Cancelled = Arc::new(|| false);
    let doc = MpdSnapshot::inspect(Uuid::new_v4(), xml.into(), base(), limits(), stop.clone())?;
    let anchor = doc.choices()[0].id;
    let selected = doc.select_tracks(anchor, None, true)?;
    let bind = |tracks: &[ResolvedTrack]| {
        let (ids, ()) = bindings(tracks)?;
        Ok((ids.clone(), ids))
    };
    let (resources, manifest) = doc.project_for_playback(&selected, &[anchor], stop.clone(), bind)?;
    assert_eq!(resources.len(), 9035);
    assert!(resources.keys().all(|url| url.contains("avc")));
    assert!(manifest.contains("avc1.4d401f") && !manifest.contains("av01.0.08M.08"));
    let attempts = AtomicUsize::new(0);
    let error = doc.project_for_playback(&selected, &selected, stop, |tracks| {
        attempts.fetch_add(1, Ordering::Relaxed);
        bind(tracks)
    }).unwrap_err();
    assert_eq!(error.to_string(), "watch_manifest_limit");
    assert_eq!(attempts.load(Ordering::Relaxed), 1);
    Ok(())
}

#[test]
fn automatic_projection_drops_expanded_bindings_at_resource_capacity() -> Result<()> {
    let fixture = include_str!("../fixtures/oversized-alternatives.mpd");
    let extra = r#"<Representation id="vp9" width="1280" height="720" bandwidth="400000" codecs="vp09.00.31.08"/><Representation id="hevc" width="1280" height="720" bandwidth="300000" codecs="hvc1.1.6.L93.B0"/>"#;
    let xml = fixture.replacen("</AdaptationSet>", &format!("{extra}</AdaptationSet>"), 1);
    let stop: Cancelled = Arc::new(|| false);
    let doc = MpdSnapshot::inspect(Uuid::new_v4(), xml, base(), limits(), stop.clone())?;
    let anchor = doc.choices()[0].id;
    let selected = doc.select_tracks(anchor, None, true)?;
    assert_eq!(selected.len(), 4);
    let attempts = std::cell::RefCell::new(Vec::new());
    let (resources, manifest) = doc.project_for_playback(&selected, &[anchor], stop, |tracks| {
        let mut ids = BTreeMap::new();
        for resource in tracks.iter().flat_map(ResolvedTrack::resources) {
            ids.entry(resource.url.clone()).or_insert_with(Uuid::new_v4);
            if ids.len() == 32768 {
                attempts.borrow_mut().push(ids.len());
                anyhow::bail!("watch_resource_limit");
            }
        }
        attempts.borrow_mut().push(ids.len());
        Ok((ids.clone(), ids))
    })?;
    assert_eq!(attempts.into_inner(), [32768, 9035]);
    assert_eq!(resources.len(), 9035);
    assert!(resources.keys().all(|url| url.contains("avc")));
    assert_eq!(manifest.matches("<Representation ").count(), 1);
    Ok(())
}
