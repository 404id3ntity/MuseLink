import {
  AlertTriangle,
  BookOpen,
  FolderKanban,
  GitBranch,
  Inbox,
  Plus,
  Settings2,
  Trash2,
} from "lucide-react";
import { useLanguage } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { partitionActiveTasks, statusMeta } from "@/components/tasks/task-meta";
import { formatBytes, type TaskDetailView, type TaskSpaceSummary } from "@/lib/use-bridge";
import { cn } from "@/lib/utils";

function TaskListItem({
  task,
  selected,
  onSelect,
}: {
  task: TaskDetailView;
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useLanguage();
  const meta = statusMeta(t, task.status);
  const hasDrift = (task.latest_result?.git_evidence.drift_warnings.length ?? 0) > 0;

  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full flex-col gap-1.5 rounded-lg border px-2.5 py-2 text-left transition-colors",
        selected
          ? "border-foreground/30 bg-muted/65"
          : "border-transparent bg-muted/20 hover:bg-muted/45",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="line-clamp-2 text-xs font-medium text-foreground">{task.spec.title}</span>
        <Badge variant={meta.variant} className="shrink-0 px-1.5 py-0 text-[10px]">
          {meta.label}
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
        <span className="max-w-24 truncate">{task.token_label}</span>
        <span>→</span>
        <span className="max-w-24 truncate">
          {task.worker?.worker_name ?? task.worker?.worker_kind ?? t("等待接取")}
        </span>
        <span>·</span>
        <span className="tabular-nums">
          R{task.revision}/{task.spec.max_revisions}
        </span>
        {task.worktree_branch && !task.worktree_cleaned ? (
          <Badge variant="outline" className="gap-1 px-1 py-0 text-[10px]">
            <GitBranch className="size-2.5" />
            {t("独立副本")}
          </Badge>
        ) : null}
        {hasDrift ? (
          <Badge variant="danger" className="gap-1 px-1 py-0 text-[10px]">
            <AlertTriangle className="size-2.5" />
            {t("超出约定范围")}
          </Badge>
        ) : null}
      </div>
    </button>
  );
}

export function TaskSidebar({
  spaces,
  selectedSpaceId,
  onSelectSpace,
  onCreateSpace,
  onEditSpaceContext,
  onDeleteSpace,
  listFilter,
  onChangeFilter,
  filteredTasks,
  archivedCount,
  archivedBytes,
  selectedTaskId,
  onSelectTask,
  onPurgeArchived,
  setupExpanded,
  onExpandSetup,
}: {
  spaces: TaskSpaceSummary[];
  selectedSpaceId: string;
  onSelectSpace: (spaceId: string) => void;
  onCreateSpace: () => void;
  onEditSpaceContext: (space: TaskSpaceSummary) => void;
  onDeleteSpace: (spaceId: string, spaceLabel: string) => void;
  listFilter: "active" | "archived";
  onChangeFilter: (next: "active" | "archived") => void;
  filteredTasks: TaskDetailView[];
  archivedCount: number;
  archivedBytes: number;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  onPurgeArchived: () => void;
  setupExpanded: boolean;
  onExpandSetup: () => void;
}) {
  const { t } = useLanguage();
  const activeSpace = spaces.find((s) => s.space_id === selectedSpaceId) ?? spaces[0] ?? null;
  const { attention, others } = listFilter === "active"
    ? partitionActiveTasks(filteredTasks)
    : { attention: [], others: filteredTasks };

  return (
    <Card className="flex min-h-[480px] flex-col gap-0 overflow-hidden py-0">
      {/* 空间切换与空间上下文说明 */}
      <div className="flex flex-col gap-2 p-3 pb-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{t("任务空间")}</span>
            <span className="text-caption tabular-nums text-muted-foreground/75">
              {spaces.length}
            </span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
            onClick={onCreateSpace}
          >
            <Plus data-icon="inline-start" />
            {t("新建")}
          </Button>
        </div>

        <div className="flex max-h-36 flex-col gap-0.5 overflow-y-auto">
          {spaces.map((space) => {
            const active = space.space_id === selectedSpaceId;
            const spaceLabel = space.space_id === "default" ? t("默认空间") : space.name;
            return (
              <div
                key={space.space_id}
                className={cn(
                  "group flex h-8 items-center justify-between gap-1 rounded-md px-2 text-xs transition-colors",
                  active
                    ? "bg-muted font-medium text-foreground"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelectSpace(space.space_id)}
                  className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <FolderKanban className="size-3.5 shrink-0 opacity-75" />
                    <span className="truncate">{spaceLabel}</span>
                  </span>
                  {space.needs_attention > 0 ? (
                    <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
                      {space.needs_attention}
                    </Badge>
                  ) : space.total_tasks > 0 ? (
                    <span className="text-caption tabular-nums text-muted-foreground">
                      {space.total_tasks}
                    </span>
                  ) : null}
                </button>
                {space.space_id !== "default" && space.active_tasks === 0 ? (
                  <button
                    type="button"
                    title={t("删除空间")}
                    aria-label={t("删除空间")}
                    onClick={() => onDeleteSpace(space.space_id, spaceLabel)}
                    className="rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:text-status-error group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    <Trash2 className="size-3" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>

        {activeSpace ? (
          <button
            type="button"
            onClick={() => onEditSpaceContext(activeSpace)}
            className="flex w-full items-start gap-1.5 rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5 text-left text-[11px] text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground"
          >
            <BookOpen className="mt-0.5 size-3.5 shrink-0 opacity-75" />
            <span className="line-clamp-2 min-w-0 flex-1">
              {activeSpace.description?.trim()
                ? activeSpace.description
                : t("添加空间上下文说明（领单时自动发给本机 Agent）")}
            </span>
          </button>
        ) : null}
      </div>

      <Separator />

      {/* 任务列表区：待我处理置顶分组 + 进行与最近 / 已归档 */}
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-3 pt-2.5">
        <Tabs value={listFilter} onValueChange={(v) => onChangeFilter(v as "active" | "archived")}>
          <TabsList className="grid h-8 w-full grid-cols-2">
            <TabsTrigger value="active" className="px-2 text-xs">
              {t("进行与最近")}
            </TabsTrigger>
            <TabsTrigger value="archived" className="px-2 text-xs">
              {archivedCount > 0 ? t("已归档 ({0})", archivedCount) : t("已归档")}
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {listFilter === "archived" && archivedCount > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs">
            <span className="text-muted-foreground">
              {t("已归档占约 {0}", formatBytes(archivedBytes))}
            </span>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-xs text-status-error hover:text-status-error"
              onClick={onPurgeArchived}
            >
              <Trash2 data-icon="inline-start" />
              {t("清空已归档")}
            </Button>
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto">
          {filteredTasks.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-3 py-8 text-center text-caption text-muted-foreground">
              <Inbox className="size-5 opacity-45" />
              <span>
                {listFilter === "archived"
                  ? t("已结束的任务归档后会暂存在这里，支持随时还原或移至系统回收站释放空间。")
                  : t("让 Muse 派发一个任务后，它会自动出现在这里；点上方「接入与设置」可复制本机 Agent 协作说明。")}
              </span>
              {listFilter === "active" && !setupExpanded ? (
                <Button size="sm" variant="outline" onClick={onExpandSetup}>
                  <Settings2 data-icon="inline-start" />
                  {t("查看本机 Agent 接入")}
                </Button>
              ) : null}
            </div>
          ) : (
            <>
              {attention.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center gap-1.5 px-1 text-[11px] font-medium text-status-warning">
                    <span className="size-1.5 rounded-full bg-status-warning" aria-hidden="true" />
                    <span>{t("待我处理 ({0})", attention.length)}</span>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {attention.map((task) => (
                      <TaskListItem
                        key={task.task_id}
                        task={task}
                        selected={task.task_id === selectedTaskId}
                        onSelect={() => onSelectTask(task.task_id)}
                      />
                    ))}
                  </div>
                </div>
              ) : null}

              {others.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {attention.length > 0 ? (
                    <div className="px-1 text-[11px] font-medium text-muted-foreground">
                      {t("其他任务 ({0})", others.length)}
                    </div>
                  ) : null}
                  <div className="flex flex-col gap-1.5">
                    {others.map((task) => (
                      <TaskListItem
                        key={task.task_id}
                        task={task}
                        selected={task.task_id === selectedTaskId}
                        onSelect={() => onSelectTask(task.task_id)}
                      />
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </Card>
  );
}
