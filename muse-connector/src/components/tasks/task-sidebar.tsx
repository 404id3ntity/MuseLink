import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  BookOpen,
  FolderKanban,
  MoreHorizontal,
  Plus,
  Trash2,
} from "lucide-react";
import { useLanguage } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AgentBrandLogo, ConnectAgentButton, MuseLogo } from "@/components/tasks/brand-logos";
import {
  formatEndpointLabel,
  isArchivable,
  isReverseHandoff,
  sortActiveTasks,
  statusMeta,
} from "@/components/tasks/task-meta";
import type { TaskDetailView, TaskSpaceSummary } from "@/lib/use-bridge";
import { cn } from "@/lib/utils";

function TaskTreeItem({
  task,
  selected,
  busy,
  onSelect,
  onArchive,
}: {
  task: TaskDetailView;
  selected: boolean;
  busy: boolean;
  onSelect: () => void;
  onArchive: (task: TaskDetailView) => void;
}) {
  const { t } = useLanguage();
  const meta = statusMeta(t, task.status);
  const canArchive = isArchivable(task.status);
  const hasDrift = (task.latest_result?.git_evidence.drift_warnings.length ?? 0) > 0;
  const reverse = isReverseHandoff(task);
  const museLabel = formatEndpointLabel(
    t,
    reverse ? task.to : task.from,
    task.token_label,
  );
  const workerLabel = task.worker?.worker_name ?? task.worker?.worker_kind ?? null;
  const routeTooltip = reverse
    ? `${workerLabel ?? t("本机 Agent")} → ${museLabel}`
    : workerLabel
      ? `${museLabel} → ${workerLabel}`
      : `${museLabel} → ${t("等待接取")}`;
  const hasWarningFlag =
    Boolean(task.host_restarted_stale) || task.status === "blocked_by_dependency";

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "group/task relative flex w-full cursor-pointer flex-col gap-1.5 rounded-lg border px-2.5 py-2 text-left transition-colors focus-visible:outline focus-visible:outline-ring",
        selected
          ? "border-foreground/25 bg-muted/65"
          : "border-transparent bg-transparent hover:bg-muted/45",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {task.spec.title}
        </span>
        <div className="flex h-5 shrink-0 items-center">
          <span
            className={cn(
              "text-[11px] font-medium whitespace-nowrap",
              meta.textClass,
              canArchive && "group-hover/task:hidden group-focus-within/task:hidden",
            )}
          >
            {meta.label}
          </span>
          {canArchive ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t("归档")}
                  onClick={(e) => {
                    e.stopPropagation();
                    onArchive(task);
                  }}
                  className="hidden size-5 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:inline-flex focus-visible:outline focus-visible:outline-ring group-hover/task:inline-flex group-focus-within/task:inline-flex disabled:pointer-events-none disabled:opacity-50"
                >
                  <Archive className="size-3.5" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="right">{t("归档")}</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </div>

      <div
        className="flex items-center gap-1.5 text-[11px] text-muted-foreground"
        title={routeTooltip}
      >
        {reverse ? (
          <>
            <AgentBrandLogo
              workerKind={task.worker?.worker_kind}
              workerName={task.worker?.worker_name}
              className="size-3.5 text-foreground/85"
            />
            <ArrowRight className="size-2.5 shrink-0 opacity-60" />
            <MuseLogo className="size-3.5" />
          </>
        ) : (
          <>
            <MuseLogo className="size-3.5" />
            <ArrowRight className="size-2.5 shrink-0 opacity-60" />
            {task.worker ? (
              <AgentBrandLogo
                workerKind={task.worker.worker_kind}
                workerName={task.worker.worker_name}
                className="size-3.5 text-foreground/85"
              />
            ) : (
              <span className="truncate text-[11px] text-muted-foreground/75">{t("等待接取")}</span>
            )}
          </>
        )}
        <span className="opacity-60">·</span>
        <span className="tabular-nums">
          R{task.revision}/{task.spec.max_revisions}
        </span>
        {hasDrift ? (
          <AlertTriangle
            className="ml-auto size-3 shrink-0 text-status-error"
            aria-label={t("超出约定范围")}
          />
        ) : hasWarningFlag ? (
          <AlertTriangle
            className="ml-auto size-3 shrink-0 text-status-warning"
            aria-label={t("需人工关注")}
          />
        ) : null}
      </div>
    </div>
  );
}

function SpaceActionMenu({
  space,
  spaceLabel,
  hasInFlightTasks,
  busy,
  open,
  onOpenChange,
  onEditSpaceContext,
  onArchiveSpace,
  onDeleteSpace,
}: {
  space: TaskSpaceSummary;
  spaceLabel: string;
  hasInFlightTasks: boolean;
  busy: boolean;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onEditSpaceContext: (space: TaskSpaceSummary) => void;
  onArchiveSpace: (space: TaskSpaceSummary, spaceLabel: string) => void;
  onDeleteSpace: (spaceId: string, spaceLabel: string) => void;
}) {
  const { t } = useLanguage();
  const isDefault = space.space_id === "default";
  const hasActiveTasks = space.active_tasks > 0;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("空间操作")}
          onClick={(e) => e.stopPropagation()}
          className={cn(
            "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline focus-visible:outline-ring",
            open ? "opacity-100 bg-accent text-foreground" : "opacity-0 group-hover/space:opacity-100",
          )}
        >
          <MoreHorizontal className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" side="right" sideOffset={6} className="w-48 p-1.5">
        <div className="flex flex-col gap-0.5 text-xs">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              onOpenChange(false);
              onEditSpaceContext(space);
            }}
            className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
          >
            <BookOpen className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{t("编辑空间上下文")}</span>
          </button>

          {!isDefault ? (
            <>
              <button
                type="button"
                disabled={busy || hasInFlightTasks}
                title={hasInFlightTasks ? t("此空间仍有进行中的任务，请等待完成后再归档。") : undefined}
                onClick={() => {
                  onOpenChange(false);
                  onArchiveSpace(space, spaceLabel);
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
              >
                <Archive className="size-3.5 shrink-0 text-muted-foreground" />
                <span>{t("归档此空间")}</span>
              </button>

              <Separator className="my-1" />

              <button
                type="button"
                disabled={busy || hasActiveTasks}
                title={hasActiveTasks ? t("此空间仍有进行中的任务，请等待完成后再删除。") : undefined}
                onClick={() => {
                  onOpenChange(false);
                  onDeleteSpace(space.space_id, spaceLabel);
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-status-error transition-colors hover:bg-status-error/10 disabled:pointer-events-none disabled:opacity-45"
              >
                <Trash2 className="size-3.5 shrink-0" />
                <span>{t("删除空间")}</span>
              </button>
            </>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function TaskSidebar({
  spaces,
  allTasks,
  selectedSpaceId,
  selectedTaskId,
  busy = false,
  onSelectSpace,
  onSelectTask,
  onCreateSpace,
  onEditSpaceContext,
  onArchiveSpace,
  onDeleteSpace,
  onArchiveTask,
  onOpenMcpModal,
}: {
  spaces: TaskSpaceSummary[];
  allTasks: TaskDetailView[];
  selectedSpaceId: string;
  selectedTaskId: string | null;
  busy?: boolean;
  onSelectSpace: (spaceId: string) => void;
  onSelectTask: (taskId: string, spaceId: string) => void;
  onCreateSpace: () => void;
  onEditSpaceContext: (space: TaskSpaceSummary) => void;
  onArchiveSpace: (space: TaskSpaceSummary, spaceLabel: string) => void;
  onDeleteSpace: (spaceId: string, spaceLabel: string) => void;
  onArchiveTask: (task: TaskDetailView) => void;
  onOpenMcpModal: () => void;
}) {
  const { t } = useLanguage();
  const [openMenuSpaceId, setOpenMenuSpaceId] = useState<string | null>(null);

  const tasksBySpace = useMemo(() => {
    const map = new Map<string, TaskDetailView[]>();
    for (const task of allTasks) {
      if (task.archived) continue;
      const bucket = map.get(task.space_id) ?? [];
      bucket.push(task);
      map.set(task.space_id, bucket);
    }
    for (const [id, list] of map.entries()) {
      map.set(id, sortActiveTasks(list));
    }
    return map;
  }, [allTasks]);

  return (
    <Card className="flex min-h-[520px] flex-col gap-0 overflow-hidden py-0">
      {/* 顶部：任务空间 标题 + 新建按钮 */}
      <div className="flex items-center justify-between gap-2 px-3.5 pt-3.5 pb-2">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">{t("任务空间")}</span>
          <span className="text-caption tabular-nums text-muted-foreground/75">
            {spaces.length}
          </span>
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("新建任务空间")}
              className="size-6 p-0 text-muted-foreground hover:text-foreground"
              onClick={onCreateSpace}
            >
              <Plus className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">{t("新建任务空间")}</TooltipContent>
        </Tooltip>
      </div>

      {/* 中部：空间与嵌套任务树 */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2.5 pb-3">
        {spaces.map((space) => {
          const isSelectedSpace = space.space_id === selectedSpaceId;
          const spaceLabel = space.space_id === "default" ? t("默认空间") : space.name;
          const spaceTasks = tasksBySpace.get(space.space_id) ?? [];
          const hasInFlightTasks = spaceTasks.some((item) => !isArchivable(item.status));

          return (
            <div key={space.space_id} className="flex flex-col gap-1">
              <div
                className={cn(
                  "group/space flex h-8 items-center justify-between gap-1 rounded-md px-2 text-xs transition-colors",
                  isSelectedSpace
                    ? "bg-muted/75 font-medium text-foreground"
                    : "text-muted-foreground hover:bg-muted/45 hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelectSpace(space.space_id)}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                >
                  <FolderKanban className="size-3.5 shrink-0 opacity-75" />
                  <span className="truncate">{spaceLabel}</span>
                </button>
                <SpaceActionMenu
                  space={space}
                  spaceLabel={spaceLabel}
                  hasInFlightTasks={hasInFlightTasks}
                  busy={busy}
                  open={openMenuSpaceId === space.space_id}
                  onOpenChange={(next) => setOpenMenuSpaceId(next ? space.space_id : null)}
                  onEditSpaceContext={onEditSpaceContext}
                  onArchiveSpace={onArchiveSpace}
                  onDeleteSpace={onDeleteSpace}
                />
              </div>

              {/* 嵌套任务列表 */}
              <div className="flex flex-col gap-1 pl-2">
                {spaceTasks.length === 0 ? (
                  <span className="px-2.5 py-1.5 text-xs text-muted-foreground/65">
                    {t("暂无任务")}
                  </span>
                ) : (
                  spaceTasks.map((task) => (
                    <TaskTreeItem
                      key={task.task_id}
                      task={task}
                      selected={task.task_id === selectedTaskId}
                      busy={busy}
                      onSelect={() => onSelectTask(task.task_id, space.space_id)}
                      onArchive={onArchiveTask}
                    />
                  ))
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* 底部固定「连接 Agent」胶囊按钮 */}
      <div className="p-3 pt-2">
        <ConnectAgentButton onClick={onOpenMcpModal} />
      </div>
    </Card>
  );
}
