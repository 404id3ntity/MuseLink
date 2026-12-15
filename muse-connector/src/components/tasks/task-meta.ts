import type { Translate } from "@/lib/i18n";
import type { AgentTaskStatus, TaskDetailView, TaskEndpoint } from "@/lib/use-bridge";

export const TERMINAL_STATUSES: ReadonlySet<AgentTaskStatus> = new Set([
  "completed",
  "muse_acked",
  "failed",
  "timed_out",
  "cancelled",
  "denied",
  "expired",
  "escalated_to_user",
]);

export const ATTENTION_STATUSES: ReadonlySet<AgentTaskStatus> = new Set([
  "awaiting_approval",
  "awaiting_plan_review",
  "needs_input",
  "awaiting_review",
  "escalated_to_user",
  "blocked_by_dependency",
  "awaiting_muse_ack",
]);

export const REQUEUEABLE_STATUSES: ReadonlySet<AgentTaskStatus> = new Set([
  "claimed",
  "planning",
  "awaiting_plan_review",
  "running",
  "needs_input",
  "awaiting_review",
]);

export function isTerminal(status: AgentTaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/** 可在列表中直接归档的状态：已结束任务 + 尚未被认领的待确认/等待接取任务 */
export function isArchivable(status: AgentTaskStatus): boolean {
  return (
    TERMINAL_STATUSES.has(status) ||
    status === "awaiting_approval" ||
    status === "queued"
  );
}

export function isReverseHandoff(task: Pick<TaskDetailView, "direction">): boolean {
  return task.direction === "agent_to_muse";
}

export function canRequeueTask(task: Pick<TaskDetailView, "direction" | "status">): boolean {
  return !isReverseHandoff(task) && REQUEUEABLE_STATUSES.has(task.status);
}

export function needsUserAttention(
  status: AgentTaskStatus,
  hostRestartedStale = false,
): boolean {
  return ATTENTION_STATUSES.has(status) || (hostRestartedStale && !isTerminal(status));
}

export function formatEndpointLabel(
  t: Translate,
  endpoint: TaskEndpoint | undefined,
  fallback: string,
): string {
  if (!endpoint) return fallback;
  if (endpoint.kind === "muse") return endpoint.label || fallback;
  if (endpoint.kind === "user") return endpoint.label || t("你");
  return endpoint.label || endpoint.worker_kind || fallback;
}

export function statusMeta(
  t: Translate,
  status: AgentTaskStatus,
): {
  label: string;
  variant: "default" | "secondary" | "outline" | "warning" | "danger";
  textClass: string;
} {
  switch (status) {
    case "waiting_dependencies":
      return { label: t("等待前置"), variant: "secondary", textClass: "text-muted-foreground" };
    case "blocked_by_dependency":
      return { label: t("前置异常暂停"), variant: "warning", textClass: "text-status-warning" };
    case "awaiting_muse_ack":
      return { label: t("待 Muse 签收"), variant: "warning", textClass: "text-status-warning" };
    case "muse_acked":
      return { label: t("Muse 已签收"), variant: "secondary", textClass: "text-muted-foreground" };
    case "awaiting_approval":
      return { label: t("待确认"), variant: "warning", textClass: "text-status-warning" };
    case "queued":
      return { label: t("等待接取"), variant: "secondary", textClass: "text-muted-foreground" };
    case "claimed":
    case "planning":
      return { label: t("整理方案中"), variant: "secondary", textClass: "text-muted-foreground" };
    case "awaiting_plan_review":
      return { label: t("方案待确认"), variant: "warning", textClass: "text-status-warning" };
    case "running":
      return { label: t("执行中"), variant: "default", textClass: "text-link-accent" };
    case "needs_input":
      return { label: t("等待回答"), variant: "warning", textClass: "text-status-warning" };
    case "awaiting_review":
      return { label: t("待验收"), variant: "warning", textClass: "text-status-warning" };
    case "completed":
      return { label: t("已完成"), variant: "secondary", textClass: "text-muted-foreground" };
    case "escalated_to_user":
      return { label: t("需人工介入"), variant: "danger", textClass: "text-status-error" };
    case "failed":
    case "timed_out":
    case "denied":
      return { label: t("已终止"), variant: "danger", textClass: "text-status-error" };
    case "cancelled":
    case "expired":
      return { label: t("已取消"), variant: "outline", textClass: "text-muted-foreground" };
  }
}

export function sortActiveTasks(tasks: TaskDetailView[]): TaskDetailView[] {
  const attention: TaskDetailView[] = [];
  const others: TaskDetailView[] = [];
  for (const task of tasks) {
    if (needsUserAttention(task.status, task.host_restarted_stale)) attention.push(task);
    else others.push(task);
  }
  return [...attention, ...others];
}

/** 平台感知的回收站 / 废纸篓称谓（macOS 使用废纸篓，Windows/Linux 使用回收站） */
export function trashCopy(t: Translate, platform?: string | null) {
  const isMac = platform === "macos";
  return {
    isMac,
    moveShort: isMac ? t("移至废纸篓") : t("移至回收站"),
    moveSystem: isMac ? t("移至系统废纸篓") : t("移至系统回收站"),
    moveAllShort: isMac ? t("全部移至废纸篓") : t("全部移至回收站"),
    movingStatus: isMac ? t("正在移至系统废纸篓") : t("正在移至系统回收站"),
    movedWithBytes: (size: string) =>
      isMac ? t("已移至系统废纸篓（释放 {0}）", size) : t("已移至系统回收站（释放 {0}）", size),
    movedWithPatch: (size: string) =>
      isMac
        ? t("已移至系统废纸篓（含未合并代码补丁，释放 {0}）", size)
        : t("已移至系统回收站（含未合并代码补丁，释放 {0}）", size),
    confirmTaskTitle: isMac ? t("将任务移至系统废纸篓？") : t("将任务移至系统回收站？"),
    confirmTaskDesc: isMac
      ? t("任务记录与交接文件会以可读名称移入系统废纸篓，你可以随时从系统废纸篓找回；系统审计日志不受影响。")
      : t("任务记录与交接文件会以可读名称移入系统回收站，你可以随时从系统回收站找回；系统审计日志不受影响。"),
    unmergedPatchNote: isMac
      ? t("注意：该隔离副本尚有未合并改动。清理前会自动导出 unmerged-changes.patch 补丁随任务包一起移入系统废纸篓，以便事后找回。")
      : t("注意：该隔离副本尚有未合并改动。清理前会自动导出 unmerged-changes.patch 补丁随任务包一起移入系统回收站，以便事后找回。"),
    confirmSpaceTitle: (name: string) =>
      isMac ? t("将空间「{0}」移至系统废纸篓？", name) : t("将空间「{0}」移至系统回收站？", name),
    confirmSpaceDesc: isMac
      ? t("此空间下的已归档任务记录与交接文件将移入系统废纸篓（可随时找回）。带有未合并代码副本的任务将自动跳过保护。")
      : t("此空间下的已归档任务记录与交接文件将移入系统回收站（可随时找回）。带有未合并代码副本的任务将自动跳过保护。"),
    confirmPurgeTitle: isMac ? t("将全部已归档协作移至系统废纸篓？") : t("将全部已归档协作移至系统回收站？"),
    confirmPurgeDesc: isMac
      ? t("所有已归档空间与任务的记录及交接文件将移入系统废纸篓（可随时找回）。带有未合并代码副本的任务将自动跳过保护。")
      : t("所有已归档空间与任务的记录及交接文件将移入系统回收站（可随时找回）。带有未合并代码副本的任务将自动跳过保护。"),
    purgedSuccess: (count: number, size: string) =>
      isMac
        ? t("已将 {0} 条归档任务移至系统废纸篓（释放 {1}）", count, size)
        : t("已将 {0} 条归档任务移至系统回收站（释放 {1}）", count, size),
    archiveFooterHint: isMac
      ? t("移至系统废纸篓可随时找回；批量清空会自动跳过含未合并改动的任务。")
      : t("移至系统回收站可随时找回；批量清空会自动跳过含未合并改动的任务。"),
  };
}
