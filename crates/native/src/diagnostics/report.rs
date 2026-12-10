//! Shared local-report projection. Fields retain their technical meaning.
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeSet,
    net::{Ipv6Addr, SocketAddr, SocketAddrV4},
    sync::LazyLock,
};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExportOptions { pub include_network_addresses: bool }

fn key(value: &str) -> String {
    value.chars().filter(|c| *c != '-' && *c != '_').flat_map(char::to_lowercase).collect()
}
fn private_field(name: &str, value: &Value) -> bool {
    let name = key(name);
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
    matches!(name.as_str(), "url" | "urls" | "localcandidateurl" | "remotecandidateurl")
        || ["", "local", "remote", "related", "server", "endpoint", "peer", "ip", "source", "destination", "bind"].iter().any(|prefix|
            name.strip_prefix(*prefix).is_some_and(|suffix| matches!(suffix, "address" | "host" | "hostname" | "ip" | "port")))
}
fn endpoint_value(name: &str, value: &Value, fields: &serde_json::Map<String, Value>) -> bool {
    if !endpoint_field(name) { return false; }
    let name = key(name);
    if name.ends_with("port") { return value.is_number(); }
    if name == "host" && !fields.get("port").is_some_and(Value::is_number) {
        // A host role (for example "native") is not a network endpoint.
        return value.as_str().is_some_and(|text| URL.is_match(text));
    }
    value.is_string()
}
static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)\b(?:(?:https?|wss?)://|(?:stun|stuns|turn|turns):(?://)?)[^\s<>"')]+"#).unwrap());
static SECRETS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| [
    (r"(?s)-----BEGIN [^-]*PRIVATE KEY-----.*?(?:-----END [^-]*PRIVATE KEY-----|$)", "[redacted private key]"),
    (r"(?s)\bv=0\r?\n.*", "[redacted SDP]"),
    (r"(?i)(?:a=)?candidate:\S+\s+\d+\s+(?:udp|tcp)\s+\d+\s+\S+\s+\d+\s+typ\b[^\r\n]*", "[redacted ICE candidate]"),
    (r"(?im)^\s*(?:set-cookie|cookie|authorization|proxy-authorization)\s*:[^\r\n]*", "[redacted credential header]"),
    (r#"(?i)\b(?:Bearer|Basic)\s+[^\s,;"']+"#, "[redacted authorization]"),
    (r"piik-(?:client-v\d+|channel-rooms)\.[A-Za-z0-9_-]+", "[redacted App capability]"),
    (r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b", "[redacted token]"),
    (r#"(?i)\b(?:[a-z0-9_-]*token|[a-z0-9_-]*grant|password|passwd|secret|authorization|cookie|ice-pwd|ice-ufrag|credential)["']?\s*[=:]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)"#, "[redacted credential]"),
    (r#"(?i)\b(?:(?:blob|data|file):|content://)[^\s<>"')]+"#, "[redacted resource]"),
].into_iter().map(|(pattern, replacement)| (Regex::new(pattern).unwrap(), replacement)).collect());
static BRACKETED_IPV6: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\[([0-9A-Fa-f:.]+)(?:%[A-Za-z0-9_.-]+)?\](?::(\d+))?").unwrap()
});
static SOCKET_V4: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\d+\.\d+\.\d+\.\d+:\d+").unwrap()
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
pub(super) fn technical_text(text: &str) -> String {
    if let Some(mut value) = structured(text) { remove_private(&mut value); return value.to_string(); }
    let mut text = URL.replace_all(text, |captures: &regex::Captures<'_>| endpoint_url(&captures[0], true)).into_owned();
    for (pattern, replacement) in SECRETS.iter() { text = pattern.replace_all(&text, *replacement).into_owned(); }
    text
}
fn remove_private(value: &mut Value) {
    match value {
        Value::Object(fields) => { fields.retain(|name, value| !private_field(name, value)); for value in fields.values_mut() { remove_private(value); } }
        Value::Array(values) => values.iter_mut().for_each(remove_private),
        Value::String(text) => *text = technical_text(text),
        _ => {}
    }
}
fn insert_observed_endpoint(address: &str, known: &mut BTreeSet<String>) {
    if address.is_empty() || matches!(address, "[endpoint]" | "[redacted URL]") {
        return;
    }
    if let Ok(socket) = address.parse::<SocketAddr>() {
        known.insert(address.to_owned());
        known.insert(socket.ip().to_string());
        return;
    }
    let bare = address
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(address);
    if !bare.is_empty() {
        known.insert(bare.to_owned());
    }
}

fn observed_endpoints(value: &Value, known: &mut BTreeSet<String>) {
    match value {
        Value::Object(fields) => for (name, value) in fields {
            if endpoint_value(name, value, fields) && !key(name).ends_with("port") {
                if let Some(address) = value.as_str() {
                    insert_observed_endpoint(address, known);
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
    let next = after.chars().next();
    if next.is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_')) {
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

fn replace_endpoint(text: &str, address: &str) -> String {
    let continuation = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_');
    let is_ipv6 = address.contains(':') && !address.starts_with('[') && address.parse::<Ipv6Addr>().is_ok();
    let mut output = String::new();
    let mut from = 0;
    for (at, _) in text.match_indices(address) {
        let mut start = at;
        let mut end = at + address.len();
        let bracketed = is_ipv6 && text[..start].ends_with('[') && text[end..].starts_with(']');
        if bracketed {
            start -= 1;
            end += 1;
            end += optional_port_len(&text[end..]);
        } else {
            if text[..start].chars().next_back().is_some_and(|c| continuation(c) || (is_ipv6 && c == ':')) {
                continue;
            }
            if text[end..].chars().next().is_some_and(continuation) {
                continue;
            }
            if is_ipv6 {
                if text[end..].starts_with(':')
                    && text[end + 1..].chars().next().is_some_and(|c| c.is_ascii_hexdigit() || c == ':')
                {
                    continue;
                }
            } else {
                end += optional_port_len(&text[end..]);
            }
        }
        if start < from {
            continue;
        }
        output.push_str(&text[from..start]);
        output.push_str("[endpoint]");
        from = end;
    }
    output.push_str(&text[from..]);
    output
}

fn redact_unobserved_endpoints(text: &str) -> String {
    // 1. Validated [IPv6(%zone)?]:port (and bracketed [IPv6] with at least one digit).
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
            valid_addr && addr.bytes().any(|b| b.is_ascii_digit())
        };
        if valid {
            pass.push_str(&text[from..m.start()]);
            pass.push_str("[endpoint]");
            from = m.end();
        }
    }
    pass.push_str(&text[from..]);

    // 2. Validated IPv4:port with port >= 1 and token boundaries.
    let mut pass2 = String::with_capacity(pass.len());
    from = 0;
    for m in SOCKET_V4.find_iter(&pass) {
        let leading_ok = !pass[..m.start()]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':'));
        if leading_ok
            && trailing_endpoint_boundary_ok(&pass[m.end()..])
            && m.as_str().parse::<SocketAddrV4>().is_ok_and(|addr| addr.port() >= 1)
        {
            pass2.push_str(&pass[from..m.start()]);
            pass2.push_str("[endpoint]");
            from = m.end();
        }
    }
    pass2.push_str(&pass[from..]);

    // 3. Validated unbracketed IPv6 requiring >= 1 ASCII digit and non-alnum/non-_/non-: boundaries.
    let mut pass3 = String::with_capacity(pass2.len());
    from = 0;
    for m in UNBRACKETED_IPV6.find_iter(&pass2) {
        let leading_ok = !pass2[..m.start()]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':'));
        let trailing_ok = !pass2[m.end()..]
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':'));
        if !leading_ok || !trailing_ok {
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
        if body.bytes().any(|b| b.is_ascii_digit()) && body.parse::<Ipv6Addr>().is_ok() {
            pass3.push_str(&pass2[from..m.start()]);
            pass3.push_str("[endpoint]");
            pass3.push_str(suffix);
            from = m.end();
        }
    }
    pass3.push_str(&pass2[from..]);
    pass3
}

fn hide_network(value: &mut Value, field: &str, observed: &BTreeSet<String>) {
    match value {
        Value::Object(fields) => {
            let hidden: Vec<_> = fields.iter().filter(|(name, value)| {
                endpoint_value(name, value, fields) && !value.as_str().is_some_and(|text| text == "[endpoint]" || URL.is_match(text))
            }).map(|(name, _)| name.clone()).collect();
            for name in hidden { fields.remove(&name); }
            for (name, value) in fields { hide_network(value, name, observed); }
        }
        Value::Array(values) => for value in values { hide_network(value, field, observed); },
        Value::String(text) => {
            if let Some(mut value) = structured(text) { hide_network(&mut value, field, observed); *text = value.to_string(); return; }
            *text = URL.replace_all(text, |captures: &regex::Captures<'_>| endpoint_url(&captures[0], false)).into_owned();
            if matches!(key(field).as_str(), "message" | "error" | "detail" | "cause" | "causes" | "stack") {
                for address in observed.iter().rev() { *text = replace_endpoint(text, address); }
                *text = redact_unobserved_endpoints(text);
            }
        }
        _ => {}
    }
}
/// Export fields establish hostnames; text fields also redact validated socket and IPv6 endpoints.
pub fn project_report(mut value: Value, options: ExportOptions) -> Value {
    remove_private(&mut value);
    if !options.include_network_addresses { let mut observed = BTreeSet::new(); observed_endpoints(&value, &mut observed); hide_network(&mut value, "", &observed); }
    value
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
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
