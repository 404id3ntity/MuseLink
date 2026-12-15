import type { Translate } from "@/lib/i18n";
import type { AgentTaskStatus, TaskDetailView } from "@/lib/use-bridge";

export const TERMINAL_STATUSES: ReadonlySet<AgentTaskStatus> = new Set([
  "completed",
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
]);

export function isTerminal(status: AgentTaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function needsUserAttention(status: AgentTaskStatus): boolean {
  return ATTENTION_STATUSES.has(status);
}

export function statusMeta(
  t: Translate,
  status: AgentTaskStatus,
): { label: string; variant: "default" | "secondary" | "outline" | "warning" | "danger" } {
  switch (status) {
    case "awaiting_approval":
      return { label: t("待确认入箱"), variant: "warning" };
    case "queued":
      return { label: t("等待接取"), variant: "secondary" };
    case "claimed":
    case "planning":
      return { label: t("整理方案中"), variant: "secondary" };
    case "awaiting_plan_review":
      return { label: t("方案待确认"), variant: "warning" };
    case "running":
      return { label: t("执行中"), variant: "default" };
    case "needs_input":
      return { label: t("等待回答"), variant: "warning" };
    case "awaiting_review":
      return { label: t("待验收"), variant: "warning" };
    case "completed":
      return { label: t("已完成"), variant: "secondary" };
    case "escalated_to_user":
      return { label: t("需人工介入"), variant: "danger" };
    case "failed":
    case "timed_out":
    case "denied":
      return { label: t("已终止"), variant: "danger" };
    case "cancelled":
    case "expired":
      return { label: t("已取消"), variant: "outline" };
  }
}

export function partitionActiveTasks(tasks: TaskDetailView[]): {
  attention: TaskDetailView[];
  others: TaskDetailView[];
} {
  const attention: TaskDetailView[] = [];
  const others: TaskDetailView[] = [];
  for (const task of tasks) {
    if (needsUserAttention(task.status)) attention.push(task);
    else others.push(task);
  }
  return { attention, others };
}
