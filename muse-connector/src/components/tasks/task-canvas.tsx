import { useEffect, useMemo, useRef, useState, type PointerEvent, type WheelEvent } from "react";
import {
  AlertTriangle,
  FileText,
  GitBranch,
  Inbox,
  LocateFixed,
  Minus,
  Plus,
} from "lucide-react";
import { useLanguage } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { statusMeta } from "@/components/tasks/task-meta";
import type { TaskDetailView } from "@/lib/use-bridge";
import { cn } from "@/lib/utils";

const NODE_W = 248;
const NODE_H = 136;
const COL_GAP = 72;
const ROW_GAP = 32;
const PAD = 32;

interface PositionedNode {
  task: TaskDetailView;
  x: number;
  y: number;
  col: number;
}

interface CanvasEdge {
  fromId: string;
  toId: string;
  kind: "parent" | "depends";
}

function computeDagLayout(tasks: TaskDetailView[]): {
  nodes: PositionedNode[];
  edges: CanvasEdge[];
  width: number;
  height: number;
} {
  if (tasks.length === 0) {
    return { nodes: [], edges: [], width: 640, height: 360 };
  }

  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  const edges: CanvasEdge[] = [];
  const upstreamOf = new Map<string, string[]>();

  for (const task of tasks) {
    const ups: string[] = [];
    if (task.spec.parent_task_id && byId.has(task.spec.parent_task_id) && task.spec.parent_task_id !== task.task_id) {
      ups.push(task.spec.parent_task_id);
      edges.push({ fromId: task.spec.parent_task_id, toId: task.task_id, kind: "parent" });
    }
    for (const dep of task.spec.depends_on ?? []) {
      if (byId.has(dep) && dep !== task.task_id && !ups.includes(dep)) {
        ups.push(dep);
        edges.push({ fromId: dep, toId: task.task_id, kind: "depends" });
      }
    }
    upstreamOf.set(task.task_id, ups);
  }

  // Compute topological column depth with cycle guard.
  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const ups = upstreamOf.get(id) ?? [];
    let d = 0;
    for (const u of ups) {
      d = Math.max(d, depthOf(u) + 1);
    }
    visiting.delete(id);
    depthMemo.set(id, d);
    return d;
  };

  const columns = new Map<number, TaskDetailView[]>();
  const ordered = [...tasks].sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const task of ordered) {
    const col = depthOf(task.task_id);
    const bucket = columns.get(col) ?? [];
    bucket.push(task);
    columns.set(col, bucket);
  }

  const nodes: PositionedNode[] = [];
  let maxX = 0;
  let maxY = 0;
  const sortedCols = [...columns.keys()].sort((a, b) => a - b);
  for (const col of sortedCols) {
    const colTasks = columns.get(col) ?? [];
    colTasks.forEach((task, rowIdx) => {
      const x = PAD + col * (NODE_W + COL_GAP);
      const y = PAD + rowIdx * (NODE_H + ROW_GAP);
      nodes.push({ task, x, y, col });
      maxX = Math.max(maxX, x + NODE_W + PAD);
      maxY = Math.max(maxY, y + NODE_H + PAD);
    });
  }

  return {
    nodes,
    edges,
    width: Math.max(640, maxX),
    height: Math.max(420, maxY),
  };
}

export function TaskCanvas({
  spaceKey,
  tasks,
  selectedTaskId,
  onSelectTask,
  inspector,
}: {
  spaceKey: string;
  tasks: TaskDetailView[];
  selectedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  inspector: React.ReactNode;
}) {
  const { t } = useLanguage();
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [spaceKey]);

  const layout = useMemo(() => computeDagLayout(tasks), [tasks]);
  const nodeMap = useMemo(
    () => new Map(layout.nodes.map((n) => [n.task.task_id, n])),
    [layout.nodes],
  );

  const highlightedIds = useMemo(() => {
    const set = new Set<string>();
    if (!selectedTaskId) return set;
    set.add(selectedTaskId);
    for (const edge of layout.edges) {
      if (edge.fromId === selectedTaskId || edge.toId === selectedTaskId) {
        set.add(edge.fromId);
        set.add(edge.toId);
      }
    }
    return set;
  }, [layout.edges, selectedTaskId]);

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("[data-canvas-node='true']")) return;
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: pan.x,
      origY: pan.y,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
      dragRef.current.moved = true;
    }
    setPan({
      x: dragRef.current.origX + dx,
      y: dragRef.current.origY + dy,
    });
  };

  const handlePointerUp = () => {
    if (dragRef.current && !dragRef.current.moved && selectedTaskId) {
      onSelectTask(null);
    }
    dragRef.current = null;
  };

  const handleWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.1 : -0.1;
    setZoom((z) => Math.max(0.6, Math.min(1.5, Number((z + step).toFixed(2)))));
  };

  const resetView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  return (
    <div
      className={cn(
        "grid items-stretch gap-4",
        selectedTaskId ? "lg:grid-cols-[minmax(0,1fr)_380px]" : "grid-cols-1",
      )}
    >
      <Card className="relative flex min-h-[500px] flex-col gap-0 overflow-hidden py-0">
        {/* 顶部轻量画布工具条 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-card/80 px-3 py-2 text-xs">
          <span className="text-muted-foreground">
            {t("拖拽空白处移动画布 · 点击节点查看详情与交接文件（共 {0} 个节点）", tasks.length)}
          </span>
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              className="size-7 p-0"
              aria-label={t("缩小画布")}
              onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.1).toFixed(2))))}
            >
              <Minus className="size-3.5" />
            </Button>
            <span className="w-11 text-center font-mono text-[11px] tabular-nums text-muted-foreground">
              {Math.round(zoom * 100)}%
            </span>
            <Button
              size="sm"
              variant="ghost"
              className="size-7 p-0"
              aria-label={t("放大画布")}
              onClick={() => setZoom((z) => Math.min(1.5, Number((z + 0.1).toFixed(2))))}
            >
              <Plus className="size-3.5" />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs text-muted-foreground"
              onClick={resetView}
            >
              <LocateFixed data-icon="inline-start" />
              {t("居中")}
            </Button>
          </div>
        </div>

        {/* 交互画布表面 */}
        {tasks.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-caption text-muted-foreground">
            <Inbox className="size-6 opacity-45" />
            <span>{t("当前空间暂无任务节点；Muse 派发任务后将在此按依赖关系自动排布。")}</span>
          </div>
        ) : (
          <div
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onWheel={handleWheel}
            className="relative flex-1 cursor-grab overflow-hidden bg-background/40 active:cursor-grabbing"
            style={{
              backgroundImage:
                "radial-gradient(circle, color-mix(in oklab, var(--border) 75%, transparent) 1px, transparent 1px)",
              backgroundSize: `${Math.round(20 * zoom)}px ${Math.round(20 * zoom)}px`,
              backgroundPosition: `${pan.x}px ${pan.y}px`,
            }}
          >
            <div
              className="relative origin-top-left"
              style={{
                width: layout.width,
                height: layout.height,
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              }}
            >
              {/* 有向连线层 */}
              <svg
                width={layout.width}
                height={layout.height}
                className="pointer-events-none absolute inset-0"
                aria-hidden="true"
              >
                {layout.edges.map((edge) => {
                  const from = nodeMap.get(edge.fromId);
                  const to = nodeMap.get(edge.toId);
                  if (!from || !to) return null;
                  const x1 = from.x + NODE_W;
                  const y1 = from.y + NODE_H / 2;
                  const x2 = to.x;
                  const y2 = to.y + NODE_H / 2;
                  const dx = Math.max(36, Math.abs(x2 - x1) * 0.5);
                  const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                  const active =
                    selectedTaskId !== null &&
                    (edge.fromId === selectedTaskId || edge.toId === selectedTaskId);
                  return (
                    <path
                      key={`${edge.fromId}->${edge.toId}`}
                      d={d}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={active ? 2 : 1.5}
                      strokeDasharray={edge.kind === "depends" ? "5 4" : undefined}
                      className={active ? "text-link-accent" : "text-border"}
                    />
                  );
                })}
              </svg>

              {/* 任务节点层 */}
              {layout.nodes.map(({ task, x, y }) => {
                const meta = statusMeta(t, task.status);
                const selected = task.task_id === selectedTaskId;
                const related = selectedTaskId ? highlightedIds.has(task.task_id) : true;
                const hasDrift = (task.latest_result?.git_evidence.drift_warnings.length ?? 0) > 0;
                return (
                  <button
                    key={task.task_id}
                    type="button"
                    data-canvas-node="true"
                    onClick={() => onSelectTask(task.task_id)}
                    style={{ left: x, top: y, width: NODE_W, minHeight: NODE_H }}
                    className={cn(
                      "absolute flex flex-col justify-between gap-2 rounded-xl border bg-card p-3 text-left shadow-xs transition-all",
                      selected
                        ? "border-link-accent ring-1 ring-link-accent/50"
                        : "border-border hover:border-foreground/35",
                      !related && "opacity-55",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="line-clamp-2 text-xs font-medium text-foreground">
                        {task.spec.title}
                      </span>
                      <Badge variant={meta.variant} className="shrink-0 px-1.5 py-0 text-[10px]">
                        {meta.label}
                      </Badge>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span className="max-w-20 truncate">{task.token_label}</span>
                      <span>→</span>
                      <span className="max-w-20 truncate">
                        {task.worker?.worker_name ?? task.worker?.worker_kind ?? t("等待接取")}
                      </span>
                      <span>·</span>
                      <span className="tabular-nums">
                        R{task.revision}/{task.spec.max_revisions}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      {task.worktree_branch && !task.worktree_cleaned ? (
                        <Badge variant="outline" className="gap-1 px-1.5 py-0 text-[10px]">
                          <GitBranch className="size-2.5" />
                          {t("独立副本")}
                        </Badge>
                      ) : null}
                      {task.handoff_files.length > 0 ? (
                        <Badge variant="secondary" className="gap-1 px-1.5 py-0 text-[10px]">
                          <FileText className="size-2.5" />
                          {t("{0} 个交接件", task.handoff_files.length)}
                        </Badge>
                      ) : null}
                      {hasDrift ? (
                        <Badge variant="danger" className="gap-1 px-1.5 py-0 text-[10px]">
                          <AlertTriangle className="size-2.5" />
                          {t("超出约定范围")}
                        </Badge>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </Card>

      {/* 右侧画布节点检视抽屉（复用 TaskDetail，关闭按钮内置于 TaskDetail 头部不重叠） */}
      {selectedTaskId ? <div className="flex flex-col">{inspector}</div> : null}
    </div>
  );
}
