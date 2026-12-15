import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  FileText,
  FolderGit2,
  GitBranch,
  GitMerge,
  LayoutGrid,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Send,
  Settings2,
  Trash2,
  Unlock,
  X,
  XCircle,
} from "lucide-react";
import { useLanguage } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { ConnectAgentButton } from "@/components/tasks/brand-logos";
import { DiffViewer } from "@/components/tasks/diff-viewer";
import { HandoffSection } from "@/components/tasks/handoff-section";
import { MarkdownView } from "@/components/tasks/markdown-view";
import {
  canRequeueTask,
  formatEndpointLabel,
  isArchivable,
  isReverseHandoff,
  isTerminal,
  statusMeta,
  trashCopy,
} from "@/components/tasks/task-meta";
import { formatBytes, type TaskDetailView } from "@/lib/use-bridge";
import { cn } from "@/lib/utils";

export function TaskDetail({
  task,
  mode = "list",
  spaceLabel,
  platform,
  busy = false,
  refreshing = false,
  replyText,
  onReplyTextChange,
  messageText,
  onMessageTextChange,
  onApproval,
  onReply,
  onPostMessage,
  onUnblock,
  onRequeue,
  onCancel,
  onToggleArchive,
  onOpenTrash,
  onOpenHandoffFolder,
  onMergeWorktree,
  onDiscardWorktree,
  onSwitchToCanvas,
  onRefresh,
  onOpenMcpModal,
  onClose,
  className,
}: {
  task: TaskDetailView | null;
  mode?: "list" | "canvas";
  spaceLabel?: string;
  platform?: string | null;
  busy?: boolean;
  refreshing?: boolean;
  replyText: string;
  onReplyTextChange: (value: string) => void;
  messageText: string;
  onMessageTextChange: (value: string) => void;
  onApproval: (task: TaskDetailView, approve: boolean) => void;
  onReply: (
    taskId: string,
    action: "answer" | "approve_plan" | "reject_plan" | "accept" | "request_revision",
    message?: string,
  ) => void;
  onPostMessage: (taskId: string, message: string) => void;
  onUnblock: (task: TaskDetailView) => void;
  onRequeue: (task: TaskDetailView) => void;
  onCancel: (task: TaskDetailView) => void;
  onToggleArchive: (task: TaskDetailView, archived: boolean) => void;
  onOpenTrash: (task: TaskDetailView) => void;
  onOpenHandoffFolder: (taskId: string) => void;
  onMergeWorktree: (task: TaskDetailView) => void;
  onDiscardWorktree: (task: TaskDetailView) => void;
  onSwitchToCanvas?: () => void;
  onRefresh?: () => void;
  onOpenMcpModal?: () => void;
  onClose?: () => void;
  className?: string;
}) {
  const { t } = useLanguage();
  const trash = trashCopy(t, platform);

  if (!task) {
    return (
      <Card className={cn("flex min-h-[520px] flex-col", className)}>
        <CardContent className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <FileText className="size-7 text-muted-foreground/45" />
          <span className="text-sm font-medium text-foreground">{t("任务详情")}</span>
          <p className="max-w-sm text-caption leading-relaxed text-muted-foreground">
            {t("从左侧列表选择一条任务，查看目标、修改方案、交接文件与实际代码改动。也可给任务空间添加上下文说明。")}
          </p>
          {onOpenMcpModal ? (
            <Button size="sm" variant="outline" className="mt-1" onClick={onOpenMcpModal}>
              <Settings2 data-icon="inline-start" />
              {t("配置 Agent 协作")}
            </Button>
          ) : null}
        </CardContent>
      </Card>
    );
  }

  const meta = statusMeta(t, task.status);
  const reverse = isReverseHandoff(task);
  const museLabel = formatEndpointLabel(t, reverse ? task.to : task.from, task.token_label);
  const workerLabel =
    task.worker?.worker_name ??
    task.worker?.worker_kind ??
    (reverse ? t("本机 Agent") : t("等待接取"));
  const isCanvas = mode === "canvas";
  const canArchive = isArchivable(task.status);
  const canRequeue = canRequeueTask(task);
  const canPostMessage = !isTerminal(task.status) && task.status !== "awaiting_approval";
  const messages = task.messages ?? [];
  const approvalAcceptLabel = reverse ? t("同意发送") : t("同意接收");

  const formatAnswerPrefix = (answeredBy?: string | null) => {
    if (!answeredBy) return t("回复：");
    if (
      answeredBy.startsWith("desktop:") ||
      answeredBy.startsWith("remote:") ||
      answeredBy.startsWith("user:")
    ) {
      return t("你回复：");
    }
    if (answeredBy.startsWith("muse:")) {
      return t("{0} 回复：", answeredBy.slice(5) || "Muse");
    }
    return t("{0} 回复：", answeredBy);
  };

  const subtitleText = reverse
    ? `${workerLabel} → ${museLabel}`
    : task.effective_cwd
      ? `${museLabel} → ${workerLabel} · ${task.effective_cwd}`
      : `${museLabel} → ${workerLabel}`;
  const subtitleTitle = task.worker
    ? `${task.task_id} · ${t("执行者名称由本机 MCP 客户端自报，未做身份验签；代码改动以 MuseLink 独立采集的 Git 差集为准。")}`
    : task.task_id;

  const formatMessageSender = (role: string, label: string) => {
    if (role === "user") return t("你");
    if (role === "system") return t("系统");
    return label;
  };

  const bodyContent = (
    <div className="flex flex-col gap-4 text-sm">
      {/* 1. 状态与异常提醒横幅 */}
      {task.status === "escalated_to_user" ? (
        <div className="flex flex-col gap-1.5 rounded-lg border border-status-error/45 bg-status-error/10 p-3 text-xs text-status-error">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <AlertTriangle className="size-4 shrink-0" />
            {t("此任务已暂停自动返工，需要你人工介入确认")}
          </span>
          <span className="text-foreground/85">
            {task.terminal_reason
              ? task.terminal_reason
              : t("任务已达到最大返工轮次上限。你可以检查下方的代码差异与交接文件，决定合并副本、放弃副本，或归档后重新派发。")}
          </span>
        </div>
      ) : null}

      {task.status === "blocked_by_dependency" ? (
        <div className="flex flex-col gap-2 rounded-lg border border-status-warning/45 bg-banner-sandbox-bg/30 p-3 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-status-warning">
            <AlertTriangle className="size-4 shrink-0" />
            {t("前置依赖异常，此任务已自动暂停")}
          </span>
          {task.terminal_reason ? (
            <span className="text-foreground/85">{task.terminal_reason}</span>
          ) : null}
          <div>
            <Button size="sm" variant="warning" disabled={busy} onClick={() => onUnblock(task)}>
              <Unlock data-icon="inline-start" />
              {t("解除熔断")}
            </Button>
          </div>
        </div>
      ) : null}

      {task.host_restarted_stale && !isTerminal(task.status) ? (
        <div className="flex flex-col gap-2 rounded-lg border border-status-warning/45 bg-banner-sandbox-bg/30 p-3 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-status-warning">
            <AlertTriangle className="size-4 shrink-0" />
            {t("应用或电脑曾重启，原 Agent 会话可能已断开")}
          </span>
          <span className="text-foreground/85">
            {t("已保留当前任务与独立副本现场。你可以检查改动，或点击释放认领让新的 Agent 会话接着完成。")}
          </span>
          {canRequeue ? (
            <div>
              <Button size="sm" variant="warning" disabled={busy} onClick={() => onRequeue(task)}>
                <RotateCcw data-icon="inline-start" />
                {t("释放认领")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {task.status === "awaiting_muse_ack" ? (
        <div className="rounded-lg border border-status-warning/45 bg-banner-sandbox-bg/30 p-3 text-xs text-foreground/90">
          {t("已送达 {0} 收件箱，等待对方拉取并签收。", museLabel)}
        </div>
      ) : null}

      {task.status === "muse_acked" ? (
        <div className="flex flex-col gap-1 rounded-lg border bg-muted/35 p-3 text-xs">
          <span className="font-medium text-foreground">
            {t("{0} 已签收此交接", museLabel)}
          </span>
          {task.muse_ack_note ? (
            <span className="text-muted-foreground">{task.muse_ack_note}</span>
          ) : null}
        </div>
      ) : null}

      {task.previous_attempt ? (
        <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/30 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">{t("前任交接现场")}</span>
            {task.previous_attempt.worktree_preserved ? (
              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                {t("已保留原独立副本")}
              </Badge>
            ) : null}
          </div>
          <span className="text-muted-foreground">
            {t(
              "交棒原因：{0}",
              task.previous_attempt.reason,
            )}
          </span>
          {task.previous_attempt.progress_summary ? (
            <MarkdownView content={task.previous_attempt.progress_summary} className="text-xs" />
          ) : null}
          {task.previous_attempt.changed_files.length > 0 ? (
            <span className="text-caption text-muted-foreground">
              {t("已保留 {0} 个改动文件", task.previous_attempt.changed_files.length)}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* 2. 目标、验收标准与边界 */}
      <div className="flex flex-col gap-2.5">
        {!isCanvas ? (
          <span className="text-caption font-medium text-muted-foreground">
            {reverse ? t("交接摘要") : t("目标")}
          </span>
        ) : null}
        <MarkdownView content={task.spec.goal} className={isCanvas ? "text-xs leading-relaxed" : "text-sm"} />
        {!isCanvas && !reverse ? (
          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="rounded-lg border p-3">
              <span className="text-caption font-medium text-muted-foreground">{t("验收标准")}</span>
              {task.spec.acceptance_criteria.length > 0 ? (
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-foreground">
                  {task.spec.acceptance_criteria.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1.5 text-xs text-muted-foreground">{t("未指定")}</p>
              )}
            </div>
            <div className="rounded-lg border p-3">
              <span className="text-caption font-medium text-muted-foreground">
                {t("明确不做（边界）")}
              </span>
              {task.spec.out_of_scope.length > 0 ? (
                <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {task.spec.out_of_scope.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1.5 text-xs text-muted-foreground">{t("未指定")}</p>
              )}
            </div>
          </div>
        ) : null}
      </div>

      {/* 3. 修改方案确认 */}
      {task.plan ? (
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">{t("修改方案确认")}</span>
            {task.plan.approved === true ? (
              <Badge variant="secondary">{t("已批准")}</Badge>
            ) : task.plan.approved === false ? (
              <Badge variant="danger">{t("已打回")}</Badge>
            ) : (
              <Badge variant="warning">{t("待确认")}</Badge>
            )}
          </div>
          <MarkdownView content={task.plan.summary} />
          {task.plan.files_to_touch.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {task.plan.files_to_touch.map((f) => (
                <code key={f} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                  {f}
                </code>
              ))}
            </div>
          ) : null}
          {task.status === "awaiting_plan_review" ? (
            <div className="mt-1 flex flex-col gap-2">
              <Input
                value={replyText}
                onChange={(e) => onReplyTextChange(e.target.value)}
                placeholder={t("选填：方案意见（打回时必填）")}
              />
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy} onClick={() => onReply(task.task_id, "approve_plan", replyText)}>
                  {t("批准方案")}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy || !replyText.trim()}
                  onClick={() => onReply(task.task_id, "reject_plan", replyText)}
                >
                  {t("打回方案")}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 4. 本机 Agent 提问与答复 */}
      {task.clarifications.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          <span className="text-xs font-medium text-foreground">
            {task.status === "needs_input"
              ? t("{0} 需要你确认", workerLabel)
              : t("{0} 提问记录", workerLabel)}
          </span>
          {task.clarifications.map((q) => (
            <div key={q.id} className="flex flex-col gap-1 rounded bg-muted/40 p-2 text-xs">
              <span className="font-medium text-foreground">
                {t("{0} 提问：", workerLabel)}
                {q.question}
              </span>
              {q.answer ? (
                <span className="text-muted-foreground">
                  {formatAnswerPrefix(q.answered_by)}
                  {q.answer}
                </span>
              ) : null}
            </div>
          ))}
          {task.status === "needs_input" ? (
            <div className="flex gap-2">
              <Input
                value={replyText}
                onChange={(e) => onReplyTextChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && replyText.trim() && !busy) {
                    e.preventDefault();
                    onReply(task.task_id, "answer", replyText);
                  }
                }}
                placeholder={t("回复 {0}，发送后它将继续执行…", workerLabel)}
              />
              <Button
                size="sm"
                disabled={busy || !replyText.trim()}
                onClick={() => onReply(task.task_id, "answer", replyText)}
              >
                <Send data-icon="inline-start" />
                {t("回复")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 4.5 任务内往来消息与追加指示 */}
      {messages.length > 0 || canPostMessage ? (
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
            <MessageSquare className="size-3.5" />
            {t("往来消息")}
          </span>
          {messages.length > 0 ? (
            <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
              {messages.map((msg) => (
                <div key={msg.id} className="flex flex-col gap-0.5 rounded bg-muted/40 p-2 text-xs">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {formatMessageSender(msg.sender_role, msg.sender_label)}
                    </span>
                    <span className="font-mono">#{msg.seq}</span>
                  </div>
                  <MarkdownView content={msg.body} className="text-xs" />
                </div>
              ))}
            </div>
          ) : null}
          {canPostMessage ? (
            <div className="flex gap-2">
              <Input
                value={messageText}
                onChange={(e) => onMessageTextChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && messageText.trim() && !busy) {
                    e.preventDefault();
                    onPostMessage(task.task_id, messageText);
                  }
                }}
                placeholder={t("向当前任务发送补充说明或追加指示…")}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !messageText.trim()}
                onClick={() => onPostMessage(task.task_id, messageText)}
              >
                <Send data-icon="inline-start" />
                {t("发送")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 5. 交接文件 */}
      <HandoffSection
        taskId={task.task_id}
        files={task.handoff_files}
        onOpenFolder={onOpenHandoffFolder}
      />

      {/* 6. 实际代码改动、按文件折叠 Diff 查看器与验收 */}
      {task.latest_result ? (
        <div className="flex flex-col gap-2.5 rounded-lg border p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <FolderGit2 className="size-3.5" />
              {t("实际代码改动与检查结果")}
            </span>
            <span className="text-caption text-muted-foreground">
              R{task.latest_result.revision}
            </span>
          </div>

          {task.latest_result.git_evidence.drift_warnings.length > 0 ? (
            <div className="flex flex-col gap-1 rounded-md border border-status-error/45 bg-status-error/10 p-2.5 text-xs text-status-error">
              <span className="font-medium">{t("检测到超出约定范围或敏感路径改动")}</span>
              {task.latest_result.git_evidence.drift_warnings.map((w, i) => (
                <span key={i}>{w}</span>
              ))}
            </div>
          ) : null}

          {task.latest_result.git_evidence.git_available ? (
            <div className="flex flex-col gap-2 text-xs">
              <span className="font-mono text-[11px] text-muted-foreground">
                {task.latest_result.git_evidence.branch ?? "HEAD"} ·{" "}
                {task.latest_result.git_evidence.base_commit ?? "?"} →{" "}
                {task.latest_result.git_evidence.head_commit ?? "?"}
              </span>
              <DiffViewer
                taskId={task.task_id}
                revision={task.latest_result.revision}
                changedFiles={task.latest_result.git_evidence.task_changed_files}
                sensitivePaths={task.latest_result.git_evidence.sensitive_paths_touched}
                outOfScopePaths={task.latest_result.git_evidence.out_of_scope_paths_touched}
                diffStat={task.latest_result.git_evidence.diff_stat}
                worktreeCleaned={task.worktree_cleaned}
              />
            </div>
          ) : !reverse ? (
            <span className="text-caption text-muted-foreground">
              {t("目标目录非 Git 仓库，跳过 Git 变更比对。")}
            </span>
          ) : null}

          {task.latest_result.verification_runs.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-muted-foreground">
                {t("验证命令结果")}
              </span>
              {task.latest_result.verification_runs.map((run, idx) => (
                <div
                  key={idx}
                  className="flex items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1 text-xs"
                >
                  <code className="truncate font-mono">{run.command}</code>
                  <Badge variant={run.exit_code === 0 ? "secondary" : "danger"}>
                    exit {run.exit_code}
                  </Badge>
                </div>
              ))}
            </div>
          ) : null}

          <div className="rounded bg-muted/30 p-2.5">
            <MarkdownView content={task.latest_result.summary} />
          </div>

          {task.status === "awaiting_review" ? (
            <div className="flex flex-col gap-2 pt-1">
              <Input
                value={replyText}
                onChange={(e) => onReplyTextChange(e.target.value)}
                placeholder={t("验收意见（打回返工时必填）")}
              />
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy} onClick={() => onReply(task.task_id, "accept", replyText)}>
                  <CheckCircle2 data-icon="inline-start" />
                  {t("验收通过")}
                </Button>
                <Button
                  size="sm"
                  variant="warning"
                  disabled={busy || !replyText.trim()}
                  onClick={() => onReply(task.task_id, "request_revision", replyText)}
                >
                  {t("打回返工")}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 7. 副本合并、归档与移至回收站/废纸篓 */}
      <div className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-muted-foreground">
          <span>{t("当前占用：{0}", formatBytes(task.disk_usage.total_bytes))}</span>
          <span className="tabular-nums">
            {t(
              "记录 {0} · 交接 {1} · 副本 {2}",
              formatBytes(task.disk_usage.record_bytes),
              formatBytes(task.disk_usage.handoff_bytes),
              formatBytes(task.disk_usage.worktree_bytes),
            )}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {task.worktree_branch && !task.worktree_cleaned ? (
            <>
              {!task.worktree_merged ? (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => onMergeWorktree(task)}>
                  <GitMerge data-icon="inline-start" />
                  {t("合并改动到主目录")}
                </Button>
              ) : (
                <Badge variant="secondary">{t("已合并")}</Badge>
              )}
              <Button size="sm" variant="outline" disabled={busy} onClick={() => onDiscardWorktree(task)}>
                <Trash2 data-icon="inline-start" />
                {task.worktree_merged ? t("清理临时副本") : t("放弃本次副本改动")}
              </Button>
            </>
          ) : null}

          {canRequeue ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onRequeue(task)}>
              <RotateCcw data-icon="inline-start" />
              {t("释放认领")}
            </Button>
          ) : null}

          {!isTerminal(task.status) ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              className="text-status-error hover:text-status-error"
              onClick={() => onCancel(task)}
            >
              {t("取消任务")}
            </Button>
          ) : null}

          {canArchive ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => onToggleArchive(task, !task.archived)}
            >
              {task.archived ? (
                <>
                  <ArchiveRestore data-icon="inline-start" />
                  {t("还原任务")}
                </>
              ) : (
                <>
                  <Archive data-icon="inline-start" />
                  {t("归档")}
                </>
              )}
            </Button>
          ) : null}

          {isTerminal(task.status) ? (
            <Button size="sm" variant="danger" disabled={busy} onClick={() => onOpenTrash(task)}>
              <Trash2 data-icon="inline-start" />
              {trash.moveSystem}
            </Button>
          ) : null}
        </div>
      </div>

      {/* 8. 事件时间线（仅在列表视图完整呈现，画布侧栏保持轻盈聚焦） */}
      {!isCanvas && task.events.length > 0 ? (
        <>
          <Separator />
          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-muted-foreground">
              {t("事件时间线")}
            </span>
            <div className="flex max-h-40 flex-col gap-1 overflow-auto text-xs text-muted-foreground">
              {task.events.map((ev) => (
                <div key={ev.seq} className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[11px]">#{ev.seq}</span>
                  <span className="font-medium text-foreground">{ev.kind}</span>
                  <span>({ev.actor})</span>
                  {ev.detail ? <span className="truncate">— {ev.detail}</span> : null}
                </div>
              ))}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );

  // 画布内嵌右侧栏模式（匹配 Figma 03a / 画布）
  if (isCanvas) {
    return (
      <div className={cn("flex min-h-0 flex-1 flex-col bg-card", className)}>
        <div className="flex flex-col gap-2 border-b p-4">
          <div className="flex items-start justify-between gap-2">
            <h3 className="min-w-0 flex-1 text-sm font-semibold leading-snug text-foreground">
              {task.spec.title}
            </h3>
            {onClose ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label={t("关闭详情")}
                onClick={onClose}
                className="size-6 shrink-0 p-0 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </Button>
            ) : null}
          </div>
          <p
            title={subtitleTitle}
            className="truncate text-caption text-muted-foreground"
          >
            {subtitleText}
          </p>
          {task.status === "awaiting_approval" ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button size="sm" disabled={busy} onClick={() => onApproval(task, true)}>
                <CheckCircle2 data-icon="inline-start" />
                {approvalAcceptLabel}
              </Button>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => onApproval(task, false)}>
                <XCircle data-icon="inline-start" />
                {t("拒绝")}
              </Button>
            </div>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">{bodyContent}</div>

        {onOpenMcpModal ? (
          <div className="border-t p-3">
            <ConnectAgentButton onClick={onOpenMcpModal} />
          </div>
        ) : null}
      </div>
    );
  }

  // 列表视图右侧卡片模式（匹配 Figma 02a / 协作 · 列表视图）
  return (
    <Card className={cn("flex min-h-[520px] flex-col gap-0 overflow-hidden py-0", className)}>
      {/* 卡片一体化顶栏：当前空间名 + 画布视图 / 刷新 */}
      {spaceLabel || onSwitchToCanvas || onRefresh ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
            <span className="truncate text-sm font-medium text-foreground">
              {spaceLabel ?? ""}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {onSwitchToCanvas ? (
                <Button size="sm" variant="outline" className="h-8 text-xs" onClick={onSwitchToCanvas}>
                  <LayoutGrid data-icon="inline-start" />
                  {t("画布视图")}
                </Button>
              ) : null}
              {onRefresh ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs"
                  disabled={refreshing}
                  onClick={onRefresh}
                >
                  <RefreshCw data-icon="inline-start" className={cn(refreshing && "animate-spin")} />
                  {t("刷新")}
                </Button>
              ) : null}
            </div>
          </div>
          <Separator />
        </>
      ) : null}

      <CardHeader className="gap-2 px-5 pt-5 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="min-w-0 text-base">{task.spec.title}</CardTitle>
          <Badge variant={meta.variant}>{meta.label}</Badge>
          {task.worktree_branch && !task.worktree_cleaned ? (
            <Badge variant="outline" className="gap-1 text-xs">
              <GitBranch className="size-3" />
              {t("独立副本")}
            </Badge>
          ) : null}
        </div>
        <CardDescription title={subtitleTitle} className="break-all text-xs">
          {subtitleText}
        </CardDescription>

        {/* 待确认行内主操作（精简直接，不再套厚重黄框） */}
        {task.status === "awaiting_approval" ? (
          <div className="flex flex-wrap items-center gap-2 pt-1.5">
            <Button size="sm" disabled={busy} onClick={() => onApproval(task, true)}>
              <CheckCircle2 data-icon="inline-start" />
              {approvalAcceptLabel}
            </Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => onApproval(task, false)}>
              <XCircle data-icon="inline-start" />
              {t("拒绝")}
            </Button>
          </div>
        ) : null}
      </CardHeader>

      <CardContent className="px-5 pt-2 pb-5">{bodyContent}</CardContent>
    </Card>
  );
}
