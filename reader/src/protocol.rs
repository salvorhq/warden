use crate::db::Reader;
use chrono::DateTime;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, sync::OnceLock};
use unicode_normalization::UnicodeNormalization;

pub const MAX_REQUEST_BYTES: u64 = 256 * 1024;
pub const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

pub fn normalize(text: &str) -> String {
    text.nfc().collect::<String>().to_lowercase()
}
fn regex(pattern: &'static str, cache: &'static OnceLock<Regex>) -> &'static Regex {
    cache.get_or_init(|| Regex::new(pattern).expect("constant regex"))
}
pub fn chat_jid(uri: &str) -> Option<&str> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = regex(
        r"^whatsapp://chat/([A-Za-z0-9._-]{1,100}@[a-z.]{1,40})$",
        &RE,
    );
    re.captures(uri)?.get(1).map(|m| m.as_str())
}
pub fn message_id(uri: &str) -> Option<(&str, &str)> {
    let (chat, id) = uri.rsplit_once("/msg/")?;
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = regex(r"^[A-Za-z0-9_.-]{1,128}$", &RE);
    if re.is_match(id) {
        Some((chat_jid(chat)?, id))
    } else {
        None
    }
}
pub fn time_seconds(value: &str) -> Option<f64> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = regex(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$", &RE);
    if !re.is_match(value) || value[17..19].parse::<u32>().ok()? > 59 {
        return None;
    }
    let time = DateTime::parse_from_rfc3339(value).ok()?;
    Some(time.timestamp_millis() as f64 / 1000.0 - 978_307_200.0)
}
fn bounded_text(value: &str, max: usize) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= max
}
fn valid_chats(chats: &Option<Vec<String>>) -> bool {
    chats
        .as_ref()
        .is_none_or(|v| v.len() <= 10_000 && v.iter().all(|c| chat_jid(c).is_some()))
}
fn valid_time(value: &Option<String>) -> bool {
    value.as_ref().is_none_or(|v| time_seconds(v).is_some())
}
fn valid_range(since: &Option<String>, until: &Option<String>) -> bool {
    valid_time(since)
        && valid_time(until)
        && match (since, until) {
            (Some(s), Some(u)) => time_seconds(s) <= time_seconds(u),
            _ => true,
        }
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct ListArgs {
    #[serde(default, rename = "includeArchived")]
    pub include_archived: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolveArgs {
    #[serde(rename = "nameOrUri")]
    pub name_or_uri: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Filter {
    pub terms: Vec<String>,
    pub chats: Option<Vec<String>>,
    pub from: Option<String>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub limit: Option<u32>,
}
impl Filter {
    fn validate(&mut self, with_limit: bool) -> bool {
        if self.terms.is_empty() || self.terms.len() > 500 {
            return false;
        }
        let mut seen = HashSet::new();
        let mut normalized = Vec::new();
        for term in &self.terms {
            if !bounded_text(term, 500) {
                return false;
            }
            let term = normalize(&term.split_whitespace().collect::<Vec<_>>().join(" "));
            if term.is_empty() {
                return false;
            }
            if seen.insert(term.clone()) {
                normalized.push(term);
            }
        }
        let length = normalized
            .iter()
            .map(|s| s.encode_utf16().count())
            .sum::<usize>()
            + normalized.len()
            - 1;
        if normalized.len() > 20 || length > 500 {
            return false;
        }
        self.terms = normalized;
        valid_chats(&self.chats)
            && valid_range(&self.since, &self.until)
            && self
                .from
                .as_ref()
                .is_none_or(|v| bounded_text(v, 200) && !v.trim().is_empty())
            && if with_limit {
                self.limit.is_some_and(|n| (1..=50).contains(&n))
            } else {
                self.limit.is_none()
            }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadArgs {
    pub chat: String,
    pub around: Option<String>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub limit: u32,
}
impl ReadArgs {
    fn validate(&self) -> bool {
        chat_jid(&self.chat).is_some()
            && (1..=100).contains(&self.limit)
            && self.around.as_ref().is_none_or(|v| message_id(v).is_some())
            && valid_range(&self.since, &self.until)
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SinceArgs {
    pub time: String,
    #[serde(rename = "includeArchived")]
    pub include_archived: bool,
    #[serde(rename = "perChat")]
    pub per_chat: u32,
    pub chats: Option<Vec<String>>,
}
impl SinceArgs {
    fn validate(&self) -> bool {
        time_seconds(&self.time).is_some()
            && (1..=200).contains(&self.per_chat)
            && valid_chats(&self.chats)
    }
}
/// the largest file that the reader returns. Warden's own cap can be lower.
pub const MAX_ATTACHMENT_BYTES: u64 = 25 * 1024 * 1024;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttachmentArgs {
    pub message: String,
    pub item: i64,
    #[serde(rename = "maxBytes")]
    pub max_bytes: u64,
}
impl AttachmentArgs {
    fn validate(&self) -> bool {
        message_id(&self.message).is_some()
            && self.item > 0
            && (1..=MAX_ATTACHMENT_BYTES).contains(&self.max_bytes)
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireRequest {
    id: i64,
    op: String,
    #[serde(default = "empty_object")]
    args: Value,
}
fn empty_object() -> Value {
    json!({})
}

/// The protocol rejects SQL, paths, unknown fields and malformed arguments before source access.
pub fn run_request(reader: &Reader, raw: Value) -> Value {
    let id = raw
        .get("id")
        .and_then(Value::as_i64)
        .filter(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
        .unwrap_or(0);
    let bad = || json!({"id":id,"ok":false,"error":"bad_request"});
    let Ok(wire) = serde_json::from_value::<WireRequest>(raw) else {
        return bad();
    };
    if wire.id.unsigned_abs() > 9_007_199_254_740_991 || !wire.args.is_object() {
        return bad();
    }
    let result = match wire.op.as_str() {
        "check" => {
            if !wire.args.as_object().is_some_and(|a| a.is_empty()) {
                return bad();
            }
            Ok(reader.check())
        }
        "listChats" => {
            let Ok(args) = serde_json::from_value::<ListArgs>(wire.args) else {
                return bad();
            };
            reader.list_chats(args.include_archived).map(|v| json!(v))
        }
        "resolveChat" => {
            let Ok(args) = serde_json::from_value::<ResolveArgs>(wire.args) else {
                return bad();
            };
            if !bounded_text(&args.name_or_uri, 200) {
                return bad();
            }
            reader.resolve_chat(&args.name_or_uri).map(|v| json!(v))
        }
        "search" | "countMatches" => {
            let Ok(mut args) = serde_json::from_value::<Filter>(wire.args) else {
                return bad();
            };
            if !args.validate(wire.op == "search") {
                return bad();
            }
            if wire.op == "search" {
                reader.search(&args).map(|v| json!(v))
            } else {
                reader.count_matches(&args)
            }
        }
        "read" => {
            let Ok(args) = serde_json::from_value::<ReadArgs>(wire.args) else {
                return bad();
            };
            if !args.validate() {
                return bad();
            }
            reader.read(&args).map(|v| json!(v))
        }
        "since" => {
            let Ok(args) = serde_json::from_value::<SinceArgs>(wire.args) else {
                return bad();
            };
            if !args.validate() {
                return bad();
            }
            reader.since(&args)
        }
        "attachment" => {
            let Ok(args) = serde_json::from_value::<AttachmentArgs>(wire.args) else {
                return bad();
            };
            if !args.validate() {
                return bad();
            }
            reader.attachment(&args)
        }
        _ => return bad(),
    };
    match result {
        Ok(result) => json!({"id":id,"ok":true,"result":result}),
        Err(_) => json!({"id":id,"ok":false,"error":"query_failed"}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unicode_and_dates() {
        assert_eq!(normalize("E\u{301}VORA"), "évora");
        assert_eq!(time_seconds("2001-01-01T00:00:00Z"), Some(0.0));
        for value in [
            "2026-02-30T00:00:00Z",
            "24h",
            "2026-10-12T10:00:00",
            "2026-10-12T10:00:00+01:00",
        ] {
            assert_eq!(time_seconds(value), None);
        }
    }
    #[test]
    fn rejects_requests_before_database_access() {
        let reader = Reader::new("/nonexistent/fictional/ChatStorage.sqlite".into());
        for raw in [
            json!({"id":1,"op":"sql","args":{"sql":"SELECT 1"}}),
            json!({"id":1,"op":"check","args":{"path":"/tmp/x"}}),
            json!({"id":1,"op":"listChats","args":{"sql":"SELECT 1"}}),
            json!({"id":1,"op":"search","args":{"terms":["house"],"limit":51}}),
            json!({"id":1,"op":"search","args":{"terms":(0..21).map(|i| format!("t{i}")).collect::<Vec<_>>(),"limit":1}}),
            json!({"id":1,"op":"read","args":{"chat":"/etc/passwd","limit":1}}),
            json!({"id":1,"op":"read","args":{"chat":"whatsapp://chat/123@s.whatsapp.net","limit":1,"since":"2026-02-30T00:00:00Z"}}),
            json!({"id":1,"op":"attachment","args":{"message":"/etc/passwd","item":1,"maxBytes":1024}}),
            json!({"id":1,"op":"attachment","args":{"message":"whatsapp://chat/123@s.whatsapp.net/msg/A1","item":0,"maxBytes":1024}}),
            json!({"id":1,"op":"attachment","args":{"message":"whatsapp://chat/123@s.whatsapp.net/msg/A1","item":1,"maxBytes":26214401}}),
            json!({"id":1,"op":"attachment","args":{"message":"whatsapp://chat/123@s.whatsapp.net/msg/A1","item":1,"maxBytes":1024,"path":"/etc/passwd"}}),
        ] {
            assert_eq!(
                run_request(&reader, raw),
                json!({"id":1,"ok":false,"error":"bad_request"})
            );
        }
    }
}
