//! 任务空间、任务节点、事件时间线与幂等索引的原子本地持久化。

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::super::access::reject_reparse_ancestors;
use super::super::audit::now_iso;
use super::super::token;
use super::model::{
    DEFAULT_SPACE_ID, GitBaseline, HandoffFileEntry, TaskDiskUsage, TaskEvent, TaskPlan,
    TaskRecord, TaskResult, TaskSpace,
};

const SPACES_FILE: &str = "spaces.json";
const IDEMPOTENCY_FILE: &str = "idempotency-index.json";
const TASKS_DIR: &str = "tasks";
const WORKTREES_DIR: &str = "worktrees";
const HANDOFF_SUBDIR: &str = "handoff";
const MAX_IDEMPOTENCY_ENTRIES: usize = 2048;
const MAX_HANDOFF_SCAN_FILES: usize = 128;
const MAX_HANDOFF_READ_BYTES: u64 = 10 * 1024 * 1024;
const MAX_DISK_WALK_ENTRIES: usize = 20_000;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct SpacesFile {
    version: u32,
    spaces: Vec<TaskSpace>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct IdempotencyEntry {
    pub task_id: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct IdempotencyFile {
    version: u32,
    entries: HashMap<String, IdempotencyEntry>,
}

#[derive(Debug, Clone)]
pub(crate) struct TaskStore {
    root: PathBuf,
    worktrees_root: PathBuf,
}

impl TaskStore {
    pub(crate) fn new(bridge_home: &Path) -> Self {
        Self {
            root: bridge_home.join("agent-tasks"),
            worktrees_root: bridge_home.join(WORKTREES_DIR),
        }
    }

    pub(crate) fn worktree_path_for(&self, task_id: &str) -> PathBuf {
        self.worktrees_root.join(task_id)
    }

    pub(crate) fn task_dir(&self, task_id: &str) -> PathBuf {
        self.root.join(TASKS_DIR).join(task_id)
    }

    pub(crate) fn handoff_dir(&self, task_id: &str) -> PathBuf {
        self.task_dir(task_id).join(HANDOFF_SUBDIR)
    }

    pub(crate) fn ensure_handoff_dir(&self, task_id: &str) -> Result<PathBuf, String> {
        let dir = self.handoff_dir(task_id);
        fs::create_dir_all(&dir).map_err(|e| format!("failed to create handoff dir: {e}"))?;
        Ok(dir)
    }

    pub(crate) fn write_unmerged_patch(&self, task_id: &str, patch: &str) -> Result<(), String> {
        let dir = self.task_dir(task_id);
        fs::create_dir_all(&dir).map_err(|e| format!("failed to create task dir: {e}"))?;
        let path = dir.join("unmerged-changes.patch");
        fs::write(&path, patch.as_bytes())
            .map_err(|e| format!("failed to write unmerged-changes.patch: {e}"))
    }

    pub(crate) fn scan_handoff_files(&self, task_id: &str) -> Vec<HandoffFileEntry> {
        let base = self.handoff_dir(task_id);
        if !base.is_dir() {
            return Vec::new();
        }
        let mut out = Vec::new();
        let mut stack = vec![base.clone()];
        while let Some(cur) = stack.pop() {
            if out.len() >= MAX_HANDOFF_SCAN_FILES {
                break;
            }
            let Ok(rd) = fs::read_dir(&cur) else {
                continue;
            };
            for entry in rd.flatten() {
                if out.len() >= MAX_HANDOFF_SCAN_FILES {
                    break;
                }
                let path = entry.path();
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if meta.file_type().is_symlink() {
                    continue;
                }
                if meta.is_dir() {
                    stack.push(path);
                } else if meta.is_file() {
                    let Ok(rel) = path.strip_prefix(&base) else {
                        continue;
                    };
                    let rel_path = rel.to_string_lossy().replace('\\', "/");
                    let size_bytes = meta.len();
                    let sha256 = hash_file_bounded(&path, MAX_HANDOFF_READ_BYTES);
                    out.push(HandoffFileEntry {
                        rel_path,
                        size_bytes,
                        sha256,
                    });
                }
            }
        }
        out.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        out
    }

    pub(crate) fn read_handoff_file(
        &self,
        task_id: &str,
        rel_path: &str,
    ) -> Result<(Vec<u8>, String), String> {
        let normalized = rel_path.trim().replace('\\', "/");
        let trimmed = normalized.trim_matches('/');
        if trimmed.is_empty()
            || trimmed.contains('\0')
            || trimmed.contains(':')
            || trimmed
                .split('/')
                .any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            return Err("invalid handoff file path".to_owned());
        }
        let base = self.handoff_dir(task_id);
        let candidate = base.join(trimmed.replace('/', std::path::MAIN_SEPARATOR_STR));
        reject_reparse_ancestors(&candidate).map_err(|_| "unsafe handoff path".to_owned())?;
        let meta =
            fs::symlink_metadata(&candidate).map_err(|_| "handoff file not found".to_owned())?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("handoff target is not a regular file".to_owned());
        }
        if meta.len() > MAX_HANDOFF_READ_BYTES {
            return Err("handoff file exceeds 10 MiB read limit".to_owned());
        }
        let bytes =
            fs::read(&candidate).map_err(|e| format!("failed to read handoff file: {e}"))?;
        let digest = format!("sha256-{:x}", Sha256::digest(&bytes));
        Ok((bytes, digest))
    }

    pub(crate) fn read_handoff_file_bounded(
        &self,
        task_id: &str,
        rel_path: &str,
        max_bytes: usize,
    ) -> Result<(Vec<u8>, u64, bool), String> {
        use std::io::Read as _;
        let normalized = rel_path.trim().replace('\\', "/");
        let trimmed = normalized.trim_matches('/');
        if trimmed.is_empty()
            || trimmed.contains('\0')
            || trimmed.contains(':')
            || trimmed
                .split('/')
                .any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            return Err("invalid handoff file path".to_owned());
        }
        let base = self.handoff_dir(task_id);
        let candidate = base.join(trimmed.replace('/', std::path::MAIN_SEPARATOR_STR));
        reject_reparse_ancestors(&candidate).map_err(|_| "unsafe handoff path".to_owned())?;
        let meta =
            fs::symlink_metadata(&candidate).map_err(|_| "handoff file not found".to_owned())?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("handoff target is not a regular file".to_owned());
        }
        let total_size = meta.len();
        let file =
            fs::File::open(&candidate).map_err(|e| format!("failed to read handoff file: {e}"))?;
        let mut buf = Vec::new();
        file.take((max_bytes as u64).saturating_add(1))
            .read_to_end(&mut buf)
            .map_err(|e| format!("failed to read handoff file: {e}"))?;
        let truncated = buf.len() > max_bytes || total_size > max_bytes as u64;
        if buf.len() > max_bytes {
            buf.truncate(max_bytes);
        }
        Ok((buf, total_size, truncated))
    }

    pub(crate) fn compute_task_disk_usage(
        &self,
        task_id: &str,
        worktree_dir: Option<&Path>,
    ) -> TaskDiskUsage {
        let task_dir = self.task_dir(task_id);
        let handoff_dir = self.handoff_dir(task_id);
        let total_task_dir = dir_size_bounded(&task_dir);
        let handoff_bytes = dir_size_bounded(&handoff_dir);
        let record_bytes = total_task_dir.saturating_sub(handoff_bytes);
        let worktree_bytes = worktree_dir
            .filter(|p| p.exists())
            .map(dir_size_bounded)
            .unwrap_or(0);
        TaskDiskUsage {
            record_bytes,
            handoff_bytes,
            worktree_bytes,
            total_bytes: record_bytes
                .saturating_add(handoff_bytes)
                .saturating_add(worktree_bytes),
        }
    }

    pub(crate) fn full_log_rel_path(&self, task_id: &str) -> String {
        format!("agent-tasks/tasks/{task_id}/events.jsonl")
    }

    fn ensure_base_dirs(&self) -> Result<(), String> {
        fs::create_dir_all(self.root.join(TASKS_DIR))
            .map_err(|e| format!("failed to create agent-tasks directory: {e}"))
    }

    pub(crate) fn load_all(
        &self,
    ) -> (
        Vec<TaskSpace>,
        HashMap<String, TaskRecord>,
        HashMap<String, GitBaseline>,
        HashMap<String, IdempotencyEntry>,
    ) {
        let mut spaces = self.load_spaces();
        if !spaces.iter().any(|s| s.space_id == DEFAULT_SPACE_ID) {
            let now = now_iso();
            spaces.insert(
                0,
                TaskSpace {
                    space_id: DEFAULT_SPACE_ID.to_owned(),
                    name: "Default".to_owned(),
                    description: None,
                    default_root: None,
                    default_cwd_rel: None,
                    archived: false,
                    created_at: now.clone(),
                    updated_at: now,
                },
            );
        }

        let mut tasks = HashMap::new();
        let mut baselines = HashMap::new();
        let tasks_dir = self.root.join(TASKS_DIR);
        if let Ok(read_dir) = fs::read_dir(&tasks_dir) {
            for entry in read_dir.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                let meta_path = path.join("meta.json");
                let Ok(raw) = fs::read_to_string(&meta_path) else {
                    continue;
                };
                let Ok(record) = serde_json::from_str::<TaskRecord>(&raw) else {
                    continue;
                };
                let baseline_path = path.join("git-baseline.json");
                if let Ok(b_raw) = fs::read_to_string(&baseline_path)
                    && let Ok(baseline) = serde_json::from_str::<GitBaseline>(&b_raw)
                {
                    baselines.insert(record.task_id.clone(), baseline);
                }
                tasks.insert(record.task_id.clone(), record);
            }
        }

        let idempotency = self.load_idempotency();
        (spaces, tasks, baselines, idempotency)
    }

    fn load_spaces(&self) -> Vec<TaskSpace> {
        let path = self.root.join(SPACES_FILE);
        let Ok(raw) = fs::read_to_string(&path) else {
            return Vec::new();
        };
        serde_json::from_str::<SpacesFile>(&raw)
            .map(|f| f.spaces)
            .unwrap_or_default()
    }

    pub(crate) fn save_spaces(&self, spaces: &[TaskSpace]) -> Result<(), String> {
        self.ensure_base_dirs()?;
        let payload = SpacesFile {
            version: 1,
            spaces: spaces.to_vec(),
        };
        atomic_write_json(&self.root.join(SPACES_FILE), &payload)
    }

    fn load_idempotency(&self) -> HashMap<String, IdempotencyEntry> {
        let path = self.root.join(IDEMPOTENCY_FILE);
        let Ok(raw) = fs::read_to_string(&path) else {
            return HashMap::new();
        };
        serde_json::from_str::<IdempotencyFile>(&raw)
            .map(|f| f.entries)
            .unwrap_or_default()
    }

    pub(crate) fn save_idempotency(
        &self,
        entries: &HashMap<String, IdempotencyEntry>,
    ) -> Result<(), String> {
        self.ensure_base_dirs()?;
        let mut trimmed = entries.clone();
        if trimmed.len() > MAX_IDEMPOTENCY_ENTRIES {
            let mut items: Vec<(String, String)> = trimmed
                .iter()
                .map(|(k, v)| (k.clone(), v.created_at.clone()))
                .collect();
            items.sort_by(|a, b| a.1.cmp(&b.1));
            let remove_count = items.len().saturating_sub(MAX_IDEMPOTENCY_ENTRIES);
            for (key, _) in items.into_iter().take(remove_count) {
                trimmed.remove(&key);
            }
        }
        let payload = IdempotencyFile {
            version: 1,
            entries: trimmed,
        };
        atomic_write_json(&self.root.join(IDEMPOTENCY_FILE), &payload)
    }

    pub(crate) fn save_task_meta(&self, record: &TaskRecord) -> Result<(), String> {
        let dir = self.task_dir(&record.task_id);
        fs::create_dir_all(&dir).map_err(|e| format!("failed to create task dir: {e}"))?;
        atomic_write_json(&dir.join("meta.json"), record)
    }

    pub(crate) fn save_baseline(
        &self,
        task_id: &str,
        baseline: &GitBaseline,
    ) -> Result<(), String> {
        let dir = self.task_dir(task_id);
        fs::create_dir_all(&dir).map_err(|e| format!("failed to create task dir: {e}"))?;
        atomic_write_json(&dir.join("git-baseline.json"), baseline)
    }

    pub(crate) fn save_plan(&self, task_id: &str, plan: &TaskPlan) -> Result<(), String> {
        let dir = self.task_dir(task_id);
        fs::create_dir_all(&dir).map_err(|e| format!("failed to create task dir: {e}"))?;
        atomic_write_json(&dir.join("plan.json"), plan)
    }

    pub(crate) fn save_result(&self, task_id: &str, result: &TaskResult) -> Result<(), String> {
        let dir = self.task_dir(task_id);
        fs::create_dir_all(&dir).map_err(|e| format!("failed to create task dir: {e}"))?;
        atomic_write_json(&dir.join("result.json"), result)
    }

    pub(crate) fn append_event(&self, task_id: &str, event: &TaskEvent) -> Result<(), String> {
        let dir = self.task_dir(task_id);
        fs::create_dir_all(&dir).map_err(|e| format!("failed to create task dir: {e}"))?;
        let line = serde_json::to_string(event)
            .map_err(|e| format!("failed to serialize task event: {e}"))?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("events.jsonl"))
            .map_err(|e| format!("failed to open events.jsonl: {e}"))?;
        writeln!(file, "{line}").map_err(|e| format!("failed to append events.jsonl: {e}"))
    }

    pub(crate) fn read_events(&self, task_id: &str) -> Vec<TaskEvent> {
        let path = self.task_dir(task_id).join("events.jsonl");
        let Ok(raw) = fs::read_to_string(&path) else {
            return Vec::new();
        };
        raw.lines()
            .filter_map(|line| serde_json::from_str::<TaskEvent>(line).ok())
            .collect()
    }
}

fn hash_file_bounded(path: &Path, limit: u64) -> String {
    let Ok(meta) = fs::metadata(path) else {
        return String::new();
    };
    if meta.len() > limit {
        return "oversized".to_owned();
    }
    let Ok(bytes) = fs::read(path) else {
        return String::new();
    };
    format!("sha256-{:x}", Sha256::digest(&bytes))
}

fn dir_size_bounded(root: &Path) -> u64 {
    if !root.exists() {
        return 0;
    }
    let mut total = 0u64;
    let mut visited = 0usize;
    let mut stack = vec![root.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(rd) = fs::read_dir(&cur) else {
            continue;
        };
        for entry in rd.flatten() {
            visited += 1;
            if visited > MAX_DISK_WALK_ENTRIES {
                return total;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let bytes =
        serde_json::to_vec_pretty(value).map_err(|e| format!("failed to serialize json: {e}"))?;
    let parent = path
        .parent()
        .ok_or_else(|| "invalid target path".to_owned())?;
    let tmp_name = format!(
        ".{}.tmp-{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        token::generate()
    );
    let tmp_path = parent.join(tmp_name);
    {
        let mut file =
            fs::File::create(&tmp_path).map_err(|e| format!("failed to create temp file: {e}"))?;
        file.write_all(&bytes)
            .map_err(|e| format!("failed to write temp file: {e}"))?;
        let _ = file.sync_all();
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        // On Windows, rename over an existing file can fail in some FS states; remove and retry.
        #[cfg(windows)]
        {
            if path.exists() {
                let _ = fs::remove_file(path);
                if fs::rename(&tmp_path, path).is_ok() {
                    return Ok(());
                }
            }
        }
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("failed to replace {}: {err}", path.display()));
    }
    Ok(())
}
