//! Shared local-report projection. Fields retain their technical meaning.
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeSet,
    net::{Ipv6Addr, SocketAddr, Ipv4Addr},
    sync::LazyLock,
};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExportOptions { pub include_network_addresses: bool }

fn key(value: &str) -> String {
    value.chars().filter(|c| *c != '-' && *c != '_').flat_map(char::to_lowercase).collect()
}
fn private_field(name: &str, value: &Value, exporting: bool) -> bool {
    let name = key(name);
    if exporting && matches!(name.as_str(), "title" | "username" | "displayname" | "filename") { return true; }
    if matches!(name.as_str(), "imei" | "serial" | "serialnumber" | "privatekey" | "ownerkey" | "invitekey" | "filecontent" | "mediacontent" | "inputevents") { return true; }
    if matches!(name.as_str(), "chattext" | "text" | "clipboard" | "clipboardtext" | "body" | "payload" | "data")
        && (value.is_string() || value.as_array().is_some_and(|values| values.iter().all(|v| matches!(v.as_u64(), Some(0..=255))))) { return true; }
    // hasPassword, grantCount and credential states contain no secret value.
    if value.is_boolean() { return false; }
    ["token", "password", "passwd", "passwordhash", "secret", "credential", "credentials", "cookie", "cookies", "authorization", "icepwd", "ufrag", "usernamefragment"]
        .iter().any(|suffix| name.ends_with(*suffix))
        || name == "grant" && value.is_string()
}
fn endpoint_field(name: &str) -> bool {
    let name = key(name);
    matches!(name.as_str(), "controlport" | "siteport" | "url" | "urls" | "localcandidateurl" | "remotecandidateurl")
        || ["", "local", "remote", "related", "server", "endpoint", "peer", "ip", "source", "destination", "bind"].iter().any(|prefix|
            name.strip_prefix(*prefix).is_some_and(|suffix| matches!(suffix, "address" | "host" | "hostname" | "ip" | "port")))
}
fn endpoint_value(name: &str, value: &Value, fields: &serde_json::Map<String, Value>) -> bool {
    if !endpoint_field(name) { return false; }
    let name = key(name);
    if name.ends_with("port") { return value.is_number() || value.is_string(); }
    if name == "host" && !fields.get("port").is_some_and(Value::is_number) {
        // A host role (for example "native") is not a network endpoint.
        return value.as_str().is_some_and(|text| text.contains(['.', ':']));
    }
    value.is_string()
}
static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)\b(?:(?:https?|wss?)://|(?:stun|stuns|turn|turns):(?://)?)[^\s<>"')]+"#).unwrap());
static SECRETS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| [
    (r"(?s)-----BEGIN [^-]*PRIVATE KEY-----.*?(?:-----END [^-]*PRIVATE KEY-----|$)", "[redacted private key]"),
    (r"(?s)\bv=0\r?\n.*", "[redacted SDP]"),
    (r"(?i)(?:a=)?candidate:\S+\s+\d+\s+(?:udp|tcp)\s+\d+\s+\S+\s+\d+\s+typ\b[^\r\n]*", "[redacted ICE candidate]"),
    (r"(?i)\b(?:set-cookie|cookie|authorization|proxy-authorization)\s*:[^\r\n]*", "[redacted credential header]"),
    (r#"(?i)\b(?:Bearer|Basic)\s+[^\s,;"']+"#, "[redacted authorization]"),
    (r"piik-(?:client-v\d+|channel-rooms)\.[A-Za-z0-9_-]+", "[redacted App capability]"),
    (r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b", "[redacted token]"),
    (r#"(?i)\b(?:[a-z0-9_-]*token|[a-z0-9_-]*grant|password|passwd|secret|authorization|cookie|ice-pwd|ice-ufrag|credential)["']?\s*[=:]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)"#, "[redacted credential]"),
    (r#"(?i)\b(?:(?:blob|data|file):|content://)[^\s<>"')]+"#, "[redacted resource]"),
].into_iter().map(|(pattern, replacement)| (Regex::new(pattern).unwrap(), replacement)).collect());
static BRACKETED_IPV6: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[([0-9A-Fa-f:.]+)(?:%[A-Za-z0-9_.-]+)?\](?::(\d+))?").unwrap()
});
static HOST_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*").unwrap()
});
static UNBRACKETED_IPV6: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*(?:%[A-Za-z0-9_.-]+)?").unwrap()
});

fn parse_url(text: &str) -> Option<url::Url> {
    let prepared = text
        .split_once(':')
        .map(|(scheme, rest)| {
            if rest.starts_with("//") {
                text.to_owned()
            } else {
                format!("{scheme}://{rest}")
            }
        })
        .unwrap_or_else(|| text.to_owned());
    url::Url::parse(&prepared).ok()
}

fn endpoint_url(text: &str, include_address: bool) -> String {
    let Some(mut url) = parse_url(text) else { return "[redacted URL]".into(); };
    let ice = matches!(url.scheme(), "stun" | "stuns" | "turn" | "turns");
    let transport = ice.then(|| url.query_pairs().find(|(name, _)| name == "transport").map(|(_, value)| value.into_owned())).flatten();
    let suffix = match transport.as_deref() { Some("udp") => "?transport=udp", Some("tcp") => "?transport=tcp", _ => "" };
    if !include_address || ice && url.host_str().is_none() { return format!("{}{suffix}", if ice { format!("{}:", url.scheme()) } else { "[endpoint]".into() }); }
    if url.host_str().is_none() { return "[redacted URL]".into(); }
    let _ = url.set_username(""); let _ = url.set_password(None);
    url.set_path(""); url.set_query(None); url.set_fragment(None);
    format!("{url}{suffix}")
}
fn structured(text: &str) -> Option<Value> {
    matches!(text.trim_start().as_bytes().first(), Some(b'{' | b'[')).then(|| serde_json::from_str(text).ok()).flatten()
}
/// Capture retains observed endpoints for the export option, never credentials.
pub(super) fn technical_text(text: &str) -> String { clean_text(text, false) }
fn clean_text(text: &str, exporting: bool) -> String {
    if let Some(mut value) = structured(text) { remove_private(&mut value, exporting); return value.to_string(); }
    let mut text = URL.replace_all(text, |captures: &regex::Captures<'_>| endpoint_url(&captures[0], true)).into_owned();
    for (pattern, replacement) in SECRETS.iter() { text = pattern.replace_all(&text, *replacement).into_owned(); }
    text
}
fn remove_private(value: &mut Value, exporting: bool) {
    match value {
        Value::Object(fields) => {
            fields.retain(|name, value| !private_field(name, value, exporting));
            for value in fields.values_mut() { remove_private(value, exporting); }
        }
        Value::Array(values) => for value in values { remove_private(value, exporting); },
        Value::String(text) => *text = clean_text(text, exporting),
        _ => {}
    }
}
fn insert_observed_endpoint(address: &str, known: &mut BTreeSet<String>) {
    if address.is_empty() || matches!(address, "[endpoint]" | "[redacted URL]") {
        return;
    }
    if let Ok(socket) = address.parse::<SocketAddr>() {
        known.insert(socket.ip().to_string());
        return;
    }
    let bare = address
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(address);
    if !bare.is_empty() {
        let host = bare.rsplit_once(':')
            .filter(|(host, port)| !host.contains(':') && port.parse::<u16>().is_ok())
            .map_or(bare, |(host, _)| host);
        known.insert(host.to_ascii_lowercase());
    }
}

fn observed_endpoints(value: &Value, known: &mut BTreeSet<String>) {
    match value {
        Value::Object(fields) => for (name, value) in fields {
            if endpoint_field(name) && !key(name).ends_with("port") {
                for item in value.as_array().map(Vec::as_slice).unwrap_or_else(|| std::slice::from_ref(value)) {
                    if endpoint_value(name, item, fields) {
                        if let Some(address) = item.as_str() { insert_observed_endpoint(address, known); }
                    }
                }
            }
            observed_endpoints(value, known);
        },
        Value::Array(values) => for value in values { observed_endpoints(value, known); },
        Value::String(text) => {
            if let Some(value) = structured(text) { observed_endpoints(&value, known); }
            for url in URL.find_iter(text) {
                if let Some(parsed) = parse_url(url.as_str()) {
                    if let Some(host) = parsed.host_str() {
                        insert_observed_endpoint(host, known);
                    }
                }
            }
        }
        _ => {}
    }
}

fn trailing_endpoint_boundary_ok(after: &str) -> bool {
    // A sentence can end immediately after the port.
    if let Some(rest) = after.strip_prefix('.') {
        return !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    }
    let next = after.chars().next();
    if next.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_') {
        return false;
    }
    if next == Some(':')
        && after[1..]
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':'))
    {
        return false;
    }
    true
}

fn optional_port_len(rest: &str) -> usize {
    let Some(after_colon) = rest.strip_prefix(':') else { return 0; };
    let digits_len = after_colon.bytes().take_while(u8::is_ascii_digit).count();
    if digits_len == 0 {
        return 0;
    }
    if !after_colon[..digits_len].parse::<u16>().is_ok_and(|port| port >= 1) {
        return 0;
    }
    let after = &after_colon[digits_len..];
    if !trailing_endpoint_boundary_ok(after) || after.starts_with('-') {
        return 0;
    }
    1 + digits_len
}

fn redact_endpoints(text: &str, observed: &BTreeSet<String>, ice_error: bool) -> String {
    // Bracketed IPv6 may include an interface zone and port.
    let mut pass = String::with_capacity(text.len());
    let mut from = 0;
    for captures in BRACKETED_IPV6.captures_iter(text) {
        let m = captures.get(0).unwrap();
        let addr = captures.get(1).unwrap().as_str();
        let port = captures.get(2).map(|p| p.as_str());
        let valid_addr = addr.parse::<Ipv6Addr>().is_ok();
        let valid = if let Some(port) = port {
            valid_addr
                && port.parse::<u16>().is_ok_and(|p| p >= 1)
                && trailing_endpoint_boundary_ok(&text[m.end()..])
        } else {
            valid_addr && (addr.bytes().any(|b| b.is_ascii_digit()) || observed.contains(&addr.to_ascii_lowercase()))
        };
        if valid {
            pass.push_str(&text[from..m.start()]);
            pass.push_str("[endpoint]");
            from = m.end();
        }
    }
    pass.push_str(&text[from..]);

    // Handle mapped IPv6 before matching the embedded IPv4 address.
    let mut without_ipv6 = String::with_capacity(pass.len());
    from = 0;
    for m in UNBRACKETED_IPV6.find_iter(&pass) {
        let before = pass[..m.start()].chars().next_back();
        if before == Some(':') { continue; }
        let label = before.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
        let trailing_ok = !pass[m.end()..]
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':'));
        if !trailing_ok {
            continue;
        }
        let raw = m.as_str();
        let (body, suffix) = if let Some(zone_idx) = raw.find('%') {
            let suffix = if raw.ends_with('.') { "." } else { "" };
            (&raw[..zone_idx], suffix)
        } else if let Some(stripped) = raw.strip_suffix('.') {
            (stripped, ".")
        } else if raw.ends_with(':') && !raw.ends_with("::") {
            (&raw[..raw.len() - 1], ":")
        } else {
            (raw, "")
        };
        // Prefer a complete address. Otherwise the regex can include a label's hex suffix.
        let (start, body) = if !label && body.parse::<Ipv6Addr>().is_ok() {
            (m.start(), body)
        } else {
            let Some((prefix, addr)) = body.split_once(':') else { continue };
            if addr.parse::<Ipv6Addr>().is_err() { continue; }
            (m.start() + prefix.len() + 1, addr)
        };
        if body.bytes().any(|b| b.is_ascii_digit()) || observed.contains(&body.to_ascii_lowercase()) {
            without_ipv6.push_str(&pass[from..start]);
            without_ipv6.push_str("[endpoint]");
            without_ipv6.push_str(suffix);
            from = m.end();
        }
    }
    without_ipv6.push_str(&pass[from..]);

    // Look up each whole token once, even when the report includes many peers.
    let mut output = String::with_capacity(without_ipv6.len());
    from = 0;
    for m in HOST_TOKEN.find_iter(&without_ipv6) {
        if m.start() < from { continue; }
        let host = m.as_str().to_ascii_lowercase();
        let port = optional_port_len(&without_ipv6[m.end()..]);
        let ipv4 = host.parse::<Ipv4Addr>().is_ok();
        let prefix = &without_ipv6.as_bytes()[..m.start()];
        let version = [b"version ".as_slice(), b"chrome/"].iter()
            .any(|tag| prefix[prefix.len().saturating_sub(tag.len())..].eq_ignore_ascii_case(tag));
        if observed.contains(&host) || host.ends_with(".local") || host.ends_with(".lan")
            || ipv4 && (port > 0 || ice_error && !version)
        {
            output.push_str(&without_ipv6[from..m.start()]);
            output.push_str("[endpoint]");
            from = m.end() + port;
        }
    }
    output.push_str(&without_ipv6[from..]);

    output
}

fn hide_network(value: &mut Value, field: &str, observed: &BTreeSet<String>) {
    match value {
        Value::Object(fields) => {
            let hidden: Vec<_> = fields.iter().filter(|(name, value)| {
                endpoint_value(name, value, fields) && !value.as_str().is_some_and(|text| matches!(text, "[endpoint]" | "stun:" | "stuns:" | "turn:" | "turns:") || URL.is_match(text))
            }).map(|(name, _)| name.clone()).collect();
            for name in hidden { fields.remove(&name); }
            for (name, value) in fields { hide_network(value, name, observed); }
        }
        Value::Array(values) => {
            if endpoint_field(field) {
                // Preserve structured samples and ICE transport hints, including already projected hints.
                let urls = key(field) == "urls";
                values.retain(|v| v.is_object() || urls && v.as_str().is_some_and(|s| {
                    matches!(s.split_once(':').map(|(scheme, _)| scheme), Some("turn" | "turns" | "stun" | "stuns"))
                }));
            }
            for value in values { hide_network(value, field, observed); }
        }
        Value::String(text) => {
            if let Some(mut value) = structured(text) { hide_network(&mut value, field, observed); *text = value.to_string(); return; }
            *text = URL.replace_all(text, |captures: &regex::Captures<'_>| endpoint_url(&captures[0], false)).into_owned();
            let field = key(field);
            if matches!(field.as_str(), "message" | "error" | "errortext" | "detail" | "cause" | "causes" | "stack") {
                *text = redact_endpoints(text, observed, field == "errortext");
            }
        }
        _ => {}
    }
}
/// Export fields establish hostnames; text fields also redact validated socket and IPv6 endpoints.
pub fn project_report(mut value: Value, options: ExportOptions) -> Value {
    remove_private(&mut value, true);
    if !options.include_network_addresses { let mut observed = BTreeSet::new(); observed_endpoints(&value, &mut observed); hide_network(&mut value, "", &observed); }
    value
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn export_does_not_change_local_endpoint_recording() {
        let detail = json!({"remote_address":["node.invalid"], "localPort":"3478", "title":"fixture-title", "titleCount":1});
        let saved = technical_text(&detail.to_string());
        assert_eq!(serde_json::from_str::<Value>(&saved).unwrap()["remote_address"], detail["remote_address"]);
        for include_network_addresses in [false, true] {
            let options = ExportOptions { include_network_addresses };
            let report = project_report(json!({"detail":saved}), options);
            let inner: Value = serde_json::from_str(report["detail"].as_str().unwrap()).unwrap();
            assert!(inner.get("title").is_none());
            assert_eq!(inner["titleCount"], 1);
            assert_eq!(inner.get("localPort").is_some(), include_network_addresses);
            assert_eq!(inner["remote_address"], if include_network_addresses { json!(["node.invalid"]) } else { json!([]) });
            assert_eq!(project_report(report.clone(), options), report);
        }
    }

    #[test]
    fn hex_label_boundaries_preserve_mapped_ips_and_code() {
        let input = json!({"message":"failed:fe80::4%eth0 failed:192.0.2.2:3478. abc:192.0.2.3:3478. abc:::ffff:192.0.2.4. ::ffff:192.0.2.5. abc:fe80::6 std::io dead::beef Chrome/157.0.0.0 NativeRuntime.java:60"});
        assert_eq!(project_report(input, ExportOptions::default())["message"], "failed:[endpoint] failed:[endpoint]. abc:[endpoint]. abc:[endpoint]. [endpoint]. [endpoint] std::io dead::beef Chrome/157.0.0.0 NativeRuntime.java:60");
    }

    #[test]
    fn an_address_label_does_not_hide_the_ipv6_boundary() {
        let input = json!({"page-report.json": {"address": "abcd::dcba", "errorText": "address:fe80::4%eth0 retry:192.0.2.2:123. ABCD::dcba [abcd::dcba] dead::beef std::io Version 157.0.0.0"}});
        let plain = project_report(input, ExportOptions::default());
        assert_eq!(plain["page-report.json"]["errorText"], "address:[endpoint] retry:[endpoint]. [endpoint] [endpoint] dead::beef std::io Version 157.0.0.0");
    }

    #[test]
    fn endpoint_ports_allow_a_sentence_period_without_eating_a_dotted_suffix() {
        let input = json!({"page-report.json": {"message":
            "retry 192.0.2.18:3478. [fe80::4%eth0]:3478. keep 1.2.3.4:56.java:60"}});
        let result = project_report(input, ExportOptions::default());
        assert_eq!(result["page-report.json"]["message"], "retry [endpoint]. [endpoint]. keep 1.2.3.4:56.java:60");
    }

    #[test]
    fn older_page_ice_errors_hide_endpoints_inside_combined_reports() {
        let report = json!({"page-report.json": {"events": [
            {"details":{"host":"desk.local","provider":"cloudflare","url":"stun:", "errorText":"lookup printer.local:3481 from 192.0.2.45, fe80::4%eth0 errno=-2 version 157.0.0.0 NativeRuntime.java:60"}},
            {"details":{"url":"turn:relay.example:3478","errorText":"retry relay.example:3478"}}
        ]}});
        let redacted = project_report(report.clone(), ExportOptions::default());
        let events = &redacted["page-report.json"]["events"];
        assert!(events[0]["details"].get("host").is_none());
        assert_eq!(events[0]["details"]["provider"], "cloudflare");
        assert_eq!(events[0]["details"]["url"], "stun:");
        assert_eq!(events[0]["details"]["errorText"], "lookup [endpoint] from [endpoint], [endpoint] errno=-2 version 157.0.0.0 NativeRuntime.java:60");
        assert_eq!(events[1]["details"]["errorText"], "retry [endpoint]");
        assert_eq!(project_report(redacted.clone(), ExportOptions::default()), redacted);
        let detailed = project_report(report.clone(), ExportOptions { include_network_addresses: true });
        assert_eq!(detailed["page-report.json"]["events"][0], report["page-report.json"]["events"][0]);
    }

    #[test]
    fn reconnect_errors_use_the_report_host_index_and_preserve_technical_labels() {
        let report = json!({
            "events": [{"message": "retry EDGE.invalid:3478 desk.lan 192.0.2.8"}, {"url":"stun:edge.invalid:3478"}],
            "app-state.json": {"localAddress":"192.0.2.8:5000"},
            "page-report.json": {"error_text":"lookup desk.local:5353 fe80::2%en0 ::ffff:192.0.2.23 192.0.2.9 Version 157.0.0.0 Chrome/157.0.0.0"},
        });
        let redacted = project_report(report.clone(), ExportOptions::default());
        assert_eq!(redacted["events"][0]["message"], "retry [endpoint] [endpoint] [endpoint]");
        assert_eq!(redacted["page-report.json"]["error_text"], "lookup [endpoint] [endpoint] [endpoint] [endpoint] Version 157.0.0.0 Chrome/157.0.0.0");
        assert_eq!(project_report(redacted.clone(), ExportOptions::default()), redacted);
        let detailed = project_report(report.clone(), ExportOptions { include_network_addresses: true });
        assert_eq!(detailed["page-report.json"], report["page-report.json"]);
    }

    #[test]
    fn launcher_ports_follow_the_export_option_in_combined_reports() {
        let report = json!({"page-report.json": {"state": [{"details": {
            "controlPort": 40471, "sitePort": 18081, "hasAppState": true
        }}]}});
        let ordinary = project_report(report.clone(), ExportOptions::default());
        assert_eq!(ordinary["page-report.json"]["state"][0]["details"], json!({"hasAppState": true}));
        assert_eq!(project_report(report.clone(), ExportOptions { include_network_addresses: true }), report);
    }

    #[test]
    fn technical_context_survives_both_modes_while_addresses_are_optional() {
        let report = json!({"events":[{"message":"remote sdp: media direction invalid; java.lang.IllegalStateException c2.android.avc.encoder version 157.0.0.0 errno=-19"},
                {"message":"Save diagnostic report: java.io.IOException: open content://media/external_private/downloads/314159\nCaused by: android.os.ParcelableException: content: provider exhausted (ENOSPC)\n\tat tv.piik.android.NativeRuntime.saveDiagnosticDownload(NativeRuntime.java:60)"}],
            "state":{"sdpType":"offer", "sdpLineNumber":2, "grantCount":1, "hasPassword":true,
                "deviceId":"origin-scoped-device", "groupId":"origin-scoped-group", "address":"2001:db8::1", "port":3478,
                "url":"turn:alice:seed-password@relay.example:3478?transport=udp", "accessToken":"seed-token",
                "serialNumber":"seed-serial", "fileContent":"seed-content", "data":{"bytes":0}, "body":{"status":403}}});
        for detailed in [false, true] {
            let value = project_report(report.clone(), ExportOptions { include_network_addresses: detailed });
            let text = value.to_string();
            for kept in ["java.lang.IllegalStateException", "c2.android.avc.encoder", "157.0.0.0", "errno=-19", "media direction invalid", "sdpLineNumber", "grantCount", "hasPassword", "origin-scoped-device", "origin-scoped-group", "bytes", "status"] { assert!(text.contains(kept), "lost {kept}"); }
            for secret in ["alice", "seed-password", "seed-token", "seed-serial", "seed-content"] { assert!(!text.contains(secret), "retained {secret}"); }
            assert_eq!(value["events"][1]["message"], "Save diagnostic report: java.io.IOException: open [redacted resource]\nCaused by: android.os.ParcelableException: content: provider exhausted (ENOSPC)\n\tat tv.piik.android.NativeRuntime.saveDiagnosticDownload(NativeRuntime.java:60)");
            assert_eq!(value["state"]["url"], if detailed { "turn://relay.example:3478?transport=udp" } else { "turn:?transport=udp" });
            assert_eq!(text.contains("relay.example:3478"), detailed);
            assert_eq!(text.contains("2001:db8::1"), detailed);
        }
    }
    #[test]
    fn endpoint_projection_preserves_owner_objects_roles_and_transport() {
        let report = json!({"host":{"active":false,"pending":0,"address":"192.0.2.4","port":3344},
            "role":{"host":"native","message":"native host ready errno=0"},
            "counts":{"host":2,"address":3,"port":false},
            "endpoint":{"host":"relay.example","port":3478},
            "ice":{"urls":["turns:alice:secret@relay.example:5349/path?transport=tcp&token=secret#capability","stun:relay.example:3478?transport=udp","turn:relay.example:3478?transport=bogus"]},
            "http":{"url":"https://relay.example/private?transport=udp&token=secret"}});
        for detailed in [false, true] {
            let result = project_report(report.clone(), ExportOptions { include_network_addresses: detailed });
            assert_eq!(result["host"]["active"], false);
            assert_eq!(result["host"]["pending"], 0);
            assert_eq!(result["role"], report["role"]);
            assert_eq!(result["counts"], report["counts"]);
            assert_eq!(result["host"].get("address").is_some(), detailed);
            assert_eq!(result["endpoint"].get("host").is_some(), detailed);
            assert_eq!(result["ice"]["urls"], if detailed {
                json!(["turns://relay.example:5349?transport=tcp","stun://relay.example:3478?transport=udp","turn://relay.example:3478"])
            } else { json!(["turns:?transport=tcp","stun:?transport=udp","turn:"]) });
            let text = result.to_string();
            for secret in ["alice", "secret", "capability", "/path", "/private", "bogus"] { assert!(!text.contains(secret), "retained {secret}"); }
            assert_eq!(text.contains("relay.example"), detailed);
            assert_eq!(text.contains("192.0.2.4"), detailed);
            assert!(!result["http"]["url"].as_str().unwrap().contains("transport"));
            assert_eq!(project_report(result.clone(), ExportOptions { include_network_addresses: detailed }), result);
        }
    }
    #[test]
    fn prefixed_credential_headers_do_not_survive_checkpoint_or_archive_projection() {
        for line in [
            "failed request: Cookie: a=synthetic-one; sid=synthetic-two",
            "request failed: Proxy-Authorization: Digest username=synthetic-one, response=synthetic-two",
        ] {
            let text = format!("{line}\nerrno=5");
            let saved = technical_text(&text);
            assert!(!saved.contains("synthetic-"));
            assert!(saved.contains("errno=5"));
            let old = json!({"previous-session.json":{"events":[{"detail":{"message":text}}]}});
            for include_network_addresses in [false, true] {
                let report = project_report(old.clone(), ExportOptions { include_network_addresses }).to_string();
                assert!(!report.contains("synthetic-"));
                assert!(report.contains("errno=5"));
            }
        }
    }

    #[test]
    fn credential_values_do_not_erase_the_following_error_context() {
        let text = technical_text("request token=private-value status=403 errno=-19; remote sdp: payload type mismatch");
        assert!(!text.contains("private-value"));
        assert!(text.contains("status=403") && text.contains("errno=-19") && text.contains("payload type mismatch"));
    }
    #[test]
    fn legitimate_many_peer_snapshots_have_no_item_or_nesting_cutoff() {
        let rows: Vec<_> = (0..400).map(|n| json!({"pairId":n,"metrics":{"video":{"source":{"encoded":{"received":{"frames":n}}}}}})).collect();
        assert_eq!(project_report(json!({"pairs":rows}), ExportOptions::default())["pairs"].as_array().unwrap().len(), 400);
    }

    #[test]
    fn opaque_ice_hosts_and_unobserved_endpoints_are_redacted_without_false_positives() {
        let report = json!({
            "ice": { "urls": ["stun:relay.example:3478"] },
            "peer": { "localAddress": "198.51.100.4:5000", "remoteAddress": "[2001:db8::9]:8443" },
            "events": [
                { "message": "ICE check failed on relay.example:3478 and relay.example; alt port 198.51.100.4:9999 and 2001:db8::9" },
                { "error": "unobserved 192.0.2.8:4567: refused; v6 [2001:db8::1]:443 and [fe80::2%eth0]:5353; link fe80::1 and fe80::3%wlan0." },
                { "detail": "keep version 157.0.0.0 and 3.0.0.1 at NativeRuntime.java:60 std::io dead::beef time 12:34:56 errno=-19" },
            ]
        });
        let redacted = project_report(report.clone(), ExportOptions { include_network_addresses: false });
        let text = redacted.to_string();
        for leaked in [
            "relay.example", "3478", "198.51.100.4", "9999", "2001:db8::9",
            "192.0.2.8", "4567", "2001:db8::1", "443", "fe80::2", "eth0", "5353", "fe80::1", "fe80::3", "wlan0",
        ] {
            assert!(!text.contains(leaked), "leaked {leaked} in {text}");
        }
        assert_eq!(redacted["ice"]["urls"][0], "stun:");
        assert_eq!(
            redacted["events"][0]["message"],
            "ICE check failed on [endpoint] and [endpoint]; alt port [endpoint] and [endpoint]"
        );
        assert_eq!(
            redacted["events"][1]["error"],
            "unobserved [endpoint]: refused; v6 [endpoint] and [endpoint]; link [endpoint] and [endpoint]."
        );
        assert_eq!(
            redacted["events"][2]["detail"],
            "keep version 157.0.0.0 and 3.0.0.1 at NativeRuntime.java:60 std::io dead::beef time 12:34:56 errno=-19"
        );
        // Idempotent under repeated projection.
        assert_eq!(project_report(redacted.clone(), ExportOptions::default()), redacted);

        // Detailed mode retains the network endpoints.
        let detailed = project_report(report, ExportOptions { include_network_addresses: true });
        let detailed_text = detailed.to_string();
        for kept in ["relay.example:3478", "192.0.2.8:4567", "[2001:db8::1]:443", "fe80::1"] {
            assert!(detailed_text.contains(kept), "lost {kept} in detailed export");
        }
    }
}
