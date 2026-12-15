import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  FileText,
  FolderGit2,
  GitMerge,
  Send,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { useLanguage } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { DiffViewer } from "@/components/tasks/diff-viewer";
import { HandoffSection } from "@/components/tasks/handoff-section";
import { MarkdownView } from "@/components/tasks/markdown-view";
import { isTerminal, statusMeta } from "@/components/tasks/task-meta";
import { formatBytes, type TaskDetailView } from "@/lib/use-bridge";
import { cn } from "@/lib/utils";

export function TaskDetail({
  task,
  busy = false,
  replyText,
  onReplyTextChange,
  onApproval,
  onReply,
  onCancel,
  onToggleArchive,
  onOpenTrash,
  onOpenHandoffFolder,
  onMergeWorktree,
  onDiscardWorktree,
  onClose,
  className,
}: {
  task: TaskDetailView | null;
  busy?: boolean;
  replyText: string;
  onReplyTextChange: (value: string) => void;
  onApproval: (taskId: string, approve: boolean) => void;
  onReply: (
    taskId: string,
    action: "answer" | "approve_plan" | "reject_plan" | "accept" | "request_revision",
    message?: string,
  ) => void;
  onCancel: (task: TaskDetailView) => void;
  onToggleArchive: (task: TaskDetailView, archived: boolean) => void;
  onOpenTrash: (task: TaskDetailView) => void;
  onOpenHandoffFolder: (taskId: string) => void;
  onMergeWorktree: (task: TaskDetailView) => void;
  onDiscardWorktree: (task: TaskDetailView) => void;
  onClose?: () => void;
  className?: string;
}) {
  const { t } = useLanguage();

  if (!task) {
    return (
      <Card className={cn("flex min-h-[480px] flex-col", className)}>
        <CardContent className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
          <FileText className="size-6 text-muted-foreground/45" />
          <span className="text-sm font-medium text-foreground">{t("选择一条任务查看详情")}</span>
          <p className="max-w-sm text-caption text-muted-foreground">
            {t("从左侧列表选择一条任务，查看目标、修改方案、交接文件与实际代码改动。")}
          </p>
        </CardContent>
      </Card>
    );
  }

  const meta = statusMeta(t, task.status);

  return (
    <Card className={cn("flex min-h-[480px] flex-col", className)}>
      <CardHeader className="gap-1.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <CardTitle className="min-w-0 flex-1 text-base">{task.spec.title}</CardTitle>
          <div className="flex shrink-0 items-center gap-1.5">
            <Badge variant={meta.variant}>{meta.label}</Badge>
            {onClose ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label={t("关闭详情")}
                onClick={onClose}
                className="size-7 p-0 text-muted-foreground hover:text-foreground"
              >
                <X className="size-4" />
              </Button>
            ) : null}
          </div>
        </div>
        <CardDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-xs break-all">
          <span>{task.task_id}</span>
          <span>·</span>
          <span>{task.effective_cwd}</span>
          {task.worker?.worker_session_id ? (
            <>
              <span>·</span>
              <span className="text-muted-foreground/80">
                session:{task.worker.worker_session_id}
              </span>
            </>
          ) : null}
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-4 text-sm">
        {/* 1. 待确认入箱 */}
        {task.status === "awaiting_approval" ? (
          <div className="flex flex-col gap-2.5 rounded-lg border border-status-warning/45 bg-banner-sandbox-bg/30 p-3">
            <span className="font-medium text-status-warning">{t("此任务正在等待确认")}</span>
            <p className="text-caption text-muted-foreground">
              {t("确认放行后，你可以在 Claude、Codex、Antigravity 或 Cursor 中接取并执行此任务。")}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy} onClick={() => onApproval(task.task_id, true)}>
                <CheckCircle2 data-icon="inline-start" />
                {t("放行入箱")}
              </Button>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => onApproval(task.task_id, false)}>
                <XCircle data-icon="inline-start" />
                {t("拒绝")}
              </Button>
            </div>
          </div>
        ) : null}

        {/* 1.5 达到返工上限或需要人工介入提示 */}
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

        {/* 2. 目标、验收标准与边界（目标支持 Markdown） */}
        <div className="flex flex-col gap-2">
          <span className="text-caption font-medium text-muted-foreground">{t("目标")}</span>
          <MarkdownView content={task.spec.goal} className="text-sm" />
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-md border p-2.5">
              <span className="text-caption font-medium text-muted-foreground">{t("验收标准")}</span>
              {task.spec.acceptance_criteria.length > 0 ? (
                <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-foreground">
                  {task.spec.acceptance_criteria.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">{t("未指定")}</p>
              )}
            </div>
            <div className="rounded-md border p-2.5">
              <span className="text-caption font-medium text-muted-foreground">
                {t("明确不做（边界）")}
              </span>
              {task.spec.out_of_scope.length > 0 ? (
                <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {task.spec.out_of_scope.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">{t("未指定")}</p>
              )}
            </div>
          </div>
        </div>

        {/* 3. 修改方案确认（支持 Markdown） */}
        {task.plan ? (
          <div className="flex flex-col gap-2 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">{t("修改方案确认")}</span>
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

        {/* 4. 澄清问答 */}
        {task.clarifications.length > 0 ? (
          <div className="flex flex-col gap-2 rounded-lg border p-3">
            <span className="font-medium text-foreground">{t("澄清问答")}</span>
            {task.clarifications.map((q) => (
              <div key={q.id} className="flex flex-col gap-1 rounded bg-muted/40 p-2 text-xs">
                <span className="font-medium text-foreground">Q: {q.question}</span>
                {q.answer ? <span className="text-muted-foreground">A: {q.answer}</span> : null}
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
                  placeholder={t("输入答复…")}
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

        {/* 5. 交接文件（支持内联预览 Markdown / 文本 / 图片） */}
        <HandoffSection
          taskId={task.task_id}
          files={task.handoff_files}
          onOpenFolder={onOpenHandoffFolder}
        />

        {/* 6. 实际代码改动、按文件折叠 Diff 查看器与验收 */}
        {task.latest_result ? (
          <div className="flex flex-col gap-2.5 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <FolderGit2 className="size-4" />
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
                <span className="font-mono text-muted-foreground">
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
            ) : (
              <span className="text-caption text-muted-foreground">
                {t("目标目录非 Git 仓库，跳过 Git 变更比对。")}
              </span>
            )}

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

        {/* 7. 副本合并、归档暂存与移至系统回收站 */}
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
            ) : (
              <>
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
                <Button size="sm" variant="danger" disabled={busy} onClick={() => onOpenTrash(task)}>
                  <Trash2 data-icon="inline-start" />
                  {t("移至系统回收站")}
                </Button>
              </>
            )}
          </div>
        </div>

        {/* 8. 事件时间线 */}
        {task.events.length > 0 ? (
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
      </CardContent>
    </Card>
  );
}
