//! Agent 任务总线运行时：状态机、CAS 认领锁、Plan-First 门控、澄清挂起、3 轮返工熔断、
//! Git Worktree 生命周期、空间管理与令牌紧急停用原子联动。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::watch;

use super::super::access::{ERR_NOT_AUTHORIZED, ERR_PROTECTED, Operation};
use super::super::access_runtime::AccessRuntime;
use super::super::agent_tokens::{AgentPrincipal, AgentTaskInboxMode};
use super::super::audit::{AuditEntry, now_iso};
use super::super::token;
use super::git_ops;
use super::model::{
    AgentTaskReplyAction, AgentTaskReplyRequest, AgentTaskStatus, AgentTaskStatusView,
    AgentTaskSubmitRequest, AgentTasksSnapshot, ChecklistItem, ClarificationQuestion,
    DEFAULT_APPROVAL_TTL_SECS, DEFAULT_MAX_ACTIVE_TASKS, DEFAULT_SPACE_ID, GitBaseline,
    HandoffFilePreview, MAX_PLAN_FILES, MAX_QUESTION_OPTIONS, MAX_SUMMARY_BYTES,
    PurgeArchivedOutcome, RevisionFeedback, TaskApprovalHint, TaskApprovalView, TaskDeleteOutcome,
    TaskDetailView, TaskEvent, TaskFileDiff, TaskPlan, TaskRecord, TaskResult, TaskSpace,
    TaskSpaceSummary, VerificationRun, WorkerIdentity, WorkspaceMode, sanitize_multiline,
    sanitize_single_line, truncate_utf8_bytes,
};
use super::store::{IdempotencyEntry, TaskStore};
use super::trash;

pub const MAX_TASK_WAIT_MS: u64 = 25_000;

pub trait TaskAuditSink: Send + Sync {
    fn record_task_audit(&self, entry: AuditEntry);
}

#[derive(Debug, Clone)]
pub enum TaskError {
    Disabled,
    Forbidden(String),
    Invalid(String),
    NotFound,
    Conflict(String),
    Busy(String),
    Internal(String),
}

impl TaskError {
    pub fn message(&self) -> &str {
        match self {
            Self::Disabled => "agent tasks are disabled",
            Self::Forbidden(m)
            | Self::Invalid(m)
            | Self::Conflict(m)
            | Self::Busy(m)
            | Self::Internal(m) => m,
            Self::NotFound => "task not found",
        }
    }
}

#[derive(Debug, Clone)]
pub struct PlanSubmitInput {
    pub summary: String,
    pub files_to_touch: Vec<String>,
    pub risks: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ResultSubmitInput {
    pub summary: String,
    pub checklist: Vec<ChecklistItem>,
    pub verification_runs: Vec<VerificationRun>,
    pub external_ref: Option<Value>,
    pub self_reported_usage: Option<Value>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct McpTaskSummary {
    pub task_id: String,
    pub space_id: String,
    pub title: String,
    pub goal: String,
    pub root: String,
    pub cwd: String,
    pub status: AgentTaskStatus,
    pub workspace_mode: WorkspaceMode,
    pub require_plan_review: bool,
    pub revision: u32,
    pub max_revisions: u32,
    pub claimed_by: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct McpClaimPayload {
    pub task_id: String,
    pub space_id: String,
    pub status: AgentTaskStatus,
    pub revision: u32,
    pub max_revisions: u32,
    pub effective_cwd: String,
    pub handoff_dir: String,
    pub workspace_mode: WorkspaceMode,
    pub worktree_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub space_context: Option<String>,
    pub spec: super::model::TaskSpec,
    pub boundary_notice: String,
    pub latest_revision_feedback: Option<RevisionFeedback>,
}

struct RuntimeState {
    enabled: bool,
    default_workspace_mode: WorkspaceMode,
    inbox_mode: AgentTaskInboxMode,
    max_active_tasks: usize,
    mcp_running: bool,
    mcp_port: Option<u16>,
    mcp_token_hint: Option<String>,
    spaces: Vec<TaskSpace>,
    tasks: HashMap<String, TaskRecord>,
    baselines: HashMap<String, GitBaseline>,
    idempotency: HashMap<String, IdempotencyEntry>,
    change_seq: u64,
}

pub struct AgentTaskRuntime {
    store: TaskStore,
    access: Arc<AccessRuntime>,
    state: Mutex<RuntimeState>,
    changed: Condvar,
    events_tx: watch::Sender<u64>,
    audit: OnceLock<Arc<dyn TaskAuditSink>>,
    on_approval_created: OnceLock<Arc<dyn Fn(&TaskApprovalView) + Send + Sync>>,
    on_change: OnceLock<Arc<dyn Fn() + Send + Sync>>,
}

impl AgentTaskRuntime {
    pub(crate) fn new(
        bridge_home: &Path,
        initial_enabled: bool,
        default_workspace_mode: WorkspaceMode,
        inbox_mode: AgentTaskInboxMode,
        access: Arc<AccessRuntime>,
    ) -> Arc<Self> {
        let store = TaskStore::new(bridge_home);
        let (spaces, tasks, baselines, idempotency) = store.load_all();
        let (events_tx, _) = watch::channel(0u64);
        Arc::new(Self {
            store,
            access,
            state: Mutex::new(RuntimeState {
                enabled: initial_enabled,
                default_workspace_mode,
                inbox_mode,
                max_active_tasks: DEFAULT_MAX_ACTIVE_TASKS,
                mcp_running: false,
                mcp_port: None,
                mcp_token_hint: None,
                spaces,
                tasks,
                baselines,
                idempotency,
                change_seq: 0,
            }),
            changed: Condvar::new(),
            events_tx,
            audit: OnceLock::new(),
            on_approval_created: OnceLock::new(),
            on_change: OnceLock::new(),
        })
    }

    pub fn set_audit_sink(&self, sink: Arc<dyn TaskAuditSink>) {
        let _ = self.audit.set(sink);
    }

    pub fn set_approval_notifier(&self, cb: Arc<dyn Fn(&TaskApprovalView) + Send + Sync>) {
        let _ = self.on_approval_created.set(cb);
    }

    pub fn set_on_change(&self, cb: Arc<dyn Fn() + Send + Sync>) {
        let _ = self.on_change.set(cb);
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.events_tx.subscribe()
    }

    pub fn is_enabled(&self) -> bool {
        self.state.lock().unwrap().enabled
    }

    pub fn set_enabled(&self, enabled: bool) {
        let mut st = self.state.lock().unwrap();
        if st.enabled != enabled {
            st.enabled = enabled;
            self.bump_locked(&mut st);
        }
    }

    pub fn set_default_workspace_mode(&self, mode: WorkspaceMode) {
        let mut st = self.state.lock().unwrap();
        if st.default_workspace_mode != mode {
            st.default_workspace_mode = mode;
            self.bump_locked(&mut st);
        }
    }

    pub fn set_inbox_mode(&self, mode: AgentTaskInboxMode) {
        let mut st = self.state.lock().unwrap();
        if st.inbox_mode != mode {
            st.inbox_mode = mode;
            self.bump_locked(&mut st);
        }
    }

    pub fn set_mcp_status(&self, running: bool, port: Option<u16>, token_hint: Option<String>) {
        let mut st = self.state.lock().unwrap();
        st.mcp_running = running;
        st.mcp_port = port;
        st.mcp_token_hint = token_hint;
        self.bump_locked(&mut st);
    }

    pub(crate) fn available_for(&self, principal: &AgentPrincipal) -> bool {
        if !self.state.lock().unwrap().enabled {
            return false;
        }
        let read_roots = self
            .access
            .agent_roots_for(principal, Operation::Read)
            .unwrap_or_default();
        let write_roots = self
            .access
            .agent_roots_for(principal, Operation::Write)
            .unwrap_or_default();
        write_roots.iter().any(|(alias, path)| {
            !super::super::access::is_network_path(path) && read_roots.get(alias) == Some(path)
        })
    }

    pub fn snapshot(&self) -> AgentTasksSnapshot {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        let now_ms = chrono::Utc::now().timestamp_millis();
        let spaces: Vec<TaskSpaceSummary> = st
            .spaces
            .iter()
            .map(|space| {
                let mut total = 0usize;
                let mut active = 0usize;
                let mut archived_tasks = 0usize;
                let mut awaiting_approval = 0usize;
                let mut needs_attention = 0usize;
                for task in st.tasks.values().filter(|t| t.space_id == space.space_id) {
                    if task.archived {
                        archived_tasks += 1;
                        continue;
                    }
                    total += 1;
                    if task.status.is_active() {
                        active += 1;
                    }
                    if task.status == AgentTaskStatus::AwaitingApproval {
                        awaiting_approval += 1;
                    }
                    if matches!(
                        task.status,
                        AgentTaskStatus::AwaitingApproval
                            | AgentTaskStatus::AwaitingPlanReview
                            | AgentTaskStatus::NeedsInput
                            | AgentTaskStatus::AwaitingReview
                            | AgentTaskStatus::EscalatedToUser
                    ) {
                        needs_attention += 1;
                    }
                }
                TaskSpaceSummary {
                    space: space.clone(),
                    total_tasks: total,
                    active_tasks: active,
                    archived_tasks,
                    awaiting_approval,
                    needs_attention,
                }
            })
            .collect();

        let mut pending_approvals: Vec<TaskApprovalView> = st
            .tasks
            .values()
            .filter(|t| t.status == AgentTaskStatus::AwaitingApproval)
            .map(|t| approval_view_of(t, now_ms))
            .collect();
        pending_approvals.sort_by(|a, b| a.created_at.cmp(&b.created_at));

        let archived_space_ids: std::collections::HashSet<&str> = st
            .spaces
            .iter()
            .filter(|s| s.archived)
            .map(|s| s.space_id.as_str())
            .collect();
        let archived_spaces_count = archived_space_ids.len();
        let mut archived_tasks_count = 0usize;
        let mut archived_bytes = 0u64;
        for task in st.tasks.values() {
            if task.archived || archived_space_ids.contains(task.space_id.as_str()) {
                archived_tasks_count += 1;
                let wt_dir = task
                    .managed_worktree
                    .as_ref()
                    .filter(|w| !w.cleaned)
                    .map(|w| w.worktree_dir.as_path());
                let usage = self.store.compute_task_disk_usage(&task.task_id, wt_dir);
                archived_bytes = archived_bytes.saturating_add(usage.total_bytes);
            }
        }

        let active_count = st
            .tasks
            .values()
            .filter(|t| {
                !t.archived
                    && !archived_space_ids.contains(t.space_id.as_str())
                    && t.status.is_active()
            })
            .count();
        let queued_count = st
            .tasks
            .values()
            .filter(|t| {
                !t.archived
                    && !archived_space_ids.contains(t.space_id.as_str())
                    && t.status == AgentTaskStatus::Queued
            })
            .count();
        let needs_attention_count = spaces
            .iter()
            .filter(|s| !s.space.archived)
            .map(|s| s.needs_attention)
            .sum();
        let mcp_endpoint = st
            .mcp_port
            .filter(|_| st.mcp_running)
            .map(|p| format!("http://127.0.0.1:{p}/mcp"));

        AgentTasksSnapshot {
            enabled: st.enabled,
            mcp_running: st.mcp_running,
            mcp_port: st.mcp_port,
            mcp_endpoint,
            mcp_token_hint: st.mcp_token_hint.clone(),
            default_workspace_mode: st.default_workspace_mode,
            inbox_mode: st.inbox_mode,
            spaces,
            pending_approvals,
            active_count,
            queued_count,
            needs_attention_count,
            archived_spaces_count,
            archived_tasks_count,
            archived_bytes,
        }
    }

    pub fn attention_counts(&self) -> (usize, usize) {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        if !st.enabled {
            return (0, 0);
        }
        let mut queued = 0usize;
        let mut needs_attention = 0usize;
        for task in st.tasks.values() {
            if task.archived {
                continue;
            }
            if task.status == AgentTaskStatus::Queued {
                queued += 1;
            }
            if matches!(
                task.status,
                AgentTaskStatus::AwaitingApproval
                    | AgentTaskStatus::AwaitingPlanReview
                    | AgentTaskStatus::NeedsInput
                    | AgentTaskStatus::AwaitingReview
                    | AgentTaskStatus::EscalatedToUser
            ) {
                needs_attention += 1;
            }
        }
        (queued, needs_attention)
    }

    pub fn pending_approvals(&self) -> Vec<TaskApprovalView> {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        let now_ms = chrono::Utc::now().timestamp_millis();
        let mut list: Vec<TaskApprovalView> = st
            .tasks
            .values()
            .filter(|t| t.status == AgentTaskStatus::AwaitingApproval)
            .map(|t| approval_view_of(t, now_ms))
            .collect();
        list.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        list
    }

    pub fn list_space_tasks(&self, space_id: Option<&str>) -> Vec<TaskDetailView> {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        let mut list: Vec<TaskDetailView> = st
            .tasks
            .values()
            .filter(|t| space_id.is_none_or(|sid| t.space_id == sid))
            .map(|t| self.detail_view_of(t))
            .collect();
        list.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        list
    }

    pub fn get_task_detail(&self, task_id: &str) -> Option<TaskDetailView> {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        st.tasks.get(task_id).map(|t| self.detail_view_of(t))
    }

    // ---------- Space Management ----------

    pub fn create_space(
        &self,
        name: &str,
        description: Option<&str>,
    ) -> Result<TaskSpace, TaskError> {
        let clean_name = sanitize_single_line(name, 64);
        if clean_name.is_empty() {
            return Err(TaskError::Invalid("space name is required".to_owned()));
        }
        let clean_desc = description.and_then(|d| {
            let s = sanitize_multiline(d, 2000);
            (!s.is_empty()).then_some(s)
        });
        let now = now_iso();
        let space = TaskSpace {
            space_id: format!("spc_{}", short_id()),
            name: clean_name,
            description: clean_desc,
            default_root: None,
            default_cwd_rel: None,
            archived: false,
            created_at: now.clone(),
            updated_at: now,
        };
        let mut st = self.state.lock().unwrap();
        st.spaces.push(space.clone());
        let _ = self.store.save_spaces(&st.spaces);
        self.bump_locked(&mut st);
        Ok(space)
    }

    pub fn rename_space(
        &self,
        space_id: &str,
        name: &str,
        archived: Option<bool>,
    ) -> Result<TaskSpace, TaskError> {
        let clean_name = sanitize_single_line(name, 64);
        if clean_name.is_empty() {
            return Err(TaskError::Invalid("space name is required".to_owned()));
        }
        let mut st = self.state.lock().unwrap();
        let Some(space) = st.spaces.iter_mut().find(|s| s.space_id == space_id) else {
            return Err(TaskError::NotFound);
        };
        space.name = clean_name;
        if let Some(arch) = archived
            && space.space_id != DEFAULT_SPACE_ID
        {
            space.archived = arch;
        }
        space.updated_at = now_iso();
        let updated = space.clone();
        let _ = self.store.save_spaces(&st.spaces);
        self.bump_locked(&mut st);
        Ok(updated)
    }

    pub fn update_space(
        &self,
        space_id: &str,
        name: Option<&str>,
        description: Option<&str>,
    ) -> Result<TaskSpace, TaskError> {
        let mut st = self.state.lock().unwrap();
        let Some(space) = st.spaces.iter_mut().find(|s| s.space_id == space_id) else {
            return Err(TaskError::NotFound);
        };
        if let Some(raw_name) = name
            && space.space_id != DEFAULT_SPACE_ID
        {
            let clean_name = sanitize_single_line(raw_name, 64);
            if clean_name.is_empty() {
                return Err(TaskError::Invalid("space name is required".to_owned()));
            }
            space.name = clean_name;
        }
        if let Some(raw_desc) = description {
            let clean_desc = sanitize_multiline(raw_desc, 2000);
            space.description = (!clean_desc.is_empty()).then_some(clean_desc);
        }
        space.updated_at = now_iso();
        let updated = space.clone();
        let _ = self.store.save_spaces(&st.spaces);
        self.bump_locked(&mut st);
        Ok(updated)
    }

    pub fn move_task_to_space(&self, task_id: &str, space_id: &str) -> Result<(), TaskError> {
        let mut st = self.state.lock().unwrap();
        if !st.spaces.iter().any(|s| s.space_id == space_id) {
            return Err(TaskError::NotFound);
        }
        let Some(task) = st.tasks.get_mut(task_id) else {
            return Err(TaskError::NotFound);
        };
        task.space_id = space_id.to_owned();
        task.updated_at = now_iso();
        let _ = self.store.save_task_meta(task);
        self.bump_locked(&mut st);
        Ok(())
    }

    // ---------- Muse Side: Submit / Poll / Reply / Result / Cancel ----------

    pub(crate) fn submit_task(
        &self,
        principal: &AgentPrincipal,
        req: AgentTaskSubmitRequest,
        client_ip: &str,
    ) -> Result<(u16, AgentTaskStatusView), TaskError> {
        let spec = req.validate().map_err(TaskError::Invalid)?;

        // Verify directory authorization & reject drive roots / network shares / protected dirs.
        let source_cwd = self.resolve_task_cwd(principal, &spec.root, &spec.cwd)?;

        let mut st = self.state.lock().unwrap();
        if !st.enabled {
            return Err(TaskError::Disabled);
        }
        self.expire_stale_approvals_locked(&mut st);

        // Idempotency check by (token_id, idempotency_key).
        let idem_key = format!("{}:{}", principal.token_id, spec.idempotency_key);
        if let Some(existing) = st.idempotency.get(&idem_key)
            && let Some(record) = st.tasks.get(&existing.task_id)
        {
            let view = status_view_of(record, chrono::Utc::now().timestamp_millis());
            return Ok((202, view));
        }

        let active_count = st.tasks.values().filter(|t| t.status.is_active()).count();
        if active_count >= st.max_active_tasks {
            return Err(TaskError::Busy(
                "too many active agent tasks; wait for completion or cancel an existing task"
                    .to_owned(),
            ));
        }

        // Resolve or auto-create target space.
        let space_id = self.resolve_or_create_space_locked(&mut st, &spec);
        let spec_hash = spec.compute_hash();
        let workspace_mode = spec.workspace_mode.unwrap_or(st.default_workspace_mode);
        let now = now_iso();
        let now_ms = chrono::Utc::now().timestamp_millis();

        let direct_inbox = st.inbox_mode == AgentTaskInboxMode::NotifyDirect;
        let initial_status = if direct_inbox {
            AgentTaskStatus::Queued
        } else {
            AgentTaskStatus::AwaitingApproval
        };
        let approval_expires_at_ms =
            (!direct_inbox).then_some(now_ms + (DEFAULT_APPROVAL_TTL_SECS as i64) * 1000);

        let task_id = format!("tsk_{}", short_id());
        let mut record = TaskRecord {
            task_id: task_id.clone(),
            space_id,
            token_id: principal.token_id.clone(),
            token_label: principal.display_label(),
            spec,
            spec_hash,
            status: initial_status,
            workspace_mode,
            source_cwd: source_cwd.clone(),
            effective_cwd: source_cwd,
            managed_worktree: None,
            worker: None,
            revision: 1,
            event_seq: 0,
            approval_expires_at_ms,
            approved_by: direct_inbox.then(|| "inbox:notify_direct".to_owned()),
            plan: None,
            clarifications: Vec::new(),
            revisions: Vec::new(),
            latest_result: None,
            terminal_reason: None,
            archived: false,
            archived_at: None,
            created_at: now.clone(),
            updated_at: now.clone(),
        };

        self.push_event(
            &mut record,
            "submitted",
            &format!("muse:{}", principal.display_label()),
            Some(initial_status),
            Some(if direct_inbox {
                "queued directly to local MCP inbox (notify_direct)".to_owned()
            } else {
                "awaiting local or remote approval".to_owned()
            }),
        );

        let _ = self.store.save_task_meta(&record);
        st.idempotency.insert(
            idem_key,
            IdempotencyEntry {
                task_id: task_id.clone(),
                created_at: now,
            },
        );
        let _ = self.store.save_idempotency(&st.idempotency);

        let approval_view = (initial_status == AgentTaskStatus::AwaitingApproval)
            .then(|| approval_view_of(&record, now_ms));
        let status_view = status_view_of(&record, now_ms);
        let task_title = record.spec.title.clone();
        st.tasks.insert(task_id.clone(), record);
        self.bump_locked(&mut st);
        drop(st);

        self.audit_event(
            client_ip,
            Some(principal),
            "POST",
            "/agent/v1/agent-tasks",
            Some(&task_id),
            202,
            Some(&task_title),
        );

        if let Some(ref approval) = approval_view
            && let Some(cb) = self.on_approval_created.get()
        {
            cb(approval);
        }

        Ok((202, status_view))
    }

    pub fn get_status_for(
        &self,
        token_id: &str,
        task_id: &str,
    ) -> Result<AgentTaskStatusView, TaskError> {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
        if record.token_id != token_id {
            return Err(TaskError::NotFound);
        }
        Ok(status_view_of(
            record,
            chrono::Utc::now().timestamp_millis(),
        ))
    }

    pub fn wait_for_change(
        &self,
        token_id: Option<&str>,
        task_id: &str,
        since_event: u64,
        wait_ms: u64,
    ) -> Result<AgentTaskStatusView, TaskError> {
        let capped = wait_ms.min(MAX_TASK_WAIT_MS);
        let deadline = Instant::now() + Duration::from_millis(capped);
        let mut st = self.state.lock().unwrap();
        loop {
            self.expire_stale_approvals_locked(&mut st);
            let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
            if let Some(tid) = token_id
                && record.token_id != tid
            {
                return Err(TaskError::NotFound);
            }
            if record.event_seq > since_event || record.status.is_terminal() || capped == 0 {
                return Ok(status_view_of(
                    record,
                    chrono::Utc::now().timestamp_millis(),
                ));
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(status_view_of(
                    record,
                    chrono::Utc::now().timestamp_millis(),
                ));
            }
            let remaining = deadline - now;
            let (guard, timeout_res) = self.changed.wait_timeout(st, remaining).unwrap();
            st = guard;
            if timeout_res.timed_out() {
                self.expire_stale_approvals_locked(&mut st);
                let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
                return Ok(status_view_of(
                    record,
                    chrono::Utc::now().timestamp_millis(),
                ));
            }
        }
    }

    pub fn get_result_for(&self, token_id: &str, task_id: &str) -> Result<TaskResult, TaskError> {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
        if record.token_id != token_id {
            return Err(TaskError::NotFound);
        }
        record
            .latest_result
            .clone()
            .ok_or_else(|| TaskError::Conflict("task result is not available yet".to_owned()))
    }

    pub fn reply_task(
        &self,
        token_id: Option<&str>,
        actor_label: &str,
        task_id: &str,
        req: AgentTaskReplyRequest,
    ) -> Result<AgentTaskStatusView, TaskError> {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        let record = st.tasks.get_mut(task_id).ok_or(TaskError::NotFound)?;
        if let Some(tid) = token_id
            && record.token_id != tid
        {
            return Err(TaskError::NotFound);
        }
        if record.status.is_terminal() {
            return Err(TaskError::Conflict(
                "task is already in a terminal state".to_owned(),
            ));
        }

        let now = now_iso();
        let message = req
            .message
            .as_deref()
            .map(|m| sanitize_multiline(m, 4000))
            .filter(|m| !m.is_empty());

        match req.action {
            AgentTaskReplyAction::Answer => {
                if record.status != AgentTaskStatus::NeedsInput {
                    return Err(TaskError::Conflict(
                        "task is not waiting for clarification".to_owned(),
                    ));
                }
                let answer = message.ok_or_else(|| {
                    TaskError::Invalid("message is required for answer action".to_owned())
                })?;
                if let Some(q) = record
                    .clarifications
                    .iter_mut()
                    .rev()
                    .find(|q| q.answer.is_none())
                {
                    q.answer = Some(answer.clone());
                    q.answered_by = Some(actor_label.to_owned());
                    q.answered_at = Some(now.clone());
                }
                record.status = AgentTaskStatus::Running;
                record.updated_at = now;
                self.push_event(
                    record,
                    "clarification_answered",
                    actor_label,
                    Some(AgentTaskStatus::Running),
                    Some(answer),
                );
            }
            AgentTaskReplyAction::ApprovePlan => {
                if record.status != AgentTaskStatus::AwaitingPlanReview {
                    return Err(TaskError::Conflict(
                        "task is not waiting for plan review".to_owned(),
                    ));
                }
                if let Some(plan) = record.plan.as_mut() {
                    plan.approved = Some(true);
                    plan.reviewed_at = Some(now.clone());
                    plan.reviewed_by = Some(actor_label.to_owned());
                    plan.review_note = message.clone();
                    let _ = self.store.save_plan(&record.task_id, plan);
                }
                record.status = AgentTaskStatus::Running;
                record.updated_at = now;
                self.push_event(
                    record,
                    "plan_approved",
                    actor_label,
                    Some(AgentTaskStatus::Running),
                    message,
                );
            }
            AgentTaskReplyAction::RejectPlan => {
                if record.status != AgentTaskStatus::AwaitingPlanReview {
                    return Err(TaskError::Conflict(
                        "task is not waiting for plan review".to_owned(),
                    ));
                }
                let reason = message.ok_or_else(|| {
                    TaskError::Invalid("message is required when rejecting a plan".to_owned())
                })?;
                if let Some(plan) = record.plan.as_mut() {
                    plan.approved = Some(false);
                    plan.reviewed_at = Some(now.clone());
                    plan.reviewed_by = Some(actor_label.to_owned());
                    plan.review_note = Some(reason.clone());
                    let _ = self.store.save_plan(&record.task_id, plan);
                }
                record.status = AgentTaskStatus::Planning;
                record.updated_at = now;
                self.push_event(
                    record,
                    "plan_rejected",
                    actor_label,
                    Some(AgentTaskStatus::Planning),
                    Some(reason),
                );
            }
            AgentTaskReplyAction::Accept => {
                if record.status != AgentTaskStatus::AwaitingReview {
                    return Err(TaskError::Conflict(
                        "task is not awaiting review".to_owned(),
                    ));
                }
                record.status = AgentTaskStatus::Completed;
                if let Some(res) = record.latest_result.as_mut() {
                    res.status = AgentTaskStatus::Completed;
                    let _ = self.store.save_result(&record.task_id, res);
                }
                record.updated_at = now;
                self.push_event(
                    record,
                    "accepted",
                    actor_label,
                    Some(AgentTaskStatus::Completed),
                    message,
                );
            }
            AgentTaskReplyAction::RequestRevision => {
                if record.status != AgentTaskStatus::AwaitingReview {
                    return Err(TaskError::Conflict(
                        "task is not awaiting review".to_owned(),
                    ));
                }
                let feedback = message.ok_or_else(|| {
                    TaskError::Invalid("message is required when requesting revision".to_owned())
                })?;
                let failed_criteria: Vec<String> = req
                    .failed_criteria
                    .into_iter()
                    .map(|c| sanitize_single_line(&c, 200))
                    .filter(|c| !c.is_empty())
                    .take(12)
                    .collect();

                if record.revision >= record.spec.max_revisions {
                    record.status = AgentTaskStatus::EscalatedToUser;
                    record.terminal_reason = Some(format!(
                        "max revisions ({}) reached; escalated to user",
                        record.spec.max_revisions
                    ));
                    record.revisions.push(RevisionFeedback {
                        revision: record.revision,
                        feedback: feedback.clone(),
                        failed_criteria,
                        actor: actor_label.to_owned(),
                        created_at: now.clone(),
                    });
                    if let Some(res) = record.latest_result.as_mut() {
                        res.status = AgentTaskStatus::EscalatedToUser;
                        let _ = self.store.save_result(&record.task_id, res);
                    }
                    record.updated_at = now;
                    self.push_event(
                        record,
                        "escalated_to_user",
                        actor_label,
                        Some(AgentTaskStatus::EscalatedToUser),
                        Some(feedback),
                    );
                } else {
                    record.revision += 1;
                    record.revisions.push(RevisionFeedback {
                        revision: record.revision,
                        feedback: feedback.clone(),
                        failed_criteria,
                        actor: actor_label.to_owned(),
                        created_at: now.clone(),
                    });
                    record.status = AgentTaskStatus::Running;
                    record.updated_at = now;
                    self.push_event(
                        record,
                        "revision_requested",
                        actor_label,
                        Some(AgentTaskStatus::Running),
                        Some(feedback),
                    );
                }
            }
        }

        let _ = self.store.save_task_meta(record);
        let view = status_view_of(record, chrono::Utc::now().timestamp_millis());
        self.bump_locked(&mut st);
        Ok(view)
    }

    pub fn cancel_task(
        &self,
        token_id: Option<&str>,
        actor_label: &str,
        task_id: &str,
        reason: Option<&str>,
    ) -> Result<AgentTaskStatusView, TaskError> {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        let record = st.tasks.get_mut(task_id).ok_or(TaskError::NotFound)?;
        if let Some(tid) = token_id
            && record.token_id != tid
        {
            return Err(TaskError::NotFound);
        }
        if record.status.is_terminal() {
            return Ok(status_view_of(
                record,
                chrono::Utc::now().timestamp_millis(),
            ));
        }
        record.status = AgentTaskStatus::Cancelled;
        let reason_str = reason
            .map(|r| sanitize_single_line(r, 200))
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| "cancelled".to_owned());
        record.terminal_reason = Some(reason_str.clone());
        record.updated_at = now_iso();
        self.push_event(
            record,
            "cancelled",
            actor_label,
            Some(AgentTaskStatus::Cancelled),
            Some(reason_str),
        );
        let _ = self.store.save_task_meta(record);
        let view = status_view_of(record, chrono::Utc::now().timestamp_millis());
        self.bump_locked(&mut st);
        Ok(view)
    }

    // ---------- Approval Decisions (Desktop / Remote /approval) ----------

    pub fn decide_approval(
        &self,
        task_id: &str,
        approve: bool,
        actor_label: &str,
        reason: Option<&str>,
    ) -> Result<AgentTaskStatusView, TaskError> {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        let record = st.tasks.get_mut(task_id).ok_or(TaskError::NotFound)?;
        if record.status != AgentTaskStatus::AwaitingApproval {
            return Err(TaskError::Conflict(
                "task is not awaiting approval".to_owned(),
            ));
        }
        let now = now_iso();
        if approve {
            record.status = AgentTaskStatus::Queued;
            record.approved_by = Some(actor_label.to_owned());
            record.approval_expires_at_ms = None;
            record.updated_at = now;
            self.push_event(
                record,
                "approved",
                actor_label,
                Some(AgentTaskStatus::Queued),
                Some("released to local MCP inbox".to_owned()),
            );
        } else {
            let deny_reason = reason
                .map(|r| sanitize_single_line(r, 200))
                .filter(|r| !r.is_empty())
                .unwrap_or_else(|| "denied by user".to_owned());
            record.status = AgentTaskStatus::Denied;
            record.approval_expires_at_ms = None;
            record.terminal_reason = Some(deny_reason.clone());
            record.updated_at = now;
            self.push_event(
                record,
                "denied",
                actor_label,
                Some(AgentTaskStatus::Denied),
                Some(deny_reason),
            );
        }
        let _ = self.store.save_task_meta(record);
        let view = status_view_of(record, chrono::Utc::now().timestamp_millis());
        self.bump_locked(&mut st);
        Ok(view)
    }

    /// 令牌紧急停用或轮换时原子撤销该令牌名下所有活跃任务。
    pub fn revoke_token_tasks(&self, token_id: &str, reason: &str) -> usize {
        let mut st = self.state.lock().unwrap();
        let now = now_iso();
        let mut count = 0usize;
        let ids: Vec<String> = st
            .tasks
            .values()
            .filter(|t| t.token_id == token_id && t.status.is_active())
            .map(|t| t.task_id.clone())
            .collect();
        for id in ids {
            if let Some(record) = st.tasks.get_mut(&id) {
                record.status = AgentTaskStatus::Cancelled;
                record.approval_expires_at_ms = None;
                record.terminal_reason = Some(reason.to_owned());
                record.updated_at = now.clone();
                self.push_event(
                    record,
                    "revoked_by_token",
                    "system:token_revoke",
                    Some(AgentTaskStatus::Cancelled),
                    Some(reason.to_owned()),
                );
                let _ = self.store.save_task_meta(record);
                count += 1;
            }
        }
        if count > 0 {
            self.bump_locked(&mut st);
        }
        count
    }

    pub fn revoke_all_tasks(&self, reason: &str) -> usize {
        let mut st = self.state.lock().unwrap();
        let now = now_iso();
        let mut count = 0usize;
        let ids: Vec<String> = st
            .tasks
            .values()
            .filter(|t| t.status.is_active())
            .map(|t| t.task_id.clone())
            .collect();
        for id in ids {
            if let Some(record) = st.tasks.get_mut(&id) {
                record.status = AgentTaskStatus::Cancelled;
                record.approval_expires_at_ms = None;
                record.terminal_reason = Some(reason.to_owned());
                record.updated_at = now.clone();
                self.push_event(
                    record,
                    "revoked_all",
                    "system:token_revoke",
                    Some(AgentTaskStatus::Cancelled),
                    Some(reason.to_owned()),
                );
                let _ = self.store.save_task_meta(record);
                count += 1;
            }
        }
        if count > 0 {
            self.bump_locked(&mut st);
        }
        count
    }

    // ---------- Local MCP Worker Operations ----------

    /// 列出对本地 MCP 可见的任务（严格排除未审批的 `AwaitingApproval`、已归档及已归档空间内的任务）。
    pub fn list_tasks_for_mcp(
        &self,
        space_id: Option<&str>,
        status_filter: Option<AgentTaskStatus>,
    ) -> Vec<McpTaskSummary> {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        let archived_spaces: std::collections::HashSet<&str> = st
            .spaces
            .iter()
            .filter(|s| s.archived)
            .map(|s| s.space_id.as_str())
            .collect();
        let mut list: Vec<McpTaskSummary> = st
            .tasks
            .values()
            .filter(|t| !t.archived && !archived_spaces.contains(t.space_id.as_str()))
            .filter(|t| t.status.visible_to_mcp())
            .filter(|t| space_id.is_none_or(|s| t.space_id == s))
            .filter(|t| match status_filter {
                Some(s) => t.status == s,
                None => t.status.is_active(),
            })
            .map(|t| McpTaskSummary {
                task_id: t.task_id.clone(),
                space_id: t.space_id.clone(),
                title: t.spec.title.clone(),
                goal: t.spec.goal.clone(),
                root: t.spec.root.clone(),
                cwd: t.spec.cwd.clone(),
                status: t.status,
                workspace_mode: t.workspace_mode,
                require_plan_review: t.spec.require_plan_review,
                revision: t.revision,
                max_revisions: t.spec.max_revisions,
                claimed_by: t.worker.as_ref().map(|w| {
                    w.worker_name
                        .clone()
                        .unwrap_or_else(|| w.worker_kind.clone())
                }),
                created_at: t.created_at.clone(),
                updated_at: t.updated_at.clone(),
            })
            .collect();
        list.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        list
    }

    /// CAS 原子认领任务：防止多客户端/Orca 多 Bot 抢单；按需创建隔离 Worktree 并拍摄 Git 基线。
    pub fn claim_task(
        &self,
        task_id: &str,
        mut worker: WorkerIdentity,
        external_worktree_path: Option<&str>,
    ) -> Result<McpClaimPayload, TaskError> {
        worker.validate().map_err(TaskError::Invalid)?;

        // Phase 1: CAS check under lock to avoid holding mutex during git worktree creation.
        let (source_cwd, requested_mode, require_plan) = {
            let mut st = self.state.lock().unwrap();
            self.expire_stale_approvals_locked(&mut st);
            let archived_spaces: std::collections::HashSet<String> = st
                .spaces
                .iter()
                .filter(|s| s.archived)
                .map(|s| s.space_id.clone())
                .collect();
            let record = st.tasks.get_mut(task_id).ok_or(TaskError::NotFound)?;
            if record.archived || archived_spaces.contains(&record.space_id) {
                return Err(TaskError::Conflict(
                    "archived task cannot be claimed".to_owned(),
                ));
            }
            if record.status != AgentTaskStatus::Queued {
                return Err(TaskError::Conflict(format!(
                    "task cannot be claimed in status {:?}",
                    record.status
                )));
            }
            record.status = AgentTaskStatus::Claimed;
            record.worker = Some(worker.clone());
            record.updated_at = now_iso();
            (
                record.source_cwd.clone(),
                record.workspace_mode,
                record.spec.require_plan_review,
            )
        };

        // Phase 2: Prepare workspace (worktree or inplace), handoff dir & capture baseline outside lock.
        let handoff_dir = self
            .store
            .ensure_handoff_dir(task_id)
            .unwrap_or_else(|_| self.store.handoff_dir(task_id));
        let (final_mode, effective_cwd, managed_wt, baseline) = match requested_mode {
            WorkspaceMode::ManagedWorktree => {
                let wt_dir = self.store.worktree_path_for(task_id);
                let branch = format!("muselink/{task_id}");
                match git_ops::create_managed_worktree(&source_cwd, &wt_dir, &branch) {
                    Ok(wt_state) => {
                        let base = git_ops::capture_baseline(&wt_state.effective_cwd);
                        let eff = wt_state.effective_cwd.clone();
                        (WorkspaceMode::ManagedWorktree, eff, Some(wt_state), base)
                    }
                    Err(_) => {
                        // Non-git repository or no initial commit: gracefully fall back to inplace.
                        let base = git_ops::capture_baseline(&source_cwd);
                        (WorkspaceMode::Inplace, source_cwd.clone(), None, base)
                    }
                }
            }
            WorkspaceMode::ExternalWorktree => {
                let eff = if let Some(ext_path) =
                    external_worktree_path.filter(|p| !p.trim().is_empty())
                {
                    let candidate = PathBuf::from(ext_path.trim());
                    if !candidate.is_dir() {
                        self.rollback_claim(task_id);
                        return Err(TaskError::Invalid(
                            "external_worktree_path does not exist or is not a directory"
                                .to_owned(),
                        ));
                    }
                    candidate
                } else {
                    source_cwd.clone()
                };
                let base = git_ops::capture_baseline(&eff);
                (WorkspaceMode::ExternalWorktree, eff, None, base)
            }
            WorkspaceMode::Inplace => {
                let base = git_ops::capture_baseline(&source_cwd);
                (WorkspaceMode::Inplace, source_cwd.clone(), None, base)
            }
        };

        // Phase 3: Commit claim state & baseline under lock.
        let mut st = self.state.lock().unwrap();
        let record = st.tasks.get_mut(task_id).ok_or(TaskError::NotFound)?;
        if record.status != AgentTaskStatus::Claimed {
            // Task was cancelled while preparing worktree.
            if let Some(ref wt) = managed_wt {
                let _ = git_ops::discard_managed_worktree(wt);
            }
            return Err(TaskError::Conflict(
                "task was cancelled while claiming".to_owned(),
            ));
        }

        let next_status = if require_plan {
            AgentTaskStatus::Planning
        } else {
            AgentTaskStatus::Running
        };
        record.status = next_status;
        record.workspace_mode = final_mode;
        record.effective_cwd = effective_cwd.clone();
        record.managed_worktree = managed_wt;
        record.updated_at = now_iso();
        let actor = format!(
            "worker:{}:{}",
            worker.worker_kind,
            worker.worker_name.as_deref().unwrap_or(&worker.worker_id)
        );
        self.push_event(
            record,
            "claimed",
            &actor,
            Some(next_status),
            Some(format!("workspace_mode={final_mode:?}")),
        );
        let _ = self.store.save_baseline(task_id, &baseline);
        let _ = self.store.save_task_meta(record);

        let record_task_id = record.task_id.clone();
        let record_space_id = record.space_id.clone();
        let record_status = record.status;
        let record_revision = record.revision;
        let record_max_revisions = record.spec.max_revisions;
        let record_wt_branch = record.managed_worktree.as_ref().map(|w| w.branch.clone());
        let record_spec = record.spec.clone();
        let record_latest_feedback = record.revisions.last().cloned();

        let space_context = st
            .spaces
            .iter()
            .find(|s| s.space_id == record_space_id)
            .and_then(|s| s.description.clone());
        let mut notice = build_boundary_notice(&effective_cwd, &handoff_dir, &record_spec);
        if let Some(ref ctx) = space_context {
            notice.push_str("\nSpace context & conventions:\n");
            notice.push_str(ctx);
        }

        let payload = McpClaimPayload {
            task_id: record_task_id,
            space_id: record_space_id,
            status: record_status,
            revision: record_revision,
            max_revisions: record_max_revisions,
            effective_cwd: effective_cwd.to_string_lossy().into_owned(),
            handoff_dir: handoff_dir.to_string_lossy().into_owned(),
            workspace_mode: final_mode,
            worktree_branch: record_wt_branch,
            space_context,
            spec: record_spec,
            boundary_notice: notice,
            latest_revision_feedback: record_latest_feedback,
        };

        st.baselines.insert(task_id.to_owned(), baseline);
        self.bump_locked(&mut st);
        Ok(payload)
    }

    pub fn submit_plan(
        &self,
        task_id: &str,
        worker_id: &str,
        input: PlanSubmitInput,
    ) -> Result<AgentTaskStatusView, TaskError> {
        let summary = sanitize_multiline(&input.summary, 4000);
        if summary.is_empty() {
            return Err(TaskError::Invalid("plan summary is required".to_owned()));
        }
        let files_to_touch: Vec<String> = input
            .files_to_touch
            .into_iter()
            .map(|f| sanitize_single_line(&f, 260).replace('\\', "/"))
            .filter(|f| !f.is_empty())
            .take(MAX_PLAN_FILES)
            .collect();
        let risks: Vec<String> = input
            .risks
            .into_iter()
            .map(|r| sanitize_single_line(&r, 300))
            .filter(|r| !r.is_empty())
            .take(12)
            .collect();

        let mut st = self.state.lock().unwrap();
        let record = st.tasks.get_mut(task_id).ok_or(TaskError::NotFound)?;
        ensure_worker_owner(record, worker_id)?;
        if !matches!(
            record.status,
            AgentTaskStatus::Planning | AgentTaskStatus::Running
        ) {
            return Err(TaskError::Conflict(format!(
                "cannot submit plan in status {:?}",
                record.status
            )));
        }

        let now = now_iso();
        let plan = TaskPlan {
            revision: record.revision,
            summary,
            files_to_touch,
            risks,
            submitted_at: now.clone(),
            reviewed_at: None,
            reviewed_by: None,
            approved: None,
            review_note: None,
        };
        let _ = self.store.save_plan(task_id, &plan);
        record.plan = Some(plan);
        record.status = AgentTaskStatus::AwaitingPlanReview;
        record.updated_at = now;
        self.push_event(
            record,
            "plan_submitted",
            &format!("worker:{worker_id}"),
            Some(AgentTaskStatus::AwaitingPlanReview),
            None,
        );
        let _ = self.store.save_task_meta(record);
        let view = status_view_of(record, chrono::Utc::now().timestamp_millis());
        self.bump_locked(&mut st);
        Ok(view)
    }

    pub fn ask_clarification(
        &self,
        task_id: &str,
        worker_id: &str,
        question: &str,
        options: Vec<String>,
    ) -> Result<AgentTaskStatusView, TaskError> {
        let clean_q = sanitize_multiline(question, 2000);
        if clean_q.is_empty() {
            return Err(TaskError::Invalid("question is required".to_owned()));
        }
        let clean_opts: Vec<String> = options
            .into_iter()
            .map(|o| sanitize_single_line(&o, 200))
            .filter(|o| !o.is_empty())
            .take(MAX_QUESTION_OPTIONS)
            .collect();

        let mut st = self.state.lock().unwrap();
        let record = st.tasks.get_mut(task_id).ok_or(TaskError::NotFound)?;
        ensure_worker_owner(record, worker_id)?;
        if !matches!(
            record.status,
            AgentTaskStatus::Planning | AgentTaskStatus::Running
        ) {
            return Err(TaskError::Conflict(format!(
                "cannot ask clarification in status {:?}",
                record.status
            )));
        }

        let now = now_iso();
        record.clarifications.push(ClarificationQuestion {
            id: format!("q_{}", short_id()),
            question: clean_q.clone(),
            options: clean_opts,
            asked_at: now.clone(),
            answer: None,
            answered_by: None,
            answered_at: None,
        });
        record.status = AgentTaskStatus::NeedsInput;
        record.updated_at = now;
        self.push_event(
            record,
            "clarification_asked",
            &format!("worker:{worker_id}"),
            Some(AgentTaskStatus::NeedsInput),
            Some(clean_q),
        );
        let _ = self.store.save_task_meta(record);
        let view = status_view_of(record, chrono::Utc::now().timestamp_millis());
        self.bump_locked(&mut st);
        Ok(view)
    }

    pub fn submit_result(
        &self,
        task_id: &str,
        worker_id: &str,
        input: ResultSubmitInput,
    ) -> Result<TaskResult, TaskError> {
        let (effective_cwd, workspace_mode, baseline, scope_paths, out_of_scope) = {
            let st = self.state.lock().unwrap();
            let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
            ensure_worker_owner(record, worker_id)?;
            if !matches!(
                record.status,
                AgentTaskStatus::Running | AgentTaskStatus::Planning
            ) {
                return Err(TaskError::Conflict(format!(
                    "cannot submit result in status {:?}",
                    record.status
                )));
            }
            let baseline = st.baselines.get(task_id).cloned().unwrap_or_default();
            (
                record.effective_cwd.clone(),
                record.workspace_mode,
                baseline,
                record.spec.scope_paths.clone(),
                record.spec.out_of_scope.clone(),
            )
        };

        // Independently inspect git changes and handoff files outside the state mutex.
        let git_evidence = git_ops::collect_git_evidence(
            &effective_cwd,
            workspace_mode,
            &baseline,
            &scope_paths,
            &out_of_scope,
        );
        let handoff_files = self.store.scan_handoff_files(task_id);

        let (summary, summary_truncated) =
            truncate_utf8_bytes(input.summary.trim(), MAX_SUMMARY_BYTES);
        if summary.is_empty() {
            return Err(TaskError::Invalid("result summary is required".to_owned()));
        }

        let mut st = self.state.lock().unwrap();
        let record = st.tasks.get_mut(task_id).ok_or(TaskError::NotFound)?;
        ensure_worker_owner(record, worker_id)?;
        if record.status.is_terminal() {
            return Err(TaskError::Conflict(
                "task became terminal before result submission".to_owned(),
            ));
        }

        if let Some(ext) = input.external_ref
            && let Ok(encoded) = serde_json::to_vec(&ext)
            && encoded.len() <= super::model::MAX_EXTERNAL_REF_BYTES
            && let Some(w) = record.worker.as_mut()
        {
            w.external_ref = Some(ext);
        }

        let now = now_iso();
        let result = TaskResult {
            task_id: record.task_id.clone(),
            status: AgentTaskStatus::AwaitingReview,
            revision: record.revision,
            worker: record.worker.clone(),
            git_evidence,
            handoff_files,
            verification_runs: input.verification_runs.into_iter().take(24).collect(),
            checklist: input.checklist.into_iter().take(24).collect(),
            summary,
            summary_truncated,
            full_log_rel_path: Some(self.store.full_log_rel_path(task_id)),
            self_reported_usage: input.self_reported_usage,
            submitted_at: now.clone(),
        };

        let _ = self.store.save_result(task_id, &result);
        record.latest_result = Some(result.clone());
        record.status = AgentTaskStatus::AwaitingReview;
        record.updated_at = now;
        let drift_note = if result.git_evidence.drift_warnings.is_empty() {
            None
        } else {
            Some(result.git_evidence.drift_warnings.join(" | "))
        };
        self.push_event(
            record,
            "result_submitted",
            &format!("worker:{worker_id}"),
            Some(AgentTaskStatus::AwaitingReview),
            drift_note,
        );
        let _ = self.store.save_task_meta(record);
        self.bump_locked(&mut st);
        Ok(result)
    }

    // ---------- Managed Worktree Actions (Desktop UI) ----------

    pub fn merge_worktree(&self, task_id: &str) -> Result<String, TaskError> {
        let wt = {
            let st = self.state.lock().unwrap();
            let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
            record.managed_worktree.clone().ok_or_else(|| {
                TaskError::Conflict("task does not have a managed worktree".to_owned())
            })?
        };
        let output = git_ops::merge_managed_worktree(&wt).map_err(TaskError::Conflict)?;
        let mut st = self.state.lock().unwrap();
        if let Some(record) = st.tasks.get_mut(task_id) {
            if let Some(mwt) = record.managed_worktree.as_mut() {
                mwt.merged = true;
            }
            record.updated_at = now_iso();
            self.push_event(
                record,
                "worktree_merged",
                "desktop:local",
                None,
                Some(wt.branch),
            );
            let _ = self.store.save_task_meta(record);
            self.bump_locked(&mut st);
        }
        Ok(output)
    }

    pub fn discard_worktree(&self, task_id: &str) -> Result<(), TaskError> {
        let wt = {
            let st = self.state.lock().unwrap();
            let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
            record.managed_worktree.clone().ok_or_else(|| {
                TaskError::Conflict("task does not have a managed worktree".to_owned())
            })?
        };
        git_ops::discard_managed_worktree(&wt).map_err(TaskError::Internal)?;
        let mut st = self.state.lock().unwrap();
        if let Some(record) = st.tasks.get_mut(task_id) {
            if let Some(mwt) = record.managed_worktree.as_mut() {
                mwt.cleaned = true;
            }
            record.updated_at = now_iso();
            self.push_event(
                record,
                "worktree_discarded",
                "desktop:local",
                None,
                Some(wt.branch),
            );
            let _ = self.store.save_task_meta(record);
            self.bump_locked(&mut st);
        }
        Ok(())
    }

    // ---------- Handoff Files & Archive / Trash Lifecycle ----------

    pub fn handoff_dir_for_task(&self, task_id: &str) -> Result<PathBuf, TaskError> {
        let st = self.state.lock().unwrap();
        if !st.tasks.contains_key(task_id) {
            return Err(TaskError::NotFound);
        }
        drop(st);
        self.store
            .ensure_handoff_dir(task_id)
            .map_err(TaskError::Internal)
    }

    pub fn get_task_file_diffs(&self, task_id: &str) -> Result<Vec<TaskFileDiff>, TaskError> {
        let (cwd, base_commit, changed_files) = {
            let st = self.state.lock().unwrap();
            let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
            let Some(ref res) = record.latest_result else {
                return Ok(Vec::new());
            };
            if !res.git_evidence.git_available || res.git_evidence.task_changed_files.is_empty() {
                return Ok(Vec::new());
            }
            (
                record.effective_cwd.clone(),
                res.git_evidence.base_commit.clone(),
                res.git_evidence.task_changed_files.clone(),
            )
        };
        Ok(git_ops::collect_task_file_diffs(
            &cwd,
            base_commit.as_deref(),
            &changed_files,
        ))
    }

    pub fn preview_handoff_file(
        &self,
        task_id: &str,
        rel_path: &str,
    ) -> Result<HandoffFilePreview, TaskError> {
        {
            let st = self.state.lock().unwrap();
            if !st.tasks.contains_key(task_id) {
                return Err(TaskError::NotFound);
            }
        }
        let lower = rel_path.to_ascii_lowercase();
        let image_mime = if lower.ends_with(".png") {
            Some("image/png")
        } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
            Some("image/jpeg")
        } else if lower.ends_with(".webp") {
            Some("image/webp")
        } else if lower.ends_with(".gif") {
            Some("image/gif")
        } else {
            None
        };
        const MAX_IMAGE_PREVIEW_BYTES: usize = 4 * 1024 * 1024;
        const MAX_TEXT_PREVIEW_BYTES: usize = 256 * 1024;
        let read_cap = if image_mime.is_some() {
            MAX_IMAGE_PREVIEW_BYTES
        } else {
            MAX_TEXT_PREVIEW_BYTES
        };
        let (bytes, size_bytes, read_truncated) = self
            .store
            .read_handoff_file_bounded(task_id, rel_path, read_cap)
            .map_err(|msg| {
                if msg.contains("not found") {
                    TaskError::NotFound
                } else {
                    TaskError::Invalid(msg)
                }
            })?;
        if let Some(mime) = image_mime {
            if !read_truncated {
                use base64::Engine as _;
                let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
                return Ok(HandoffFilePreview {
                    rel_path: rel_path.to_owned(),
                    kind: "image".to_owned(),
                    size_bytes,
                    mime: mime.to_owned(),
                    text: None,
                    data_url: Some(format!("data:{mime};base64,{encoded}")),
                    truncated: false,
                });
            }
            return Ok(HandoffFilePreview {
                rel_path: rel_path.to_owned(),
                kind: "binary".to_owned(),
                size_bytes,
                mime: mime.to_owned(),
                text: None,
                data_url: None,
                truncated: true,
            });
        }
        let sample_len = bytes.len().min(8192);
        if bytes[..sample_len].contains(&0) {
            return Ok(HandoffFilePreview {
                rel_path: rel_path.to_owned(),
                kind: "binary".to_owned(),
                size_bytes,
                mime: "application/octet-stream".to_owned(),
                text: None,
                data_url: None,
                truncated: false,
            });
        }
        let lossy = String::from_utf8_lossy(&bytes);
        let (text, text_truncated) = truncate_utf8_bytes(&lossy, MAX_TEXT_PREVIEW_BYTES);
        let is_md = lower.ends_with(".md") || lower.ends_with(".markdown");
        Ok(HandoffFilePreview {
            rel_path: rel_path.to_owned(),
            kind: if is_md { "markdown" } else { "text" }.to_owned(),
            size_bytes,
            mime: if is_md { "text/markdown" } else { "text/plain" }.to_owned(),
            text: Some(text),
            data_url: None,
            truncated: read_truncated || text_truncated,
        })
    }

    pub fn read_handoff_file_for(
        &self,
        token_id: &str,
        task_id: &str,
        rel_path: &str,
    ) -> Result<(Vec<u8>, String), TaskError> {
        {
            let st = self.state.lock().unwrap();
            let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
            if record.token_id != token_id {
                return Err(TaskError::NotFound);
            }
        }
        self.store
            .read_handoff_file(task_id, rel_path)
            .map_err(|msg| {
                if msg.contains("not found") {
                    TaskError::NotFound
                } else {
                    TaskError::Invalid(msg)
                }
            })
    }

    pub fn set_task_archived(
        &self,
        task_id: &str,
        archived: bool,
    ) -> Result<TaskDetailView, TaskError> {
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        let now = now_iso();
        let space_id = {
            let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
            if archived
                && !record.status.is_terminal()
                && !matches!(
                    record.status,
                    AgentTaskStatus::AwaitingApproval | AgentTaskStatus::Queued
                )
            {
                return Err(TaskError::Conflict(
                    "only finished, cancelled, or unclaimed tasks can be archived".to_owned(),
                ));
            }
            record.space_id.clone()
        };

        // Restoring a single task from an archived space auto-restores its parent space
        // while keeping sibling space-archived tasks archived so only the chosen task returns.
        if !archived {
            let space_was_archived = st
                .spaces
                .iter()
                .find(|s| s.space_id == space_id)
                .is_some_and(|s| s.archived);
            if space_was_archived {
                if let Some(space) = st.spaces.iter_mut().find(|s| s.space_id == space_id) {
                    space.archived = false;
                    space.updated_at = now.clone();
                }
                let sibling_ids: Vec<String> = st
                    .tasks
                    .values()
                    .filter(|t| t.space_id == space_id && t.task_id != task_id && !t.archived)
                    .map(|t| t.task_id.clone())
                    .collect();
                for sid in sibling_ids {
                    if let Some(sib) = st.tasks.get_mut(&sid) {
                        sib.archived = true;
                        sib.archived_at = Some(now.clone());
                        sib.updated_at = now.clone();
                        let _ = self.store.save_task_meta(sib);
                    }
                }
                let _ = self.store.save_spaces(&st.spaces);
            }
        }

        let record = st.tasks.get_mut(task_id).ok_or(TaskError::NotFound)?;
        record.archived = archived;
        record.archived_at = archived.then(|| now.clone());
        record.updated_at = now;
        self.push_event(
            record,
            if archived { "archived" } else { "restored" },
            "desktop:local",
            None,
            None,
        );
        let _ = self.store.save_task_meta(record);
        let view = self.detail_view_of(record);
        self.bump_locked(&mut st);
        Ok(view)
    }

    pub fn set_space_archived(
        &self,
        space_id: &str,
        archived: bool,
    ) -> Result<TaskSpace, TaskError> {
        if space_id == DEFAULT_SPACE_ID {
            return Err(TaskError::Conflict(
                "default task space cannot be archived".to_owned(),
            ));
        }
        let mut st = self.state.lock().unwrap();
        self.expire_stale_approvals_locked(&mut st);
        if !st.spaces.iter().any(|s| s.space_id == space_id) {
            return Err(TaskError::NotFound);
        }
        if archived
            && st.tasks.values().any(|t| {
                t.space_id == space_id
                    && !t.archived
                    && !t.status.is_terminal()
                    && !matches!(
                        t.status,
                        AgentTaskStatus::AwaitingApproval | AgentTaskStatus::Queued
                    )
            })
        {
            return Err(TaskError::Conflict(
                "space still contains active tasks; finish or cancel them first".to_owned(),
            ));
        }
        let now = now_iso();
        let updated = {
            let space = st
                .spaces
                .iter_mut()
                .find(|s| s.space_id == space_id)
                .ok_or(TaskError::NotFound)?;
            space.archived = archived;
            space.updated_at = now;
            space.clone()
        };
        let _ = self.store.save_spaces(&st.spaces);
        self.bump_locked(&mut st);
        Ok(updated)
    }

    /// 将已结束的任务目录（含 `handoff/` 交接文件）移入系统回收站；
    /// 若为托管隔离副本（`managed_worktree`）且允许清理，清理前自动导出未合并改动补丁 `unmerged-changes.patch` 一并送入系统回收站，
    /// 绝不触碰用户原目录（`inplace`）或外部编排器工作区（`external_worktree`）。
    pub fn delete_task_to_trash(
        &self,
        task_id: &str,
        include_worktree: bool,
        force_unmerged_worktree: bool,
    ) -> Result<TaskDeleteOutcome, TaskError> {
        let (title, managed_wt, usage) = {
            let mut st = self.state.lock().unwrap();
            self.expire_stale_approvals_locked(&mut st);
            let record = st.tasks.get(task_id).ok_or(TaskError::NotFound)?;
            let space_archived = st
                .spaces
                .iter()
                .find(|s| s.space_id == record.space_id)
                .is_some_and(|s| s.archived);
            let can_delete_unclaimed = (record.archived || space_archived)
                && matches!(
                    record.status,
                    AgentTaskStatus::AwaitingApproval | AgentTaskStatus::Queued
                );
            if !record.status.is_terminal() && !can_delete_unclaimed {
                return Err(TaskError::Conflict(
                    "cancel the active task before deleting it".to_owned(),
                ));
            }
            let wt = record.managed_worktree.clone();
            let wt_dir = wt
                .as_ref()
                .filter(|w| !w.cleaned)
                .map(|w| w.worktree_dir.as_path());
            let usage = self.store.compute_task_disk_usage(task_id, wt_dir);
            (record.spec.title.clone(), wt, usage)
        };

        let mut worktree_cleaned = false;
        let mut patch_saved = false;
        let mut freed_bytes = usage.record_bytes.saturating_add(usage.handoff_bytes);

        if include_worktree
            && let Some(ref wt) = managed_wt
            && !wt.cleaned
        {
            let has_unmerged = git_ops::worktree_has_unmerged_changes(wt);
            if has_unmerged && !force_unmerged_worktree {
                return Err(TaskError::Conflict(
                    "managed worktree has unmerged changes; confirm deletion to export patch and clean up"
                        .to_owned(),
                ));
            }
            if has_unmerged
                && let Some(patch) = git_ops::export_unmerged_patch(wt)
                && self.store.write_unmerged_patch(task_id, &patch).is_ok()
            {
                patch_saved = true;
            }
            git_ops::discard_managed_worktree(wt).map_err(TaskError::Internal)?;
            worktree_cleaned = true;
            freed_bytes = freed_bytes.saturating_add(usage.worktree_bytes);
        }

        let task_dir = self.store.task_dir(task_id);
        let recycled_name = trash::move_task_dir_to_trash(&task_dir, &title, task_id)
            .map_err(TaskError::Internal)?;

        let mut st = self.state.lock().unwrap();
        st.tasks.remove(task_id);
        st.baselines.remove(task_id);
        st.idempotency.retain(|_, v| v.task_id != task_id);
        let _ = self.store.save_idempotency(&st.idempotency);
        self.bump_locked(&mut st);

        Ok(TaskDeleteOutcome {
            task_id: task_id.to_owned(),
            recycled_name,
            worktree_cleaned,
            patch_saved,
            freed_bytes,
        })
    }

    pub fn purge_archived_tasks(
        &self,
        space_id: Option<&str>,
        include_unmerged_worktrees: bool,
    ) -> PurgeArchivedOutcome {
        let targets: Vec<String> = {
            let st = self.state.lock().unwrap();
            let archived_spaces: std::collections::HashSet<&str> = st
                .spaces
                .iter()
                .filter(|s| s.archived)
                .map(|s| s.space_id.as_str())
                .collect();
            st.tasks
                .values()
                .filter(|t| t.archived || archived_spaces.contains(t.space_id.as_str()))
                .filter(|t| {
                    t.status.is_terminal()
                        || matches!(
                            t.status,
                            AgentTaskStatus::AwaitingApproval | AgentTaskStatus::Queued
                        )
                })
                .filter(|t| space_id.is_none_or(|sid| t.space_id == sid))
                .map(|t| t.task_id.clone())
                .collect()
        };
        let mut deleted_count = 0usize;
        let mut skipped_unmerged = 0usize;
        let mut freed_bytes = 0u64;
        let mut errors = Vec::new();
        for tid in targets {
            match self.delete_task_to_trash(&tid, true, include_unmerged_worktrees) {
                Ok(out) => {
                    deleted_count += 1;
                    freed_bytes = freed_bytes.saturating_add(out.freed_bytes);
                }
                Err(TaskError::Conflict(msg)) if msg.contains("unmerged changes") => {
                    skipped_unmerged += 1;
                }
                Err(err) => errors.push(format!("{tid}: {}", err.message())),
            }
        }
        // Clean up any archived custom spaces that are now completely empty.
        {
            let mut st = self.state.lock().unwrap();
            let before = st.spaces.len();
            let remaining_space_ids: std::collections::HashSet<String> =
                st.tasks.values().map(|t| t.space_id.clone()).collect();
            st.spaces.retain(|s| {
                if !s.archived || s.space_id == DEFAULT_SPACE_ID {
                    return true;
                }
                if space_id.is_some_and(|sid| s.space_id != sid) {
                    return true;
                }
                remaining_space_ids.contains(&s.space_id)
            });
            if st.spaces.len() != before {
                let _ = self.store.save_spaces(&st.spaces);
                self.bump_locked(&mut st);
            }
        }
        PurgeArchivedOutcome {
            deleted_count,
            skipped_unmerged,
            freed_bytes,
            errors,
        }
    }

    pub fn delete_archived_space_to_trash(
        &self,
        space_id: &str,
        include_unmerged_worktrees: bool,
    ) -> Result<PurgeArchivedOutcome, TaskError> {
        if space_id == DEFAULT_SPACE_ID {
            return Err(TaskError::Conflict(
                "default task space cannot be deleted".to_owned(),
            ));
        }
        {
            let st = self.state.lock().unwrap();
            let space = st
                .spaces
                .iter()
                .find(|s| s.space_id == space_id)
                .ok_or(TaskError::NotFound)?;
            if !space.archived {
                return Err(TaskError::Conflict(
                    "archive the space before moving it to trash".to_owned(),
                ));
            }
        }
        Ok(self.purge_archived_tasks(Some(space_id), include_unmerged_worktrees))
    }

    pub fn delete_space(&self, space_id: &str) -> Result<(), TaskError> {
        if space_id == DEFAULT_SPACE_ID {
            return Err(TaskError::Conflict(
                "default task space cannot be deleted".to_owned(),
            ));
        }
        let mut st = self.state.lock().unwrap();
        if !st.spaces.iter().any(|s| s.space_id == space_id) {
            return Err(TaskError::NotFound);
        }
        if st
            .tasks
            .values()
            .any(|t| t.space_id == space_id && t.status.is_active())
        {
            return Err(TaskError::Conflict(
                "space still contains active tasks; finish or cancel them first".to_owned(),
            ));
        }
        // Reassign any remaining historical tasks in this space to default space so nothing is lost silently.
        let now = now_iso();
        let ids: Vec<String> = st
            .tasks
            .values()
            .filter(|t| t.space_id == space_id)
            .map(|t| t.task_id.clone())
            .collect();
        for id in ids {
            if let Some(t) = st.tasks.get_mut(&id) {
                t.space_id = DEFAULT_SPACE_ID.to_owned();
                t.updated_at = now.clone();
                let _ = self.store.save_task_meta(t);
            }
        }
        st.spaces.retain(|s| s.space_id != space_id);
        let _ = self.store.save_spaces(&st.spaces);
        self.bump_locked(&mut st);
        Ok(())
    }

    // ---------- Internal Helpers ----------

    fn resolve_task_cwd(
        &self,
        principal: &AgentPrincipal,
        root: &str,
        cwd: &str,
    ) -> Result<PathBuf, TaskError> {
        let resolved = self
            .access
            .resolve_agent_file_for(principal, Operation::Read, root, cwd)
            .map_err(|err| match err {
                ERR_NOT_AUTHORIZED
                | ERR_PROTECTED
                | super::super::access::ERR_REPARSE
                | super::super::path_guard::ERR_UNKNOWN_ROOT => {
                    TaskError::Forbidden(err.to_owned())
                }
                _ => TaskError::Invalid(err.to_owned()),
            })?;
        if super::super::access::is_network_path(&resolved.root)
            || super::super::access::is_network_path(&resolved.path)
        {
            return Err(TaskError::Forbidden(
                "agent tasks are not supported on network folders".to_owned(),
            ));
        }
        if !resolved.path.is_dir() {
            return Err(TaskError::Invalid(
                "cwd must be an existing directory".to_owned(),
            ));
        }
        if super::super::access::is_drive_root(&resolved.path) {
            return Err(TaskError::Forbidden(
                "agent tasks cannot target a drive or filesystem root; specify a project subfolder in cwd"
                    .to_owned(),
            ));
        }
        if self.access.is_write_protected_path(&resolved.path) {
            return Err(TaskError::Forbidden(ERR_PROTECTED.to_owned()));
        }
        if let Err(err) = self
            .access
            .resolve_agent_file_for(principal, Operation::Write, root, cwd)
        {
            return Err(TaskError::Forbidden(err.to_owned()));
        }
        Ok(resolved.path)
    }

    fn resolve_or_create_space_locked(
        &self,
        st: &mut RuntimeState,
        spec: &super::model::TaskSpec,
    ) -> String {
        if let Some(ref requested) = spec.space {
            if let Some(found) = st
                .spaces
                .iter()
                .find(|s| s.space_id == *requested || s.name.eq_ignore_ascii_case(requested))
            {
                return found.space_id.clone();
            }
            let now = now_iso();
            let space = TaskSpace {
                space_id: format!("spc_{}", short_id()),
                name: requested.clone(),
                description: None,
                default_root: Some(spec.root.clone()),
                default_cwd_rel: (!spec.cwd.is_empty()).then(|| spec.cwd.clone()),
                archived: false,
                created_at: now.clone(),
                updated_at: now,
            };
            let id = space.space_id.clone();
            st.spaces.push(space);
            let _ = self.store.save_spaces(&st.spaces);
            return id;
        }
        // Match existing non-archived space by root + cwd if any.
        let cwd_opt = (!spec.cwd.is_empty()).then(|| spec.cwd.clone());
        if let Some(found) = st.spaces.iter().find(|s| {
            !s.archived
                && s.default_root.as_deref() == Some(spec.root.as_str())
                && s.default_cwd_rel == cwd_opt
        }) {
            return found.space_id.clone();
        }
        DEFAULT_SPACE_ID.to_owned()
    }

    fn rollback_claim(&self, task_id: &str) {
        let mut st = self.state.lock().unwrap();
        if let Some(record) = st.tasks.get_mut(task_id)
            && record.status == AgentTaskStatus::Claimed
        {
            record.status = AgentTaskStatus::Queued;
            record.worker = None;
            record.updated_at = now_iso();
            self.bump_locked(&mut st);
        }
    }

    fn expire_stale_approvals_locked(&self, st: &mut RuntimeState) {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let now_str = now_iso();
        let mut changed = false;
        let expired_ids: Vec<String> = st
            .tasks
            .values()
            .filter(|t| {
                t.status == AgentTaskStatus::AwaitingApproval
                    && t.approval_expires_at_ms.is_some_and(|exp| now_ms >= exp)
            })
            .map(|t| t.task_id.clone())
            .collect();
        for id in expired_ids {
            if let Some(record) = st.tasks.get_mut(&id) {
                record.status = AgentTaskStatus::Expired;
                record.approval_expires_at_ms = None;
                record.terminal_reason = Some("approval timed out".to_owned());
                record.updated_at = now_str.clone();
                self.push_event(
                    record,
                    "expired",
                    "system:timer",
                    Some(AgentTaskStatus::Expired),
                    Some("approval window elapsed".to_owned()),
                );
                let _ = self.store.save_task_meta(record);
                changed = true;
            }
        }
        if changed {
            self.bump_locked(st);
        }
    }

    fn push_event(
        &self,
        record: &mut TaskRecord,
        kind: &str,
        actor: &str,
        status: Option<AgentTaskStatus>,
        detail: Option<String>,
    ) {
        record.event_seq += 1;
        let event = TaskEvent {
            seq: record.event_seq,
            ts: now_iso(),
            kind: kind.to_owned(),
            actor: actor.to_owned(),
            status,
            detail,
        };
        let _ = self.store.append_event(&record.task_id, &event);
    }

    fn bump_locked(&self, st: &mut RuntimeState) {
        st.change_seq = st.change_seq.wrapping_add(1);
        let _ = self.events_tx.send(st.change_seq);
        self.changed.notify_all();
        if let Some(cb) = self.on_change.get() {
            cb();
        }
    }

    fn detail_view_of(&self, record: &TaskRecord) -> TaskDetailView {
        let handoff_dir = self.store.handoff_dir(&record.task_id);
        let handoff_files = self.store.scan_handoff_files(&record.task_id);
        let wt_unmerged = record
            .managed_worktree
            .as_ref()
            .is_some_and(git_ops::worktree_has_unmerged_changes);
        let wt_dir = record
            .managed_worktree
            .as_ref()
            .filter(|w| !w.cleaned)
            .map(|w| w.worktree_dir.as_path());
        let disk_usage = self.store.compute_task_disk_usage(&record.task_id, wt_dir);
        TaskDetailView {
            task_id: record.task_id.clone(),
            space_id: record.space_id.clone(),
            token_id: record.token_id.clone(),
            token_label: record.token_label.clone(),
            spec: record.spec.clone(),
            spec_hash: record.spec_hash.clone(),
            status: record.status,
            workspace_mode: record.workspace_mode,
            source_cwd: record.source_cwd.to_string_lossy().into_owned(),
            effective_cwd: record.effective_cwd.to_string_lossy().into_owned(),
            handoff_dir: handoff_dir.to_string_lossy().into_owned(),
            handoff_files,
            worktree_branch: record.managed_worktree.as_ref().map(|w| w.branch.clone()),
            worktree_merged: record.managed_worktree.as_ref().is_some_and(|w| w.merged),
            worktree_cleaned: record.managed_worktree.as_ref().is_some_and(|w| w.cleaned),
            worktree_has_unmerged: wt_unmerged,
            archived: record.archived,
            archived_at: record.archived_at.clone(),
            disk_usage,
            worker: record.worker.clone(),
            revision: record.revision,
            event_seq: record.event_seq,
            approved_by: record.approved_by.clone(),
            plan: record.plan.clone(),
            clarifications: record.clarifications.clone(),
            revisions: record.revisions.clone(),
            latest_result: record.latest_result.clone(),
            terminal_reason: record.terminal_reason.clone(),
            events: self.store.read_events(&record.task_id),
            created_at: record.created_at.clone(),
            updated_at: record.updated_at.clone(),
        }
    }

    fn audit_event(
        &self,
        client_ip: &str,
        principal: Option<&AgentPrincipal>,
        method: &str,
        endpoint: &str,
        path: Option<&str>,
        code: u16,
        detail: Option<&str>,
    ) {
        if let Some(sink) = self.audit.get() {
            sink.record_task_audit(AuditEntry {
                ts: now_iso(),
                client: client_ip.to_owned(),
                method: method.to_owned(),
                endpoint: Some(endpoint.to_owned()),
                authed: principal.is_some(),
                root: None,
                path: path.map(str::to_owned),
                code,
                bytes: None,
                search_backend: None,
                search_ms: None,
                token_id: principal.map(|p| p.token_id.clone()),
                token_name: principal.map(|p| p.display_label()),
                actor: principal.map(|p| format!("muse:{}", p.display_label())),
                error: (code >= 400).then(|| detail.unwrap_or("error").to_owned()),
            });
        }
    }
}

fn ensure_worker_owner(record: &TaskRecord, worker_id: &str) -> Result<(), TaskError> {
    let Some(owner) = record.worker.as_ref() else {
        return Err(TaskError::Conflict("task has not been claimed".to_owned()));
    };
    if owner.worker_id != worker_id {
        return Err(TaskError::Forbidden(
            "task is claimed by a different worker".to_owned(),
        ));
    }
    Ok(())
}

fn approval_view_of(record: &TaskRecord, now_ms: i64) -> TaskApprovalView {
    let expires_in_sec = record
        .approval_expires_at_ms
        .map(|exp| ((exp - now_ms).max(0) / 1000) as u64)
        .unwrap_or(0);
    TaskApprovalView {
        task_id: record.task_id.clone(),
        space_id: record.space_id.clone(),
        title: record.spec.title.clone(),
        goal: record.spec.goal.clone(),
        root: record.spec.root.clone(),
        cwd: record.spec.cwd.clone(),
        token_id: record.token_id.clone(),
        token_label: record.token_label.clone(),
        spec_hash: record.spec_hash.clone(),
        acceptance_count: record.spec.acceptance_criteria.len(),
        out_of_scope_count: record.spec.out_of_scope.len(),
        workspace_mode: record.workspace_mode,
        require_plan_review: record.spec.require_plan_review,
        created_at: record.created_at.clone(),
        expires_in_sec,
    }
}

fn status_view_of(record: &TaskRecord, now_ms: i64) -> AgentTaskStatusView {
    let approval_hint = (record.status == AgentTaskStatus::AwaitingApproval).then(|| {
        let expires_in_sec = record
            .approval_expires_at_ms
            .map(|exp| ((exp - now_ms).max(0) / 1000) as u64)
            .unwrap_or(0);
        TaskApprovalHint {
            task_id: record.task_id.clone(),
            spec_hash: record.spec_hash.clone(),
            expires_in_sec,
        }
    });
    let pending_question = record
        .clarifications
        .iter()
        .rev()
        .find(|q| q.answer.is_none())
        .cloned();
    let drift_warnings = record
        .latest_result
        .as_ref()
        .map(|r| r.git_evidence.drift_warnings.clone())
        .unwrap_or_default();
    AgentTaskStatusView {
        task_id: record.task_id.clone(),
        space_id: record.space_id.clone(),
        status: record.status,
        spec_hash: record.spec_hash.clone(),
        workspace_mode: record.workspace_mode,
        revision: record.revision,
        max_revisions: record.spec.max_revisions,
        event_seq: record.event_seq,
        worker: record.worker.clone(),
        approval_hint,
        submitted_plan: record.plan.clone(),
        pending_question,
        latest_revision_feedback: record.revisions.last().cloned(),
        drift_warnings,
        terminal_reason: record.terminal_reason.clone(),
        updated_at: record.updated_at.clone(),
    }
}

fn build_boundary_notice(
    effective_cwd: &Path,
    handoff_dir: &Path,
    spec: &super::model::TaskSpec,
) -> String {
    let mut lines = vec![
        format!(
            "REMOTE TASK BOUNDARY: Make code changes strictly inside `{}`.",
            effective_cwd.display()
        ),
        format!(
            "HANDOFF ARTIFACTS: Write non-code deliverables (reports, screenshots, logs, summaries) into `{}` so the code repository stays clean.",
            handoff_dir.display()
        ),
        "Do NOT read or modify user credentials (~/.ssh, ~/.muse-bridge, browser profiles) or .git/hooks / .git/config.".to_owned(),
    ];
    if !spec.scope_paths.is_empty() {
        lines.push(format!(
            "Allowed scope_paths: {}",
            spec.scope_paths.join(", ")
        ));
    }
    if !spec.out_of_scope.is_empty() {
        lines.push(format!("Out of scope: {}", spec.out_of_scope.join("; ")));
    }
    if spec.require_plan_review {
        lines.push(
            "PLAN-FIRST GATE: Inspect code only, then call muselink_submit_plan and wait for approval before editing files."
                .to_owned(),
        );
    }
    lines.join("\n")
}

fn short_id() -> String {
    token::generate().chars().take(12).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::process::Command;

    use crate::core::access::{AccessPolicy, GrantScope, ScopeMode};
    use crate::core::agent_tokens::AgentTokenScopes;
    use crate::profile::{ProfileKind, RuntimeProfile};

    fn run_git(cwd: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(cwd)
            .args(args)
            .output()
            .expect("git must be installed");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn setup_test_env(
        inbox_mode: AgentTaskInboxMode,
    ) -> (PathBuf, PathBuf, Arc<AgentTaskRuntime>, AgentPrincipal) {
        let base = std::env::temp_dir().join(format!("muselink-at-test-{}", token::generate()));
        let home = base.join("home");
        let root_dir = base.join("workspace");
        let project_dir = root_dir.join("repo");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&project_dir).unwrap();

        run_git(&project_dir, &["init"]);
        run_git(
            &project_dir,
            &["config", "user.email", "test@muselink.local"],
        );
        run_git(&project_dir, &["config", "user.name", "MuseLink Test"]);
        std::fs::create_dir_all(project_dir.join("src")).unwrap();
        std::fs::write(project_dir.join("src/app.rs"), "fn main() {}\n").unwrap();
        std::fs::write(project_dir.join("README.md"), "# Demo\n").unwrap();
        run_git(&project_dir, &["add", "."]);
        run_git(&project_dir, &["commit", "-m", "initial commit"]);

        let policy = AccessPolicy {
            mode: ScopeMode::Folders,
            roots: BTreeMap::from([("work".to_owned(), root_dir)]),
            network_roots: BTreeMap::new(),
            folder_grants: None,
            disks: None,
            search: GrantScope::Folders,
            read: GrantScope::Folders,
            write: GrantScope::Folders,
        };
        let profile = RuntimeProfile {
            kind: ProfileKind::Production,
            onboarding_qa: false,
            home: home.clone(),
        };
        let (access, err) = AccessRuntime::open(&profile);
        assert!(err.is_none(), "access open failed: {err:?}");
        access.save_and_reconcile(policy, true, || {}).unwrap();

        let rt = AgentTaskRuntime::new(
            &home,
            true,
            WorkspaceMode::ManagedWorktree,
            inbox_mode,
            access,
        );
        let principal = AgentPrincipal {
            token_id: "tok_test_1".to_owned(),
            muse_name: Some("Landou".to_owned()),
            previous_muse_name: None,
            note: String::new(),
            token_hint: "mfa_test…1234".to_owned(),
            scopes: AgentTokenScopes {
                search: true,
                read: true,
                write: true,
                exec: false,
                agent_tasks: false,
            },
            agent_task_inbox_mode: inbox_mode,
            roots: None,
        };
        (base, project_dir, rt, principal)
    }

    fn sample_req(idem: &str, mode: Option<WorkspaceMode>) -> AgentTaskSubmitRequest {
        AgentTaskSubmitRequest {
            title: "Add helper function".to_owned(),
            goal: "Implement greeting helper in src/app.rs".to_owned(),
            root: "work".to_owned(),
            cwd: "repo".to_owned(),
            acceptance_criteria: vec!["src/app.rs contains greet()".to_owned()],
            out_of_scope: vec!["Do not touch README.md".to_owned()],
            scope_paths: vec!["src".to_owned()],
            context_refs: vec!["src/app.rs".to_owned()],
            instructions: Some("Keep changes minimal".to_owned()),
            require_plan_review: true,
            workspace_mode: mode,
            space: Some("Submachine".to_owned()),
            parent_task_id: None,
            depends_on: Vec::new(),
            timeout_sec: Some(600),
            max_revisions: Some(2),
            idempotency_key: idem.to_owned(),
        }
    }

    #[test]
    fn full_lifecycle_worktree_plan_clarify_drift_and_revision_escalation() {
        let (base, project_dir, rt, principal) = setup_test_env(AgentTaskInboxMode::StrictApproval);

        // 1. Submit task -> awaits approval & invisible to MCP.
        let (code, view) = rt
            .submit_task(&principal, sample_req("idem-1", None), "127.0.0.1")
            .unwrap();
        assert_eq!(code, 202);
        assert_eq!(view.status, AgentTaskStatus::AwaitingApproval);
        assert!(rt.list_tasks_for_mcp(None, None).is_empty());

        // Idempotent duplicate returns same task_id.
        let (_, dup) = rt
            .submit_task(&principal, sample_req("idem-1", None), "127.0.0.1")
            .unwrap();
        assert_eq!(dup.task_id, view.task_id);

        // 2. Approve -> visible in MCP inbox.
        let approved = rt
            .decide_approval(&view.task_id, true, "desktop:local", None)
            .unwrap();
        assert_eq!(approved.status, AgentTaskStatus::Queued);
        assert_eq!(rt.list_tasks_for_mcp(None, None).len(), 1);

        // 3. CAS claim: first succeeds, second conflicts.
        let w1 = WorkerIdentity {
            worker_kind: "antigravity".to_owned(),
            worker_id: "agy-1".to_owned(),
            worker_name: Some("Antigravity".to_owned()),
            worker_session_id: Some("conv-1".to_owned()),
            external_ref: None,
            identity_verified: true,
            identity_source: "spoofed".to_owned(),
        };
        let snap_queued = rt.snapshot();
        assert_eq!(snap_queued.queued_count, 1);
        assert_eq!(rt.attention_counts(), (1, 0));
        let claimed = rt.claim_task(&view.task_id, w1, None).unwrap();
        assert_eq!(claimed.status, AgentTaskStatus::Planning);
        let claimed_detail = rt.get_task_detail(&view.task_id).unwrap();
        let claimed_worker = claimed_detail.worker.unwrap();
        assert!(!claimed_worker.identity_verified);
        assert_eq!(claimed_worker.identity_source, "self_reported");
        assert_eq!(claimed.workspace_mode, WorkspaceMode::ManagedWorktree);
        assert_ne!(PathBuf::from(&claimed.effective_cwd), project_dir);
        assert!(
            PathBuf::from(&claimed.effective_cwd)
                .join("src/app.rs")
                .exists()
        );

        let w2 = WorkerIdentity {
            worker_kind: "orca".to_owned(),
            worker_id: "orca-bot-2".to_owned(),
            worker_name: None,
            worker_session_id: None,
            external_ref: None,
            identity_verified: false,
            identity_source: "self_reported".to_owned(),
        };
        assert!(matches!(
            rt.claim_task(&view.task_id, w2, None),
            Err(TaskError::Conflict(_))
        ));

        // 4. Plan-first submit & approve.
        let plan_view = rt
            .submit_plan(
                &view.task_id,
                "agy-1",
                PlanSubmitInput {
                    summary: "Add greet() to src/app.rs".to_owned(),
                    files_to_touch: vec!["src/app.rs".to_owned()],
                    risks: vec![],
                },
            )
            .unwrap();
        assert_eq!(plan_view.status, AgentTaskStatus::AwaitingPlanReview);

        let running_view = rt
            .reply_task(
                Some(&principal.token_id),
                "muse:Landou",
                &view.task_id,
                AgentTaskReplyRequest {
                    action: AgentTaskReplyAction::ApprovePlan,
                    message: Some("LGTM".to_owned()),
                    failed_criteria: vec![],
                },
            )
            .unwrap();
        assert_eq!(running_view.status, AgentTaskStatus::Running);

        // 5. Clarification pause & answer.
        let asked = rt
            .ask_clarification(
                &view.task_id,
                "agy-1",
                "Should greet return String?",
                vec!["Yes".to_owned(), "No".to_owned()],
            )
            .unwrap();
        assert_eq!(asked.status, AgentTaskStatus::NeedsInput);
        assert!(asked.pending_question.is_some());

        let answered = rt
            .reply_task(
                Some(&principal.token_id),
                "muse:Landou",
                &view.task_id,
                AgentTaskReplyRequest {
                    action: AgentTaskReplyAction::Answer,
                    message: Some("Yes, return String".to_owned()),
                    failed_criteria: vec![],
                },
            )
            .unwrap();
        assert_eq!(answered.status, AgentTaskStatus::Running);

        // 6. Modify files inside isolated worktree (including an out-of-scope & sensitive path to test drift detection).
        let wt_cwd = PathBuf::from(&claimed.effective_cwd);
        std::fs::write(
            wt_cwd.join("src/app.rs"),
            "fn main() {}\npub fn greet() -> String { \"hi\".into() }\n",
        )
        .unwrap();
        std::fs::write(wt_cwd.join("README.md"), "# Touched out of scope\n").unwrap();
        std::fs::create_dir_all(wt_cwd.join(".github")).unwrap();
        std::fs::write(wt_cwd.join(".github/ci.yml"), "name: test\n").unwrap();

        let result = rt
            .submit_result(
                &view.task_id,
                "agy-1",
                ResultSubmitInput {
                    summary: "Implemented greet()".to_owned(),
                    checklist: vec![ChecklistItem {
                        criterion: "src/app.rs contains greet()".to_owned(),
                        status: super::super::model::ChecklistStatus::Passed,
                        evidence: "Added pub fn greet()".to_owned(),
                    }],
                    verification_runs: vec![VerificationRun {
                        command: "cargo test".to_owned(),
                        exit_code: 0,
                        summary: "ok".to_owned(),
                    }],
                    external_ref: None,
                    self_reported_usage: None,
                },
            )
            .unwrap();
        assert_eq!(result.status, AgentTaskStatus::AwaitingReview);
        assert!(result.git_evidence.git_available);
        assert!(
            result
                .git_evidence
                .task_changed_files
                .iter()
                .any(|f| f == "src/app.rs")
        );
        assert!(
            result
                .git_evidence
                .out_of_scope_paths_touched
                .iter()
                .any(|f| f == "README.md")
        );
        assert!(
            result
                .git_evidence
                .sensitive_paths_touched
                .iter()
                .any(|f| f == ".github/ci.yml")
        );
        assert!(!result.git_evidence.drift_warnings.is_empty());

        // Primary repo stayed untouched!
        assert_eq!(
            std::fs::read_to_string(project_dir.join("README.md")).unwrap(),
            "# Demo\n"
        );

        // 7. Request revisions until max_revisions (2) triggers escalation.
        let rev2 = rt
            .reply_task(
                Some(&principal.token_id),
                "muse:Landou",
                &view.task_id,
                AgentTaskReplyRequest {
                    action: AgentTaskReplyAction::RequestRevision,
                    message: Some("Revert README.md".to_owned()),
                    failed_criteria: vec!["Do not touch README.md".to_owned()],
                },
            )
            .unwrap();
        assert_eq!(rev2.status, AgentTaskStatus::Running);
        assert_eq!(rev2.revision, 2);

        rt.submit_result(
            &view.task_id,
            "agy-1",
            ResultSubmitInput {
                summary: "Second attempt".to_owned(),
                checklist: vec![],
                verification_runs: vec![],
                external_ref: None,
                self_reported_usage: None,
            },
        )
        .unwrap();

        let escalated = rt
            .reply_task(
                Some(&principal.token_id),
                "muse:Landou",
                &view.task_id,
                AgentTaskReplyRequest {
                    action: AgentTaskReplyAction::RequestRevision,
                    message: Some("Still failing".to_owned()),
                    failed_criteria: vec![],
                },
            )
            .unwrap();
        assert_eq!(escalated.status, AgentTaskStatus::EscalatedToUser);

        // 8. Discard worktree cleans up directory and branch.
        rt.discard_worktree(&view.task_id).unwrap();
        assert!(!wt_cwd.exists());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn token_revoke_cancels_active_tasks_and_notify_direct_queues_immediately() {
        let (base, _, rt, principal) = setup_test_env(AgentTaskInboxMode::NotifyDirect);

        let (_, view) = rt
            .submit_task(
                &principal,
                sample_req("idem-direct", Some(WorkspaceMode::Inplace)),
                "127.0.0.1",
            )
            .unwrap();
        assert_eq!(view.status, AgentTaskStatus::Queued);
        assert_eq!(rt.list_tasks_for_mcp(None, None).len(), 1);

        let cancelled = rt.revoke_token_tasks(&principal.token_id, "emergency disable");
        assert_eq!(cancelled, 1);

        let after = rt
            .get_status_for(&principal.token_id, &view.task_id)
            .unwrap();
        assert_eq!(after.status, AgentTaskStatus::Cancelled);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn handoff_files_archive_restore_and_unmerged_guard_work() {
        let (base, _, rt, principal) = setup_test_env(AgentTaskInboxMode::NotifyDirect);

        let (_, view) = rt
            .submit_task(&principal, sample_req("idem-handoff", None), "127.0.0.1")
            .unwrap();
        let worker = WorkerIdentity {
            worker_kind: "antigravity".to_owned(),
            worker_id: "agy-h1".to_owned(),
            worker_name: Some("Antigravity".to_owned()),
            worker_session_id: None,
            external_ref: None,
            identity_verified: false,
            identity_source: "self_reported".to_owned(),
        };
        let claimed = rt.claim_task(&view.task_id, worker, None).unwrap();
        // Active task cannot be archived or deleted.
        assert!(matches!(
            rt.set_task_archived(&view.task_id, true),
            Err(TaskError::Conflict(_))
        ));
        assert!(matches!(
            rt.delete_task_to_trash(&view.task_id, true, true),
            Err(TaskError::Conflict(_))
        ));

        // Write handoff deliverable and an unmerged code edit in the isolated worktree.
        let handoff_dir = PathBuf::from(&claimed.handoff_dir);
        std::fs::write(handoff_dir.join("report.md"), "# QA Report\nAll passed.\n").unwrap();
        std::fs::write(
            PathBuf::from(&claimed.effective_cwd).join("src/app.rs"),
            "fn main() { println!(\"changed\"); }\n",
        )
        .unwrap();

        let res = rt
            .submit_result(
                &view.task_id,
                "agy-h1",
                ResultSubmitInput {
                    summary: "Done with report".to_owned(),
                    checklist: vec![],
                    verification_runs: vec![],
                    external_ref: None,
                    self_reported_usage: None,
                },
            )
            .unwrap();
        assert_eq!(res.handoff_files.len(), 1);
        assert_eq!(res.handoff_files[0].rel_path, "report.md");

        // Muse token can read handoff file; path traversal is rejected.
        let (bytes, digest) = rt
            .read_handoff_file_for(&principal.token_id, &view.task_id, "report.md")
            .unwrap();
        assert_eq!(bytes, b"# QA Report\nAll passed.\n");
        assert!(digest.starts_with("sha256-"));
        assert!(
            rt.read_handoff_file_for(&principal.token_id, &view.task_id, "../meta.json")
                .is_err()
        );

        // Verify inline handoff preview and per-file diff collection.
        let preview = rt.preview_handoff_file(&view.task_id, "report.md").unwrap();
        assert_eq!(preview.kind, "markdown");
        assert_eq!(preview.text.as_deref(), Some("# QA Report\nAll passed.\n"));
        let diffs = rt.get_task_file_diffs(&view.task_id).unwrap();
        assert_eq!(diffs.len(), 1);
        assert_eq!(diffs[0].path, "src/app.rs");
        assert!(diffs[0].additions >= 1);
        assert!(diffs[0].patch.contains("println!"));

        // Update space context and verify persistence.
        let updated_space = rt
            .update_space(&view.space_id, None, Some("Always run cargo test"))
            .unwrap();
        assert_eq!(
            updated_space.description.as_deref(),
            Some("Always run cargo test")
        );

        // Accept -> terminal -> archive & restore.
        rt.reply_task(
            Some(&principal.token_id),
            "muse:Landou",
            &view.task_id,
            AgentTaskReplyRequest {
                action: AgentTaskReplyAction::Accept,
                message: None,
                failed_criteria: vec![],
            },
        )
        .unwrap();
        let archived = rt.set_task_archived(&view.task_id, true).unwrap();
        assert!(archived.archived);
        assert!(archived.worktree_has_unmerged);

        // Deleting without forcing unmerged worktree is blocked fail-safe.
        assert!(matches!(
            rt.delete_task_to_trash(&view.task_id, true, false),
            Err(TaskError::Conflict(_))
        ));

        // Verify unmerged patch export captures the diff cleanly.
        let wt_state = {
            let st = rt.state.lock().unwrap();
            st.tasks
                .get(&view.task_id)
                .unwrap()
                .managed_worktree
                .clone()
                .unwrap()
        };
        let patch = git_ops::export_unmerged_patch(&wt_state).unwrap();
        assert!(patch.contains("println!"));

        let restored = rt.set_task_archived(&view.task_id, false).unwrap();
        assert!(!restored.archived);

        rt.discard_worktree(&view.task_id).unwrap();
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn space_archive_pending_task_archive_and_single_task_restore_work() {
        let (base, _, rt, principal) = setup_test_env(AgentTaskInboxMode::StrictApproval);

        let custom = rt.create_space("Release", Some("v0.7 context")).unwrap();
        let mut req1 = sample_req("idem-sp-1", Some(WorkspaceMode::Inplace));
        req1.space = Some(custom.space_id.clone());
        let mut req2 = sample_req("idem-sp-2", Some(WorkspaceMode::Inplace));
        req2.space = Some(custom.space_id.clone());

        let (_, t1) = rt.submit_task(&principal, req1, "127.0.0.1").unwrap();
        let (_, t2) = rt.submit_task(&principal, req2, "127.0.0.1").unwrap();
        assert_eq!(t1.status, AgentTaskStatus::AwaitingApproval);

        // Hover-archiving an AwaitingApproval task succeeds and can be undone cleanly.
        let t1_arch = rt.set_task_archived(&t1.task_id, true).unwrap();
        assert!(t1_arch.archived);
        assert_eq!(rt.snapshot().archived_tasks_count, 1);
        let t1_restored = rt.set_task_archived(&t1.task_id, false).unwrap();
        assert!(!t1_restored.archived);
        assert_eq!(rt.snapshot().archived_tasks_count, 0);

        // Archiving default space is rejected.
        assert!(matches!(
            rt.set_space_archived(DEFAULT_SPACE_ID, true),
            Err(TaskError::Conflict(_))
        ));

        // Archiving custom space hides both tasks from active counts and reports archived stats.
        let archived_sp = rt.set_space_archived(&custom.space_id, true).unwrap();
        assert!(archived_sp.archived);
        let snap = rt.snapshot();
        assert_eq!(snap.archived_spaces_count, 1);
        assert_eq!(snap.archived_tasks_count, 2);
        assert_eq!(snap.active_count, 0);

        // Restoring a single task from an archived space auto-unarchives the space
        // while keeping sibling space-archived tasks individually archived.
        let single_restored = rt.set_task_archived(&t1.task_id, false).unwrap();
        assert!(!single_restored.archived);
        let snap_after = rt.snapshot();
        assert_eq!(snap_after.archived_spaces_count, 0);
        assert_eq!(snap_after.archived_tasks_count, 1);
        let t2_after = rt.get_task_detail(&t2.task_id).unwrap();
        assert!(t2_after.archived);

        let _ = std::fs::remove_dir_all(&base);
    }
}
