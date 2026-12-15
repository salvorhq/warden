use crate::protocol::{AttachmentArgs, Filter, ReadArgs, SinceArgs, chat_jid, message_id, normalize, time_seconds};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use chrono::{DateTime, SecondsFormat};
use rusqlite::{
    Connection, OpenFlags, Row, functions::FunctionFlags, params_from_iter,
    types::Value as SqlValue,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::Read,
    path::{Component, Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type Result<T> = rusqlite::Result<T>;
const CHAT_FILTER: &str = "s.ZSESSIONTYPE IN (0, 1) AND COALESCE(s.ZHIDDEN, 0) = 0 AND COALESCE(s.ZREMOVED, 0) = 0 AND s.ZCONTACTJID IS NOT NULL";
const FROM: &str = "FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION LEFT JOIN ZWAGROUPMEMBER g ON g.Z_PK = m.ZGROUPMEMBER LEFT JOIN ZWAMEDIAITEM mi ON mi.Z_PK = m.ZMEDIAITEM";
/// image (1), video (2), audio (3: voice notes and audio files) and document (8) messages with a local file.
const MEDIA_TYPES: &str = "m.ZMESSAGETYPE IN (1, 2, 3, 8) AND mi.ZMEDIALOCALPATH IS NOT NULL AND mi.ZMEDIALOCALPATH <> ''";
const COLUMNS: &str = "m.Z_PK AS pk, m.ZSTANZAID AS stanza, m.ZTEXT AS text, m.ZMESSAGETYPE AS messageType, mi.Z_PK AS mediaPk, mi.ZMEDIALOCALPATH AS mediaPath, mi.ZFILESIZE AS mediaSize, mi.ZTITLE AS mediaTitle, m.ZMESSAGEDATE AS date, m.ZISFROMME AS fromMe, m.ZFROMJID AS fromJid, m.ZPUSHNAME AS pushName, s.ZCONTACTJID AS chatJid, s.ZPARTNERNAME AS chatName, s.ZSESSIONTYPE AS sessionType, s.ZARCHIVED AS archived, s.ZLASTMESSAGEDATE AS chatLast, g.ZCONTACTNAME AS memberName, g.ZFIRSTNAME AS memberFirst, g.ZMEMBERJID AS memberJid";
const SCHEMA: &[(&str, &[&str])] = &[
    (
        "ZWAMESSAGE",
        &[
            "Z_PK",
            "ZTEXT",
            "ZMESSAGEDATE",
            "ZISFROMME",
            "ZFROMJID",
            "ZPUSHNAME",
            "ZSTANZAID",
            "ZCHATSESSION",
            "ZGROUPMEMBER",
            "ZMESSAGETYPE",
            "ZMEDIAITEM",
        ],
    ),
    (
        "ZWACHATSESSION",
        &[
            "Z_PK",
            "ZCONTACTJID",
            "ZPARTNERNAME",
            "ZSESSIONTYPE",
            "ZARCHIVED",
            "ZHIDDEN",
            "ZREMOVED",
            "ZLASTMESSAGEDATE",
        ],
    ),
    (
        "ZWAGROUPMEMBER",
        &["Z_PK", "ZMEMBERJID", "ZCONTACTNAME", "ZFIRSTNAME"],
    ),
    (
        "ZWAMEDIAITEM",
        &["Z_PK", "ZMEDIALOCALPATH", "ZFILESIZE", "ZTITLE"],
    ),
];
fn text_filter() -> String {
    format!("m.ZTEXT IS NOT NULL AND m.ZTEXT <> '' AND m.ZMESSAGETYPE IN (0, 7) AND {CHAT_FILTER}")
}
/// Text and link messages, plus media messages with a local file.
fn message_filter() -> String {
    format!("((m.ZTEXT IS NOT NULL AND m.ZTEXT <> '' AND m.ZMESSAGETYPE IN (0, 7)) OR ({MEDIA_TYPES})) AND {CHAT_FILTER}")
}
fn iso(seconds: f64) -> Result<String> {
    if !seconds.is_finite() {
        return Err(rusqlite::Error::InvalidQuery);
    }
    DateTime::from_timestamp_millis(((seconds + 978_307_200.0) * 1000.0).round() as i64)
        .map(|t| t.to_rfc3339_opts(SecondsFormat::AutoSi, true))
        .ok_or(rusqlite::Error::InvalidQuery)
}
fn phone(jid: &str) -> Option<String> {
    let number = jid.strip_suffix("@s.whatsapp.net")?;
    ((6..=20).contains(&number.len()) && number.bytes().all(|b| b.is_ascii_digit()))
        .then(|| format!("+{number}"))
}
fn first_text(values: &[Option<String>]) -> Option<String> {
    values
        .iter()
        .flatten()
        .map(|s| s.trim())
        .find(|s| !s.is_empty())
        .map(String::from)
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRef {
    uri: String,
    name: String,
    kind: &'static str,
    archived: bool,
    last_message_at: Option<String>,
}
impl ChatRef {
    fn new(
        jid: &str,
        name: Option<String>,
        kind: i64,
        archived: Option<i64>,
        last: Option<f64>,
    ) -> Result<Self> {
        Ok(Self {
            uri: format!("whatsapp://chat/{jid}"),
            name: first_text(&[name])
                .or_else(|| phone(jid))
                .unwrap_or_else(|| jid.into()),
            kind: if kind == 1 { "group" } else { "person" },
            archived: archived == Some(1),
            last_message_at: last.map(iso).transpose()?,
        })
    }
}
#[derive(Serialize)]
pub struct Attachment {
    item: i64,
    name: String,
    #[serde(rename = "type")]
    kind: &'static str,
    size: Option<i64>,
}
#[derive(Serialize)]
pub struct Message {
    uri: String,
    chat: String,
    from: String,
    at: String,
    text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    attachments: Vec<Attachment>,
}
/// The file name for a media item. A document keeps its title. Other media use the stored file name.
fn media_name(message_type: i64, path: &str, title: Option<&str>) -> String {
    let stored = path.rsplit('/').next().unwrap_or_default();
    match title.map(str::trim) {
        Some(title) if message_type == 8 && !title.is_empty() => title.into(),
        _ => stored.into(),
    }
}
struct MessageRow {
    pk: i64,
    stanza: Option<String>,
    text: Option<String>,
    message_type: Option<i64>,
    media_pk: Option<i64>,
    media_path: Option<String>,
    media_size: Option<i64>,
    media_title: Option<String>,
    date: f64,
    from_me: Option<i64>,
    from_jid: Option<String>,
    push_name: Option<String>,
    chat_jid: String,
    chat_name: Option<String>,
    session_type: i64,
    archived: Option<i64>,
    chat_last: Option<f64>,
    member_name: Option<String>,
    member_first: Option<String>,
    member_jid: Option<String>,
}
impl MessageRow {
    fn parse(r: &Row<'_>) -> Result<Self> {
        Ok(Self {
            pk: r.get("pk")?,
            stanza: r.get("stanza")?,
            text: r.get("text")?,
            message_type: r.get("messageType")?,
            media_pk: r.get("mediaPk")?,
            media_path: r.get("mediaPath")?,
            media_size: r.get("mediaSize")?,
            media_title: r.get("mediaTitle")?,
            date: r.get("date")?,
            from_me: r.get("fromMe")?,
            from_jid: r.get("fromJid")?,
            push_name: r.get("pushName")?,
            chat_jid: r.get("chatJid")?,
            chat_name: r.get("chatName")?,
            session_type: r.get("sessionType")?,
            archived: r.get("archived")?,
            chat_last: r.get("chatLast")?,
            member_name: r.get("memberName")?,
            member_first: r.get("memberFirst")?,
            member_jid: r.get("memberJid")?,
        })
    }
    fn chat(&self) -> Result<ChatRef> {
        ChatRef::new(
            &self.chat_jid,
            self.chat_name.clone(),
            self.session_type,
            self.archived,
            self.chat_last,
        )
    }
    fn message(self) -> Result<Message> {
        let message_type = self.message_type.unwrap_or(0);
        let attachments = match (&self.media_pk, &self.media_path) {
            (Some(item), Some(path)) if [1, 2, 3, 8].contains(&message_type) && !path.is_empty() => vec![Attachment {
                item: *item,
                name: media_name(message_type, path, self.media_title.as_deref()),
                kind: "",
                size: self.media_size.filter(|n| *n >= 0),
            }],
            _ => Vec::new(),
        };
        // An image or video caption is the media title. A document title is its file name.
        // A voice note or an audio file has no caption.
        let text = self
            .text
            .filter(|t| !t.is_empty() && message_type != 3)
            .or_else(|| if [1, 2].contains(&message_type) { self.media_title.clone() } else { None })
            .unwrap_or_default();
        let from = if self.from_me == Some(1) {
            "me".into()
        } else if self.session_type == 1 {
            first_text(&[self.member_name, self.member_first, self.push_name])
                .or_else(|| self.member_jid.as_deref().and_then(phone))
                .or_else(|| self.from_jid.as_deref().and_then(phone))
                .unwrap_or_else(|| "unknown".into())
        } else {
            first_text(&[self.chat_name, self.push_name])
                .or_else(|| self.from_jid.as_deref().and_then(phone))
                .or_else(|| phone(&self.chat_jid))
                .unwrap_or_else(|| "unknown".into())
        };
        let chat = format!("whatsapp://chat/{}", self.chat_jid);
        let id = self
            .stanza
            .filter(|s| {
                !s.is_empty()
                    // Numeric pk-* is reserved for row IDs, so every emitted URI is unambiguous.
                    && !s.strip_prefix("pk-").is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
                    && s.len() <= 128
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
            })
            .unwrap_or_else(|| format!("pk-{}", self.pk));
        Ok(Message {
            uri: format!("{chat}/msg/{id}"),
            chat,
            from,
            at: iso(self.date)?,
            text,
            attachments,
        })
    }
}
fn query_messages(db: &Connection, sql: &str, params: &[SqlValue]) -> Result<Vec<MessageRow>> {
    db.prepare(sql)?
        .query_map(params_from_iter(params), MessageRow::parse)?
        .collect()
}
fn messages(rows: Vec<MessageRow>) -> Result<Vec<Message>> {
    rows.into_iter().map(MessageRow::message).collect()
}
fn push_time(
    where_sql: &mut Vec<String>,
    params: &mut Vec<SqlValue>,
    column: &str,
    time: &Option<String>,
) {
    if let Some(time) = time {
        where_sql.push(format!("m.ZMESSAGEDATE {column} ?"));
        params.push(SqlValue::Real(time_seconds(time).expect("validated time")));
    }
}
fn scope(where_sql: &mut Vec<String>, params: &mut Vec<SqlValue>, chats: &Option<Vec<String>>) {
    if let Some(chats) = chats {
        where_sql.push("s.ZCONTACTJID IN (SELECT value FROM json_each(?))".into());
        params.push(SqlValue::Text(
            serde_json::to_string(&chats.iter().filter_map(|c| chat_jid(c)).collect::<Vec<_>>())
                .expect("strings serialize"),
        ));
    }
}
fn match_filter(f: &Filter) -> (String, Vec<SqlValue>) {
    let mut clauses = vec![message_filter()];
    let mut params = Vec::new();
    // a term also matches an image or video caption. A document title is a file name, so it does not match.
    // A voice note shows no text, so its ZTEXT does not match either.
    for term in &f.terms {
        clauses.push("((COALESCE(m.ZMESSAGETYPE, 0) <> 3 AND wd_contains(m.ZTEXT, ?) = 1) OR (m.ZMESSAGETYPE IN (1, 2) AND wd_contains(mi.ZTITLE, ?) = 1))".into());
        params.push(SqlValue::Text(term.clone()));
        params.push(SqlValue::Text(term.clone()));
    }
    scope(&mut clauses, &mut params, &f.chats);
    push_time(&mut clauses, &mut params, ">=", &f.since);
    push_time(&mut clauses, &mut params, "<=", &f.until);
    if let Some(from) = &f.from {
        let who = normalize(from.trim());
        if who == "me" {
            clauses.push("m.ZISFROMME = 1".into());
        } else {
            let digits: String = from.chars().filter(char::is_ascii_digit).collect();
            let number = if digits.len() >= 6 {
                digits
            } else {
                String::new()
            };
            clauses.push("COALESCE(m.ZISFROMME, 0) = 0 AND (wd_contains(g.ZCONTACTNAME, ?) = 1 OR wd_contains(g.ZFIRSTNAME, ?) = 1 OR wd_contains(m.ZPUSHNAME, ?) = 1 OR (s.ZSESSIONTYPE = 0 AND wd_contains(s.ZPARTNERNAME, ?) = 1) OR (? <> '' AND (instr(COALESCE(m.ZFROMJID, ''), ?) > 0 OR instr(COALESCE(g.ZMEMBERJID, ''), ?) > 0 OR (s.ZSESSIONTYPE = 0 AND instr(s.ZCONTACTJID, ?) > 0))))".into());
            for _ in 0..4 {
                params.push(SqlValue::Text(who.clone()));
            }
            for _ in 0..4 {
                params.push(SqlValue::Text(number.clone()));
            }
        }
    }
    (clauses.join(" AND "), params)
}

pub struct Reader {
    path: PathBuf,
}
impl Reader {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }
    fn open(&self) -> Result<Connection> {
        let db = Connection::open_with_flags(
            &self.path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.create_scalar_function(
            "wd_contains",
            2,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let text = ctx.get::<Option<String>>(0)?;
                let term = ctx.get::<String>(1)?;
                Ok(text.is_some_and(|s| normalize(&s).contains(&term)))
            },
        )?;
        Ok(db)
    }
    pub fn check(&self) -> Value {
        let fail = |cause: &str, detail: &str| json!({"ok":false,"cause":cause,"detail":detail});
        if let Err(error) = File::open(&self.path) {
            return match error.kind() {
                std::io::ErrorKind::NotFound => {
                    fail("missing", "The WhatsApp database file does not exist.")
                }
                std::io::ErrorKind::PermissionDenied => fail(
                    "permission",
                    "macOS blocked access to the WhatsApp database. Give Full Disk Access to the warden-whatsapp-reader program.",
                ),
                _ => fail("unreadable", "The WhatsApp database cannot be read."),
            };
        }
        let checked = (|| -> Result<Value> {
            let db = self.open()?;
            let mut missing = Vec::new();
            for (table, columns) in SCHEMA {
                let have: Vec<String> = db
                    .prepare(&format!("PRAGMA table_info({table})"))?
                    .query_map([], |r| r.get(1))?
                    .collect::<Result<_>>()?;
                for column in *columns {
                    if !have.iter().any(|c| c == column) {
                        missing.push(format!("{table}.{column}"));
                    }
                }
            }
            if !missing.is_empty() {
                return Ok(fail(
                    "schema",
                    &format!(
                        "WhatsApp changed its database format. Missing: {}",
                        missing.join(", ")
                    ),
                ));
            }
            let sql = format!(
                "SELECT (SELECT COUNT(*) FROM ZWACHATSESSION s WHERE {CHAT_FILTER}), (SELECT COUNT(*) {FROM} WHERE {}), (SELECT MAX(m.ZMESSAGEDATE) {FROM} WHERE {})",
                text_filter(),
                text_filter()
            );
            let (chats, texts, last): (i64, i64, Option<f64>) =
                db.query_row(&sql, [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            Ok(
                json!({"ok":true,"chats":chats,"textMessages":texts,"lastMessageAt":last.map(iso).transpose()?}),
            )
        })();
        checked.unwrap_or_else(|_| fail("unreadable", "The WhatsApp database cannot be read. Give Full Disk Access to the warden-whatsapp-reader program."))
    }
    pub fn list_chats(&self, include_archived: bool) -> Result<Vec<ChatRef>> {
        let db = self.open()?;
        let sql = format!(
            "SELECT s.ZCONTACTJID, s.ZPARTNERNAME, s.ZSESSIONTYPE, s.ZARCHIVED, s.ZLASTMESSAGEDATE FROM ZWACHATSESSION s WHERE {CHAT_FILTER} AND (? = 1 OR COALESCE(s.ZARCHIVED, 0) = 0) ORDER BY s.ZLASTMESSAGEDATE IS NULL, s.ZLASTMESSAGEDATE DESC, s.Z_PK"
        );
        db.prepare(&sql)?
            .query_map([include_archived], |r| {
                ChatRef::new(
                    &r.get::<_, String>(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                )
            })?
            .collect()
    }
    pub fn resolve_chat(&self, name_or_uri: &str) -> Result<Vec<ChatRef>> {
        let chats = self.list_chats(true)?;
        if chat_jid(name_or_uri).is_some() {
            return Ok(chats.into_iter().filter(|c| c.uri == name_or_uri).collect());
        }
        let needle = normalize(name_or_uri.trim());
        if needle.is_empty() {
            return Ok(Vec::new());
        }
        let full: Vec<_> = chats
            .iter()
            .filter(|c| normalize(&c.name) == needle)
            .cloned()
            .collect();
        Ok(if full.is_empty() {
            chats
                .into_iter()
                .filter(|c| normalize(&c.name).starts_with(&needle))
                .collect()
        } else {
            full
        })
    }
    pub fn search(&self, filter: &Filter) -> Result<Vec<Message>> {
        let db = self.open()?;
        let (where_sql, mut params) = match_filter(filter);
        params.push(SqlValue::Integer(
            filter.limit.expect("validated limit").into(),
        ));
        messages(query_messages(
            &db,
            &format!(
                "SELECT {COLUMNS} {FROM} WHERE {where_sql} ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?"
            ),
            &params,
        )?)
    }
    pub fn count_matches(&self, filter: &Filter) -> Result<Value> {
        let db = self.open()?;
        let (where_sql, params) = match_filter(filter);
        let values = db.prepare(&format!("SELECT s.ZCONTACTJID, COUNT(*) {FROM} WHERE {where_sql} GROUP BY s.ZCONTACTJID ORDER BY s.ZCONTACTJID"))?
            .query_map(params_from_iter(&params), |r| Ok(json!({"chat":format!("whatsapp://chat/{}",r.get::<_,String>(0)?), "count":r.get::<_,i64>(1)?})))?.collect::<Result<Vec<_>>>()?;
        Ok(json!(values))
    }
    pub fn read(&self, args: &ReadArgs) -> Result<Vec<Message>> {
        let db = self.open()?;
        // The transaction makes the anchor and adjacent reads one coherent snapshot.
        db.execute_batch("BEGIN")?;
        let jid = chat_jid(&args.chat).expect("validated chat");
        let mut clauses = vec![message_filter(), "s.ZCONTACTJID = ?".into()];
        let mut params = vec![SqlValue::Text(jid.into())];
        push_time(&mut clauses, &mut params, ">=", &args.since);
        push_time(&mut clauses, &mut params, "<=", &args.until);
        let where_sql = clauses.join(" AND ");
        if let Some(around) = &args.around {
            let (anchor_jid, id) = message_id(around).expect("validated message");
            if anchor_jid != jid {
                return Ok(Vec::new());
            }
            let pk = id.strip_prefix("pk-").and_then(|s| s.parse::<i64>().ok());
            let mut anchor_params = params.clone();
            anchor_params.push(
                pk.map(SqlValue::Integer)
                    .unwrap_or_else(|| SqlValue::Text(id.into())),
            );
            let id_column = if pk.is_some() {
                "m.Z_PK"
            } else {
                "m.ZSTANZAID"
            };
            let anchor_sql = format!(
                "SELECT m.Z_PK, m.ZMESSAGEDATE {FROM} WHERE {where_sql} AND {id_column} = ?"
            );
            let anchor = db
                .prepare(&anchor_sql)?
                .query_map(params_from_iter(&anchor_params), |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?))
                })?
                .next()
                .transpose()?;
            let Some((pk, date)) = anchor else {
                return Ok(Vec::new());
            };
            let before = (args.limit - 1) / 2;
            let after = args.limit - 1 - before;
            let mut adjacent_params = params.clone();
            adjacent_params.extend([
                SqlValue::Real(date),
                SqlValue::Real(date),
                SqlValue::Integer(pk),
                SqlValue::Integer((before + 1).into()),
            ]);
            let older = query_messages(
                &db,
                &format!(
                    "SELECT {COLUMNS} {FROM} WHERE {where_sql} AND (m.ZMESSAGEDATE < ? OR (m.ZMESSAGEDATE = ? AND m.Z_PK <= ?)) ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?"
                ),
                &adjacent_params,
            )?;
            let mut newer = if after > 0 {
                *adjacent_params.last_mut().expect("limit exists") =
                    SqlValue::Integer(after.into());
                query_messages(
                    &db,
                    &format!(
                        "SELECT {COLUMNS} {FROM} WHERE {where_sql} AND (m.ZMESSAGEDATE > ? OR (m.ZMESSAGEDATE = ? AND m.Z_PK > ?)) ORDER BY m.ZMESSAGEDATE ASC, m.Z_PK ASC LIMIT ?"
                    ),
                    &adjacent_params,
                )?
            } else {
                Vec::new()
            };
            newer.reverse();
            newer.extend(older);
            return messages(newer);
        }
        params.push(SqlValue::Integer(args.limit.into()));
        messages(query_messages(
            &db,
            &format!(
                "SELECT {COLUMNS} {FROM} WHERE {where_sql} ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?"
            ),
            &params,
        )?)
    }
    pub fn since(&self, args: &SinceArgs) -> Result<Value> {
        let db = self.open()?;
        let mut clauses = vec![
            message_filter(),
            "m.ZMESSAGEDATE >= ?".into(),
            "m.ZMESSAGEDATE <= ?".into(),
            "(? = 1 OR COALESCE(s.ZARCHIVED, 0) = 0)".into(),
        ];
        let mut params = vec![
            SqlValue::Real(time_seconds(&args.time).expect("validated time")),
            SqlValue::Real(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|_| rusqlite::Error::InvalidQuery)?
                    .as_secs_f64()
                    - 978_307_200.0,
            ),
            SqlValue::Integer(args.include_archived.into()),
        ];
        scope(&mut clauses, &mut params, &args.chats);
        params.push(SqlValue::Integer(args.per_chat.into()));
        let sql = format!(
            "WITH hits AS (SELECT {COLUMNS}, ROW_NUMBER() OVER (PARTITION BY s.Z_PK ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC) AS rn, COUNT(*) OVER (PARTITION BY s.Z_PK) AS total, MIN(m.ZMESSAGEDATE) OVER (PARTITION BY s.Z_PK) AS firstDate, MAX(m.ZMESSAGEDATE) OVER (PARTITION BY s.Z_PK) AS lastDate {FROM} WHERE {}) SELECT * FROM hits WHERE rn <= ? ORDER BY lastDate DESC, chatJid, rn",
            clauses.join(" AND ")
        );
        let mut statement = db.prepare(&sql)?;
        let rows = statement.query_map(params_from_iter(&params), |r| {
            Ok((
                MessageRow::parse(r)?,
                r.get::<_, i64>("total")?,
                r.get::<_, f64>("firstDate")?,
                r.get::<_, f64>("lastDate")?,
            ))
        })?;
        let mut entries: Vec<Value> = Vec::new();
        let mut current = String::new();
        for row in rows {
            let (row, count, first, last) = row?;
            if row.chat_jid != current {
                current = row.chat_jid.clone();
                entries.push(json!({"chat":row.chat()?,"count":count,"firstAt":iso(first)?,"lastAt":iso(last)?,"messages":[]}));
            }
            entries.last_mut().expect("entry exists")["messages"]
                .as_array_mut()
                .expect("array")
                .push(json!(row.message()?));
        }
        Ok(json!(entries))
    }
    /// one media file of one visible message. The chat, the message and the item must match.
    /// The reader checks the size before it reads the file, and it reads only below the media folder.
    pub fn attachment(&self, args: &AttachmentArgs) -> Result<Value> {
        let not_found = json!({"found":false});
        let db = self.open()?;
        let (jid, id) = message_id(&args.message).expect("validated message");
        let pk = id.strip_prefix("pk-").and_then(|s| s.parse::<i64>().ok());
        let id_column = if pk.is_some() { "m.Z_PK" } else { "m.ZSTANZAID" };
        let sql = format!(
            "SELECT m.ZMESSAGETYPE, mi.ZMEDIALOCALPATH, mi.ZTITLE {FROM} WHERE {} AND s.ZCONTACTJID = ? AND {id_column} = ? AND mi.Z_PK = ? AND {MEDIA_TYPES}",
            message_filter()
        );
        let row = db
            .prepare(&sql)?
            .query_map(
                params_from_iter([
                    SqlValue::Text(jid.into()),
                    pk.map(SqlValue::Integer).unwrap_or_else(|| SqlValue::Text(id.into())),
                    SqlValue::Integer(args.item),
                ]),
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?)),
            )?
            .next()
            .transpose()?;
        let Some((message_type, relative, title)) = row else {
            return Ok(not_found);
        };
        let Some(path) = self.media_file(&relative) else {
            return Ok(not_found);
        };
        let Ok(file) = File::open(&path) else {
            return Ok(not_found);
        };
        let size = file.metadata().map_err(|_| rusqlite::Error::InvalidQuery)?.len();
        if size > args.max_bytes {
            return Ok(json!({"found":true,"tooLarge":size}));
        }
        let mut data = Vec::new();
        file.take(args.max_bytes + 1)
            .read_to_end(&mut data)
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        if data.len() as u64 > args.max_bytes {
            return Ok(json!({"found":true,"tooLarge":data.len()}));
        }
        Ok(json!({
            "found": true,
            "name": media_name(message_type, &relative, title.as_deref()),
            "type": "",
            "size": data.len(),
            "data": BASE64.encode(&data),
        }))
    }
    /// A stored path is relative to the `Message` folder next to the database. Absolute paths,
    /// parent steps and symlinks that leave the WhatsApp folder give no file.
    fn media_file(&self, relative: &str) -> Option<PathBuf> {
        let relative = Path::new(relative);
        if !relative.components().all(|c| matches!(c, Component::Normal(_))) {
            return None;
        }
        let root = self.path.parent()?.canonicalize().ok()?;
        [root.join("Message").join(relative), root.join(relative)]
            .into_iter()
            .filter_map(|candidate| candidate.canonicalize().ok())
            .find(|candidate| candidate.starts_with(&root) && candidate.is_file())
    }
}
