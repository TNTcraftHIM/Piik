use super::*;
use crate::tunnel_server::TunnelOverrides;
use ring::digest;

#[test]
fn tunnel_link_titles_stay_single_line_and_host_fallback_survives_startup() {
    let host = format!("{}.{}.example", "a".repeat(42), "b".repeat(42));
    let url = format!("https://{host}/?lang=en&tag=test");
    let config = TunnelConfig::from_lookup(
        |key| (key == "PIIK_TUNNEL_DOMAIN").then(|| "example.org".into()),
        TunnelOverrides {
            urls: vec![url.clone()],
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(config.links[0].title, host);
    assert_eq!(
        config.validated().unwrap().links[0].source,
        TunnelPageSource::Remote(url.clone())
    );
    for bad in ["\nTitle", "Title\r", "One\u{2028}Two", "One\u{2029}Two"] {
        assert!(parse_tunnel_url_spec(&format!("{bad}={url}"), "https").is_err());
        let data = serde_json::json!([{ "title": bad, "url": url }]);
        assert!(parse_tunnel_urls_json(&data.to_string(), "https").is_err());
    }
}

#[test]
fn tunnel_url_sources_and_titles_match_across_cli_and_json() {
    for path in [
        "./docs/a=b.html",
        "../a=b.htm",
        "/srv/site=a.html",
        r"C:\docs\a=b.html",
    ] {
        let TunnelUrlEntry::Link(cli) = parse_tunnel_url_spec(path, "https").unwrap() else {
            panic!("expected an ordinary link")
        };
        let json = serde_json::json!([{"url":path}]);
        let env = parse_tunnel_urls_json(&json.to_string(), "https").unwrap();
        assert_eq!(cli.source, TunnelPageSource::LocalFile(PathBuf::from(path)));
        assert_eq!(env.links, [cli]);
    }
    for source in ["公告=./docs/a=b.html", "状态=https://example.test/?p=1"] {
        let (title, url) = source.split_once('=').unwrap();
        let TunnelUrlEntry::Link(cli) = parse_tunnel_url_spec(source, "https").unwrap() else {
            panic!("expected a titled link")
        };
        let json = serde_json::json!([{"url":url,"title":title}]);
        assert_eq!(
            parse_tunnel_urls_json(&json.to_string(), "https")
                .unwrap()
                .links,
            [cli]
        );
    }
    for title in ["", " ", "\u{3000}"] {
        let json = serde_json::json!([{"url":"./a.html","title":title}]);
        assert!(parse_tunnel_urls_json(&json.to_string(), "https").is_err());
        assert!(parse_tunnel_url_spec(&format!("{title}=./a.html"), "https").is_err());
    }
}

#[test]
fn tunnel_url_local_page_rejects_empty_text_and_directories() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("blank.html");
    for text in ["  \r\n\t", "\u{feff} ", "\u{3000}"] {
        std::fs::write(&file, text).unwrap();
        assert!(load_local_html_file(&file).is_err());
    }
    assert!(load_local_html_file(dir.path()).is_err());
}

#[test]
fn tunnel_url_wildcard_excludes_a_language_with_zero_weight() {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::ACCEPT_LANGUAGE,
        HeaderValue::from_static("en;q=0,*;q=1"),
    );
    assert_ne!(select_offline_locale(&headers), OfflineLocale::En);
}

#[test]
fn tunnel_urls_validation_cli_local_https_404_and_env_override_rules() {
    use std::ffi::OsString;
    let env_lookup = |pairs: &'static [(&'static str, &'static str)]| {
        move |key: &str| {
            pairs
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| OsString::from(v))
        }
    };

    assert_eq!(
        parse_tunnel_page_source("https://piik.cc/about?lang=zh#report", "https").unwrap(),
        TunnelPageSource::Remote("https://piik.cc/about?lang=zh#report".into())
    );
    assert_eq!(
        parse_tunnel_page_source("http://127.0.0.1:8080/about", "http").unwrap(),
        TunnelPageSource::Remote("http://127.0.0.1:8080/about".into())
    );
    assert_eq!(
        parse_tunnel_page_source("./notice.html", "https").unwrap(),
        TunnelPageSource::LocalFile(PathBuf::from("./notice.html"))
    );
    assert_eq!(
        parse_tunnel_page_source(r"C:\ops\404.htm", "https").unwrap(),
        TunnelPageSource::LocalFile(PathBuf::from(r"C:\ops\404.htm"))
    );
    for invalid in [
        "",
        "http://piik.cc/about",
        "http://127.0.0.1:8080/about",
        "javascript:alert(1)",
        "mailto:abuse@piik.cc",
        "file:///etc/passwd",
        "https://user:pass@piik.cc/about",
        "https://piik.cc/about\r\nX-Inject: 1",
        "not-a-url",
        "/etc/passwd",
        "./secret.sqlite",
    ] {
        assert!(
            parse_tunnel_page_source(invalid, "https").is_err(),
            "expected error for source={invalid:?} under https"
        );
    }

    // Bare URL with query parameters must not be split on `=`.
    assert_eq!(
        parse_tunnel_url_spec("https://piik.cc/about?a=1&b=2", "https").unwrap(),
        TunnelUrlEntry::Link(TunnelPageLink {
            title: "piik.cc".into(),
            source: TunnelPageSource::Remote("https://piik.cc/about?a=1&b=2".into()),
        })
    );
    assert_eq!(
        parse_tunnel_url_spec(
            "  服务公告 = https://piik.cc/notice?lang=zh&tab=1 ",
            "https"
        )
        .unwrap(),
        TunnelUrlEntry::Link(TunnelPageLink {
            title: "服务公告".into(),
            source: TunnelPageSource::Remote("https://piik.cc/notice?lang=zh&tab=1".into()),
        })
    );
    assert_eq!(
        parse_tunnel_url_spec("违规举报=./report.html", "https").unwrap(),
        TunnelUrlEntry::Link(TunnelPageLink {
            title: "违规举报".into(),
            source: TunnelPageSource::LocalFile(PathBuf::from("./report.html")),
        })
    );
    assert_eq!(
        parse_tunnel_url_spec("./notice.html", "https").unwrap(),
        TunnelUrlEntry::Link(TunnelPageLink {
            title: "notice".into(),
            source: TunnelPageSource::LocalFile(PathBuf::from("./notice.html")),
        })
    );
    assert_eq!(
        parse_tunnel_url_spec("404=./offline.html", "https").unwrap(),
        TunnelUrlEntry::OfflinePage(TunnelPageSource::LocalFile(PathBuf::from("./offline.html")))
    );
    assert_eq!(
        parse_tunnel_url_spec("404=https://piik.cc/404.html?v=2", "https").unwrap(),
        TunnelUrlEntry::OfflinePage(TunnelPageSource::Remote(
            "https://piik.cc/404.html?v=2".into()
        ))
    );
    assert_eq!(
        parse_tunnel_link_title(&"a".repeat(MAX_TUNNEL_LINK_TITLE_CHARS))
            .unwrap()
            .len(),
        MAX_TUNNEL_LINK_TITLE_CHARS
    );
    for invalid_spec in [
        "",
        "   ",
        "not-a-url",
        "=https://piik.cc/about",
        "404=",
        "404=not-a-url",
        "Line1\nLine2=https://piik.cc/about",
        &format!(
            "{}=https://piik.cc/about",
            "字".repeat(MAX_TUNNEL_LINK_TITLE_CHARS + 1)
        ),
    ] {
        assert!(
            parse_tunnel_url_spec(invalid_spec, "https").is_err(),
            "expected error for spec={invalid_spec:?}"
        );
    }

    // JSON env parsing: ordinary remote/local links + optional 404 entry; max 5 links + max 1 404.
    assert_eq!(
        parse_tunnel_urls_json("   ", "https").unwrap(),
        TunnelPages::default()
    );
    assert_eq!(
        parse_tunnel_urls_json("[]", "https").unwrap(),
        TunnelPages::default()
    );
    assert_eq!(
        parse_tunnel_urls_json(
            r#"[{"title":"服务公告","url":"https://piik.cc/notice"},{"url":"./rules.html"},{"kind":"404","url":"https://piik.cc/404.html"}]"#,
            "https",
        )
        .unwrap(),
        TunnelPages {
            links: vec![
                TunnelPageLink {
                    title: "服务公告".into(),
                    source: TunnelPageSource::Remote("https://piik.cc/notice".into()),
                },
                TunnelPageLink {
                    title: "rules".into(),
                    source: TunnelPageSource::LocalFile(PathBuf::from("./rules.html")),
                },
            ],
            offline_page: Some(TunnelPageSource::Remote("https://piik.cc/404.html".into())),
        }
    );
    for bad_json in [
        r#"[{"label":"typo","url":"https://piik.cc"}]"#,
        r#"[{"kind":"404","title":"nope","url":"./404.html"}]"#,
        r#"[{"kind":"500","url":"./500.html"}]"#,
        r#"[{"kind":"404","url":"./a.html"},{"kind":"404","url":"./b.html"}]"#,
    ] {
        assert!(
            parse_tunnel_urls_json(bad_json, "https").is_err(),
            "invalid PIIK_TUNNEL_URLS must fail closed: {bad_json}"
        );
    }
    let six_json = serde_json::to_string(
        &(1..=MAX_TUNNEL_LINKS + 1)
            .map(|i| serde_json::json!({ "title": format!("Link {i}"), "url": format!("https://piik.cc/{i}") }))
            .collect::<Vec<_>>(),
    )
    .unwrap();
    assert!(
        parse_tunnel_urls_json(&six_json, "https").is_err(),
        "more than MAX_TUNNEL_LINKS must fail closed"
    );

    // 5 ordinary links + 1 404 entry is allowed; duplicate 404 or >5 links rejected.
    let five_plus_404 = TunnelConfig::from_lookup(
        env_lookup(&[
            ("PIIK_TUNNEL_DOMAIN", "example.com"),
            ("PIIK_TUNNEL_URLS", "not-json"),
        ]),
        TunnelOverrides {
            trusted_proxies: None,
            web_dir: None,
            urls: (1..=MAX_TUNNEL_LINKS)
                .map(|i| format!("Link {i}=https://piik.cc/{i}"))
                .chain(std::iter::once("404=./offline.html".into()))
                .collect(),
        },
    )
    .expect("valid CLI --tunnel-url must override invalid env PIIK_TUNNEL_URLS and accept 5 links + 404");
    assert_eq!(five_plus_404.links.len(), MAX_TUNNEL_LINKS);
    assert_eq!(
        five_plus_404.offline_page,
        Some(TunnelPageSource::LocalFile(PathBuf::from("./offline.html")))
    );
    assert!(
        TunnelConfig::from_lookup(
            env_lookup(&[("PIIK_TUNNEL_DOMAIN", "example.com")]),
            TunnelOverrides {
                trusted_proxies: None,
                web_dir: None,
                urls: (1..=MAX_TUNNEL_LINKS + 1)
                    .map(|i| format!("Link {i}=https://piik.cc/{i}"))
                    .collect(),
            },
        )
        .is_err(),
        "more than MAX_TUNNEL_LINKS CLI flags must fail closed"
    );
    assert!(
        TunnelConfig::from_lookup(
            env_lookup(&[("PIIK_TUNNEL_DOMAIN", "example.com")]),
            TunnelOverrides {
                trusted_proxies: None,
                web_dir: None,
                urls: vec!["404=./a.html".into(), "404=./b.html".into()],
            },
        )
        .is_err(),
        "duplicate 404 CLI flags must fail closed"
    );

    // Accept-Language negotiation and single-language offline rendering.
    for (accept_lang, expected) in [
        (None, OfflineLocale::En),
        (Some("zh-CN,zh;q=0.9,en;q=0.8"), OfflineLocale::ZhHans),
        (Some("zh-TW,zh;q=0.8"), OfflineLocale::ZhHant),
        (Some("zh-Hant-HK,en;q=0.5"), OfflineLocale::ZhHant),
        (Some("en-US;q=0.4, ja-JP;q=0.9"), OfflineLocale::Ja),
        (Some("fr-FR, ko;q=0.7"), OfflineLocale::Ko),
        (Some("zh-CN;q=0, en-US;q=0.5"), OfflineLocale::En),
        (Some("de-DE, fr;q=0.8"), OfflineLocale::En),
    ] {
        let mut headers = HeaderMap::new();
        if let Some(val) = accept_lang {
            headers.insert(header::ACCEPT_LANGUAGE, HeaderValue::from_str(val).unwrap());
        }
        assert_eq!(
            select_offline_locale(&headers),
            expected,
            "Accept-Language={accept_lang:?}"
        );
    }

    let off_empty = render_offline_page_for_locale(OfflineLocale::ZhHans, &[], "piik.cc");
    assert!(!off_empty.contains("<footer class=\"about\">"));
    assert!(off_empty.contains("<html lang=\"zh-CN\">"));
    assert!(off_empty.contains("这个频道链接现在打不开"));
    assert!(!off_empty.contains("This channel link"));
    assert!(off_empty.contains("<button type=\"button\" class=\"btn\" id=\"r\" hidden>"));
    assert!(off_empty.contains("location.reload()"));
    assert!(off_empty.contains("retry.hidden=false"));

    let off_multi = render_offline_page_for_locale(
        OfflineLocale::ZhHans,
        &[
            TunnelLink {
                title: "节点公告 & <规则>".into(),
                url: "https://status.example.org/notice?a=1&b=2".into(),
            },
            TunnelLink {
                title: "违规举报".into(),
                url: "https://piik.cc/report".into(),
            },
        ],
        "piik.cc",
    );
    assert!(off_multi
        .contains("<footer class=\"about\"><p>来自 piik.cc 隧道</p><div class=\"about-links\">"));
    assert!(off_multi.contains(
        "<a href=\"https://status.example.org/notice?a=1&amp;b=2\" target=\"_blank\" rel=\"noopener noreferrer\">"
    ));
    assert!(off_multi.contains("<span class=\"t\">节点公告 &amp; &lt;规则&gt;</span>"));
    assert!(off_multi.contains("<span class=\"t\">违规举报</span>"));
}

#[test]
fn offline_default_csp_matches_link_offline_html() {
    use base64ct::{Base64, Encoding};
    let style_start = OFFLINE_PAGE
        .find("<style>")
        .expect("link_offline.html has <style>")
        + "<style>".len();
    let style_end = OFFLINE_PAGE[style_start..]
        .find("</style>")
        .expect("link_offline.html closes </style>")
        + style_start;
    let style_hash = digest::digest(
        &digest::SHA256,
        OFFLINE_PAGE[style_start..style_end].as_bytes(),
    );
    let expected_style = format!(
        "style-src 'sha256-{}'",
        Base64::encode_string(style_hash.as_ref())
    );
    assert!(
        OFFLINE_DEFAULT_CSP.contains(&expected_style),
        "OFFLINE_DEFAULT_CSP must pin {expected_style}, got: {OFFLINE_DEFAULT_CSP}"
    );

    let script_start = OFFLINE_PAGE
        .find("<script>")
        .expect("link_offline.html has <script>")
        + "<script>".len();
    let script_end = OFFLINE_PAGE[script_start..]
        .find("</script>")
        .expect("link_offline.html closes </script>")
        + script_start;
    let script_hash = digest::digest(
        &digest::SHA256,
        OFFLINE_PAGE[script_start..script_end].as_bytes(),
    );
    let expected_script = format!(
        "script-src 'sha256-{}'",
        Base64::encode_string(script_hash.as_ref())
    );
    assert!(
        OFFLINE_DEFAULT_CSP.contains(&expected_script),
        "OFFLINE_DEFAULT_CSP must pin {expected_script}, got: {OFFLINE_DEFAULT_CSP}"
    );
}
