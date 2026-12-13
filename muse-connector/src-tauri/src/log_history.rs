//! One immutable pair of log snapshots per open history dialog. Only owner
//! labels and counts cross IPC; saved exports stream from the same snapshot.
use crate::core::audit::{Audit, LogRecord};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::{self, Write},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

pub const MAX_BYTES: usize = 32 * 1024 * 1024;
pub const CSV_HEADER: &str = "\u{feff}ts,kind,category,token_id,token_name,actor,result,method,endpoint,root,path,error,message,bytes,persisted\r\n";
const SESSION_TTL: Duration = Duration::from_secs(15 * 60);

pub fn expired() -> String {
    crate::profile::msg(
        "日志已变化，请重新读取。",
        "Logs changed. Reload them to continue.",
        "ログが変更されました。再読み込みしてください。",
        "로그가 변경되었습니다. 다시 불러오세요.",
    )
}

#[derive(Default)]
pub struct History {
    current: Mutex<Option<Session>>,
    worker: Mutex<()>,
}

struct Session {
    id: String,
    cancel: Arc<AtomicBool>,
    expires_at: Instant,
    data: Option<Arc<Rows>>,
}

impl History {
    pub fn close(&self, id: Option<&str>) {
        let mut current = self.current.lock().unwrap_or_else(|e| e.into_inner());
        if current
            .as_ref()
            .is_some_and(|s| id.is_none_or(|i| s.id == i))
        {
            current
                .take()
                .unwrap()
                .cancel
                .store(true, Ordering::Release);
        }
    }

    pub fn begin(&self, id: String) -> Arc<AtomicBool> {
        let cancel = Arc::new(AtomicBool::new(false));
        if let Some(old) = self
            .current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .replace(Session {
                id,
                cancel: cancel.clone(),
                expires_at: Instant::now() + SESSION_TTL,
                data: None,
            })
        {
            old.cancel.store(true, Ordering::Release);
        }
        cancel
    }

    pub fn load(&self, cancel: Arc<AtomicBool>, logs: [&Audit; 2]) -> Result<Summary, String> {
        let _worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        let mut summary = Summary::default();
        let mut rows = Vec::new();
        let mut owners: BTreeMap<String, String> = BTreeMap::new();
        for (kind, log) in ["audit", "runtime"].into_iter().zip(logs) {
            if cancel.load(Ordering::Acquire) {
                return Err(expired());
            }
            let batch = log.export_cancellable(true, &cancel);
            if batch.truncated {
                summary.truncated.push(kind);
            }
            if let Some(error) = batch.error {
                summary.errors.insert(kind, error);
            }
            rows.reserve_exact(batch.entries.len());
            for (n, record) in batch.entries.into_iter().enumerate() {
                if n % 256 == 0 && cancel.load(Ordering::Acquire) {
                    return Err(expired());
                }
                let meta = parse_row_meta(&record);
                if kind == "audit" {
                    let key = if !meta.token_id.is_empty() {
                        Some(format!("id:{}", meta.token_id))
                    } else if !meta.token_name.is_empty() {
                        Some(format!("name:{}", meta.token_name))
                    } else {
                        None
                    };
                    if let Some(key) = key
                        && key.len() <= 512
                        && meta.token_name.len() <= 512
                    {
                        // Prefer the latest non-empty display name rather than locking in
                        // an empty name from an earlier row before `/client/identity`.
                        if let Some(existing) = owners.get_mut(&key) {
                            if !meta.token_name.is_empty() {
                                *existing = meta.token_name.clone();
                            }
                        } else if owners.len() < 4096 {
                            owners.insert(key, meta.token_name.clone());
                        }
                    }
                }
                rows.push(Row { record, meta });
            }
        }
        summary.owners = owners;
        let mut current = self.current.lock().unwrap_or_else(|e| e.into_inner());
        let active = current
            .as_mut()
            .filter(|s| Arc::ptr_eq(&s.cancel, &cancel))
            .ok_or_else(expired)?;
        active.expires_at = Instant::now() + SESSION_TTL;
        active.data = Some(Arc::new(Rows { rows, cancel }));
        Ok(summary)
    }

    pub fn get(&self, id: &str) -> Result<Arc<Rows>, String> {
        let mut current = self.current.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if current.as_ref().is_some_and(|s| s.expires_at <= now) {
            if let Some(old) = current.take() {
                old.cancel.store(true, Ordering::Release);
            }
            return Err(expired());
        }
        let session = current
            .as_mut()
            .filter(|s| s.id == id)
            .ok_or_else(expired)?;
        session.expires_at = now + SESSION_TTL;
        session.data.clone().ok_or_else(expired)
    }

    pub fn preview(&self, filter: &Filter) -> Result<Preview, String> {
        let _worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        let rows = self.get(&filter.id)?;
        let selected = rows.select(filter)?;
        Ok(Preview {
            count: selected.len(),
            unsaved: selected.iter().any(|r| !r.record.persisted),
        })
    }
}

#[derive(Default, Serialize)]
pub struct Summary {
    errors: BTreeMap<&'static str, String>,
    truncated: Vec<&'static str>,
    owners: BTreeMap<String, String>,
}

#[derive(Deserialize, Default)]
pub struct Filter {
    pub id: String,
    scope: String,
    token: String,
    query: String,
    start: Option<i64>,
    result: String,
}

#[derive(Serialize)]
pub struct Preview {
    pub count: usize,
    unsaved: bool,
}

pub struct Rows {
    rows: Vec<Row>,
    cancel: Arc<AtomicBool>,
}

struct Row {
    record: LogRecord,
    meta: RowMeta,
}

struct RowMeta {
    time: Option<i64>,
    token_id: String,
    token_name: String,
    failed: bool,
    is_exec: bool,
    is_approval: bool,
    is_files: bool,
}

fn field<'a>(obj: &'a Value, k: &str) -> &'a str {
    obj[k].as_str().unwrap_or("")
}

fn parse_row_meta(record: &LogRecord) -> RowMeta {
    let obj = serde_json::from_str::<Value>(&record.text).unwrap_or_default();
    let time = obj
        .get("ts")
        .and_then(Value::as_str)
        .and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok())
        .map(|d| d.timestamp_millis());
    let token_id = field(&obj, "token_id").trim().to_owned();
    let token_name = field(&obj, "token_name").trim().to_owned();
    let code = obj["code"]
        .as_u64()
        .or_else(|| field(&obj, "code").parse().ok())
        .unwrap_or(0);
    let failed = code >= 400 || matches!(field(&obj, "level"), "error" | "warning" | "warn");
    let endpoint = field(&obj, "endpoint");
    let path = field(&obj, "path");
    let exec = endpoint.starts_with("/agent/v1/exec");
    let is_approval = matches!(
        endpoint,
        "/internal/approval-expired" | "/internal/timed-grant" | "/internal/timed-grant-expired"
    ) || endpoint.starts_with("/approval/")
        || (exec
            && (code == 202
                || (code == 403 && path.contains("denied:"))
                || [
                    "[approved_once]",
                    "[approved_session]",
                    "[timed_sandbox]",
                    "[timed_full]",
                ]
                .iter()
                .any(|s| path.contains(s))));
    let is_exec = exec || is_approval || endpoint == "/internal/exec-abort";
    let is_files = matches!(
        endpoint,
        "/api/list"
            | "/api/read"
            | "/api/write"
            | "/api/mkdir"
            | "/agent/v1/list"
            | "/agent/v1/read"
            | "/agent/v1/write"
            | "/agent/v1/mkdir"
            | "/agent/v1/search"
            | "/agent/v1/locations/desktop"
    );
    RowMeta {
        time,
        token_id,
        token_name,
        failed,
        is_exec,
        is_approval,
        is_files,
    }
}

impl Filter {
    #[cfg(test)]
    pub fn all_for_test() -> Self {
        Self {
            id: "test".into(),
            scope: "all".into(),
            token: "all".into(),
            result: "all".into(),
            ..Default::default()
        }
    }

    fn matches(&self, row: &Row, lowered_query: &str) -> bool {
        let e = &row.record;
        let m = &row.meta;
        if self
            .start
            .is_some_and(|start| m.time.is_none_or(|t| t < start))
            || (self.scope != "all" && (self.scope == "runtime") != (e.kind == "runtime"))
            || (e.kind == "runtime" && self.token != "all")
            || (!lowered_query.is_empty() && !e.text.to_lowercase().contains(lowered_query))
        {
            return false;
        }
        if self.token != "all" {
            let matched = if let Some(target_id) = self.token.strip_prefix("id:") {
                !target_id.is_empty() && m.token_id == target_id
            } else if let Some(target_name) = self.token.strip_prefix("name:") {
                !target_name.is_empty() && m.token_id.is_empty() && m.token_name == target_name
            } else {
                false
            };
            if !matched {
                return false;
            }
        }
        if self.result != "all" && (self.result == "errors") != m.failed {
            return false;
        }
        match self.scope.as_str() {
            "all" | "audit" | "runtime" => true,
            "approvals" => m.is_approval,
            "exec" => m.is_exec,
            "files" => m.is_files,
            _ => false,
        }
    }
}

impl Rows {
    fn select(&self, filter: &Filter) -> Result<Vec<&Row>, String> {
        let lowered_query = filter.query.to_lowercase();
        let mut selected = Vec::with_capacity(self.rows.len());
        for (i, row) in self.rows.iter().enumerate() {
            if i % 256 == 0 && self.cancel.load(Ordering::Acquire) {
                return Err(expired());
            }
            if filter.matches(row, &lowered_query) {
                selected.push(row);
            }
        }
        if filter.scope == "all" && filter.token == "all" {
            selected.sort_unstable_by_key(|r| {
                (
                    r.meta.time.unwrap_or(0),
                    r.record.kind == "runtime",
                    r.record.seq,
                )
            });
        }
        Ok(selected)
    }

    pub fn write(
        &self,
        filter: &Filter,
        format: &str,
        mut out: impl Write,
        redact: impl Fn(&str) -> String,
    ) -> io::Result<()> {
        let rows = self
            .select(filter)
            .map_err(|_| io::Error::from(io::ErrorKind::Interrupted))?;
        let mut chunk = String::new();
        let mut total = 0usize;
        let flush =
            |chunk: &mut String, total: &mut usize, out: &mut dyn Write| -> io::Result<()> {
                if self.cancel.load(Ordering::Acquire) {
                    return Err(io::ErrorKind::Interrupted.into());
                }
                *total += chunk.len();
                if *total > MAX_BYTES {
                    return Err(io::ErrorKind::FileTooLarge.into());
                }
                out.write_all(chunk.as_bytes())?;
                chunk.clear();
                Ok(())
            };
        let combined = filter.scope == "all";
        for row in rows {
            if format == "jsonl" {
                format_jsonl_row(&row.record, combined, &redact, &mut chunk);
            } else {
                format_csv_row(&row.record, &redact, &mut chunk);
            }
            if chunk.len() >= 128 * 1024 {
                flush(&mut chunk, &mut total, &mut out)?;
            }
        }
        flush(&mut chunk, &mut total, &mut out)
    }
}

fn format_jsonl_row(
    e: &LogRecord,
    combined: bool,
    redact: &impl Fn(&str) -> String,
    out: &mut String,
) {
    let redacted = redact(&e.text);
    match serde_json::from_str::<Value>(&redacted) {
        Ok(Value::Object(mut map)) => {
            if combined {
                // Use a JSON map so an existing `"kind"` field never creates duplicate keys.
                map.insert("kind".into(), Value::String(e.kind.clone()));
                if let Ok(line) = serde_json::to_string(&Value::Object(map)) {
                    out.push_str(&line);
                } else {
                    out.push_str(&redacted);
                }
            } else {
                out.push_str(&redacted);
            }
        }
        _ => {
            let mut value = serde_json::json!({ "message": redacted });
            if combined {
                value["kind"] = Value::String(e.kind.clone());
            }
            out.push_str(&value.to_string());
        }
    }
    out.push('\n');
}

fn format_csv_row(e: &LogRecord, redact: &impl Fn(&str) -> String, out: &mut String) {
    let obj = serde_json::from_str::<Value>(&e.text).unwrap_or_default();
    for (i, k) in [
        "ts",
        "kind",
        "category",
        "token_id",
        "token_name",
        "actor",
        "result",
        "method",
        "endpoint",
        "root",
        "path",
        "error",
        "message",
        "bytes",
        "persisted",
    ]
    .iter()
    .enumerate()
    {
        if i != 0 {
            out.push(',');
        }
        let raw_cell = match *k {
            "kind" => e.kind.clone(),
            "persisted" => e.persisted.to_string(),
            "message" if !obj.is_object() => e.text.clone(),
            _ => {
                let value = if *k == "result" {
                    obj.get("code").or_else(|| obj.get("level"))
                } else {
                    obj.get(*k)
                };
                match value {
                    Some(Value::String(v)) => v.clone(),
                    Some(Value::Number(v)) => v.to_string(),
                    _ if *k == "result" => "—".into(),
                    _ => String::new(),
                }
            }
        };
        // Redact cell values BEFORE CSV escaping so paths containing commas never
        // leak suffixes past hard-stop delimiters or corrupt CSV quoting.
        let clean = redact(&raw_cell);
        out.push_str(&crate::csv_escape_cell(&clean));
    }
    out.push_str("\r\n");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_owners_and_both_formats_share_one_redacted_read_boundary() {
        let dir = std::env::temp_dir().join(crate::core::token::generate());
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("audit.log");
        std::fs::write(
            &path,
            concat!(
                "{\"ts\":\"2026-12-12T00:00:00Z\",\"token_id\":\"A\",\"token_name\":\"\",\"endpoint\":\"/agent/v1/read\",\"path\":\"needle,HIDE\",\"code\":403,\"kind\":\"custom\"}\n",
                "{\"ts\":\"2026-12-12T00:00:01Z\",\"token_id\":\"A\",\"token_name\":\"RenamedMuse\",\"endpoint\":\"/agent/v1/read\",\"path\":\"ok\",\"code\":200}\n",
                "{\"ts\":\"2026-12-12T00:00:02Z\",\"token_name\":\"legacy\",\"endpoint\":\"/agent/v1/exec\",\"code\":202}\n"
            ),
        )
        .unwrap();
        let (audit, _) = Audit::new(path.clone(), 10000, 3);
        audit.protect_secret("HIDE");
        let runtime = Audit::runtime(dir.join("runtime.log"));
        runtime.runtime_entry("warning", "test");
        let history = History::default();
        let cancel = history.begin("test".into());
        let summary = history.load(cancel, [&audit, &runtime]).unwrap();
        assert_eq!(
            summary.owners.get("id:A").map(String::as_str),
            Some("RenamedMuse")
        );
        assert_eq!(
            summary.owners.get("name:legacy").map(String::as_str),
            Some("legacy")
        );

        let mut filter = Filter::all_for_test();
        assert_eq!(history.preview(&filter).unwrap().count, 4);

        // Empty id:/name: must never wildcard-match rows.
        filter.token = "id:".into();
        assert_eq!(history.preview(&filter).unwrap().count, 0);
        filter.token = "name:".into();
        assert_eq!(history.preview(&filter).unwrap().count, 0);

        // Combined JSONL must not produce duplicate `"kind"` keys.
        filter = Filter::all_for_test();
        let rows = history.get("test").unwrap();
        let mut out = vec![];
        rows.write(&filter, "jsonl", &mut out, str::to_owned)
            .unwrap();
        let text = String::from_utf8(out).unwrap();
        assert_eq!(text.lines().count(), 4);
        assert!(!text.contains("HIDE"));
        for line in text.lines() {
            assert_eq!(line.matches("\"kind\":").count(), 1, "line={line}");
        }

        // Uppercase query is normalized in Rust and CSV redacts before escaping.
        filter.scope = "files".into();
        filter.token = "id:A".into();
        filter.result = "errors".into();
        filter.query = "NEEDLE".into();
        assert_eq!(history.preview(&filter).unwrap().count, 1);
        let mut csv = vec![];
        rows.write(&filter, "csv", &mut csv, |s| s.replace("needle", "clean"))
            .unwrap();
        let csv_text = String::from_utf8(csv).unwrap();
        assert!(csv_text.contains("\"clean,"));

        history.close(None);
        assert!(history.preview(&filter).is_err());
        assert!(
            rows.write(&filter, "csv", io::sink(), str::to_owned)
                .is_err()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn history_handles_session_expiry_archive_errors_csv_injection_and_unc_redaction() {
        let dir = std::env::temp_dir().join(format!(
            "muse-history-edge-{}",
            crate::core::token::generate()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("audit.log");
        let bad_archive = dir.join("audit.log.1");
        // Replace rotated archive `.1` with a directory to force an archive read error.
        std::fs::create_dir(&bad_archive).unwrap();
        std::fs::write(
            &path,
            concat!(
                "{\"ts\":\"2026-12-12T00:00:00Z\",\"token_id\":\"A\",\"endpoint\":\"/agent/v1/read\",\"path\":\"=HYPERLINK(\\\"https://evil\\\")\",\"code\":200}\n",
                "{\"ts\":\"2026-12-12T00:00:01Z\",\"token_id\":\"A\",\"endpoint\":\"/agent/v1/read\",\"path\":\"\\\\\\\\nas-corp\\\\secret\\\\q4.xlsx\",\"code\":200}\n"
            ),
        )
        .unwrap();

        let (audit, _) = Audit::new(path, 1024 * 1024, 3);
        let runtime = Audit::runtime(dir.join("runtime.log"));
        let history = History::default();
        let cancel = history.begin("sess-1".into());
        let summary = history.load(cancel, [&audit, &runtime]).unwrap();
        assert!(
            summary.errors.contains_key("audit"),
            "unreadable rotated archive must surface an audit error in summary"
        );

        let mut filter = Filter::all_for_test();
        filter.id = "sess-1".into();
        let rows = history.get("sess-1").unwrap();
        let literals = vec![r"\\nas-corp\secret".to_owned()];
        let mut csv = Vec::new();
        rows.write(&filter, "csv", &mut csv, |chunk| {
            crate::core::audit::redact_export_private(chunk, &literals)
        })
        .unwrap();
        let csv_text = String::from_utf8(csv).unwrap();
        assert!(
            csv_text.contains("\"'=HYPERLINK("),
            "CSV formula prefix must be neutralized: {csv_text}"
        );
        assert!(
            !csv_text.contains("nas-corp"),
            "UNC network_roots literal must be redacted: {csv_text}"
        );

        // Expire the session TTL and verify `get()` fails closed.
        {
            let mut cur = history.current.lock().unwrap();
            cur.as_mut().unwrap().expires_at = Instant::now() - Duration::from_secs(1);
        }
        assert!(history.get("sess-1").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
