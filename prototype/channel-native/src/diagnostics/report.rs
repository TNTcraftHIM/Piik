//! Shared local-report projection. Fields retain their technical meaning.
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeSet, sync::LazyLock};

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
fn endpoint_url(text: &str, include_address: bool) -> String {
    let prepared = text.split_once(':').map(|(scheme, rest)| if rest.starts_with("//") { text.to_owned() } else { format!("{scheme}://{rest}") }).unwrap_or_else(|| text.to_owned());
    let Ok(mut url) = url::Url::parse(&prepared) else { return "[redacted URL]".into(); };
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
fn observed_endpoints(value: &Value, known: &mut BTreeSet<String>) {
    match value {
        Value::Object(fields) => for (name, value) in fields {
            if endpoint_value(name, value, fields) && !key(name).ends_with("port") { if let Some(address) = value.as_str().filter(|value| !value.is_empty()) { known.insert(address.to_owned()); } }
            observed_endpoints(value, known);
        },
        Value::Array(values) => for value in values { observed_endpoints(value, known); },
        Value::String(text) => {
            if let Some(value) = structured(text) { observed_endpoints(&value, known); }
            for url in URL.find_iter(text) { if let Ok(parsed) = url::Url::parse(url.as_str()) { if let Some(host) = parsed.host_str() { known.insert(host.to_owned()); } } }
        }
        _ => {}
    }
}
fn replace_endpoint(text: &str, address: &str) -> String {
    let continuation = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_');
    let mut output = String::new();
    let mut from = 0;
    for (at, _) in text.match_indices(address) {
        if text[..at].chars().next_back().is_some_and(continuation)
            || text[at + address.len()..].chars().next().is_some_and(continuation) { continue; }
        output.push_str(&text[from..at]); output.push_str("[endpoint]"); from = at + address.len();
    }
    output.push_str(&text[from..]); output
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
            }
        }
        _ => {}
    }
}
/// This export's fields establish endpoints; names and numeric shapes never do.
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
}
