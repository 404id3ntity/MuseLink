import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type WheelEvent } from "react";
import {
  AlertTriangle,
  ArrowRight,
  FileText,
  GitBranch,
  Inbox,
  LayoutGrid,
  List,
  LocateFixed,
  Minus,
  Plus,
  RefreshCw,
} from "lucide-react";
import { useLanguage } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AgentBrandLogo, MuseLogo } from "@/components/tasks/brand-logos";
import {
  formatEndpointLabel,
  hasPendingWorktreeMerge,
  isReverseHandoff,
  statusMeta,
} from "@/components/tasks/task-meta";
import type { TaskDetailView, TaskSpaceSummary } from "@/lib/use-bridge";
import { cn } from "@/lib/utils";

const NODE_W = 204;
const NODE_H = 116;
const DEFAULT_MEASURED_NODE_H = 84;
const COL_GAP = 44;
const ROW_GAP = 28;
const PAD = 32;
const NODE_POS_STORAGE_PREFIX = "muselink.canvas.nodePositions.v1.";

type NodePoint = { x: number; y: number };

function computeEdgeGeometry(
  fromPos: NodePoint,
  fromHeight: number,
  toPos: NodePoint,
  toHeight: number,
) {
  const reverseHorizontal = toPos.x + NODE_W < fromPos.x - 16;
  const x1 = reverseHorizontal ? fromPos.x : fromPos.x + NODE_W;
  const y1 = fromPos.y + fromHeight / 2;
  const x2 = reverseHorizontal ? toPos.x + NODE_W : toPos.x;
  const y2 = toPos.y + toHeight / 2;
  const dx = Math.max(48, Math.abs(x2 - x1) * 0.48);
  const c1x = reverseHorizontal ? x1 - dx : x1 + dx;
  const c2x = reverseHorizontal ? x2 + dx : x2 - dx;
  const d = `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`;
  return { x1, y1, x2, y2, d };
}

function loadManualPositions(spaceId: string): Record<string, NodePoint> {
  try {
    const raw = localStorage.getItem(`${NODE_POS_STORAGE_PREFIX}${spaceId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, NodePoint> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        v &&
        typeof v === "object" &&
        typeof (v as NodePoint).x === "number" &&
        typeof (v as NodePoint).y === "number" &&
        Number.isFinite((v as NodePoint).x) &&
        Number.isFinite((v as NodePoint).y)
      ) {
        out[k] = { x: (v as NodePoint).x, y: (v as NodePoint).y };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveManualPositions(spaceId: string, positions: Record<string, NodePoint>) {
  try {
    const key = `${NODE_POS_STORAGE_PREFIX}${spaceId}`;
    if (Object.keys(positions).length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(positions));
    }
  } catch {
    // 忽略本地存储异常
  }
}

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
    if (
      task.spec.parent_task_id &&
      byId.has(task.spec.parent_task_id) &&
      task.spec.parent_task_id !== task.task_id
    ) {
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
    height: Math.max(440, maxY),
  };
}

export function TaskCanvas({
  spaces,
  selectedSpaceId,
  onSelectSpace,
  onCreateSpace,
  tasks,
  selectedTaskId,
  onSelectTask,
  onSwitchToList,
  onRefresh,
  refreshing = false,
  inspector,
}: {
  spaces: TaskSpaceSummary[];
  selectedSpaceId: string;
  onSelectSpace: (spaceId: string) => void;
  onCreateSpace: () => void;
  tasks: TaskDetailView[];
  selectedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  onSwitchToList: () => void;
  onRefresh: () => void;
  refreshing?: boolean;
  inspector: React.ReactNode;
}) {
  const { t } = useLanguage();
  const svgScopeId = useId().replace(/:/g, "");
  const [reducedMotion, setReducedMotion] = useState(() =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReducedMotion(mq.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [manualPositions, setManualPositions] = useState<Record<string, NodePoint>>(() =>
    loadManualPositions(selectedSpaceId),
  );
  const [nodeHeights, setNodeHeights] = useState<Record<string, number>>({});
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const canvasViewportRef = useRef<HTMLDivElement | null>(null);
  const nodeElMapRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const edgePathMapRef = useRef<Map<number, SVGPathElement>>(new Map());
  const edgeDotMapRef = useRef<Map<number, SVGCircleElement>>(new Map());
  const panRafRef = useRef<number | null>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
    pendingX: number;
    pendingY: number;
  } | null>(null);
  const nodeDragRef = useRef<{
    taskId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    moved: boolean;
    latestX: number;
    latestY: number;
    rafId: number | null;
    connectedEdgeIndices: number[];
  } | null>(null);
  const suppressClickTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setManualPositions(loadManualPositions(selectedSpaceId));
    setDraggingTaskId(null);
    if (nodeDragRef.current?.rafId != null) {
      cancelAnimationFrame(nodeDragRef.current.rafId);
    }
    nodeDragRef.current = null;
  }, [selectedSpaceId]);

  useEffect(() => {
    return () => {
      if (panRafRef.current != null) cancelAnimationFrame(panRafRef.current);
      if (nodeDragRef.current?.rafId != null) cancelAnimationFrame(nodeDragRef.current.rafId);
    };
  }, []);

  const layout = useMemo(() => computeDagLayout(tasks), [tasks]);
  const positionedNodes = useMemo(
    () =>
      layout.nodes.map((node) => {
        const custom = manualPositions[node.task.task_id];
        return custom ? { ...node, x: custom.x, y: custom.y } : node;
      }),
    [layout.nodes, manualPositions],
  );
  const nodeMap = useMemo(
    () => new Map(positionedNodes.map((n) => [n.task.task_id, n])),
    [positionedNodes],
  );
  const hasManualPositions = useMemo(
    () => layout.nodes.some((n) => Boolean(manualPositions[n.task.task_id])),
    [layout.nodes, manualPositions],
  );

  useLayoutEffect(() => {
    const measured: Record<string, number> = {};
    let changed = false;
    for (const { task } of layout.nodes) {
      const el = nodeElMapRef.current.get(task.task_id);
      if (!el) continue;
      const h = Math.round(el.offsetHeight);
      if (h > 0) {
        measured[task.task_id] = h;
      }
    }
    setNodeHeights((prev) => {
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(measured);
      if (prevKeys.length !== nextKeys.length) {
        changed = true;
      } else {
        for (const k of nextKeys) {
          if (prev[k] !== measured[k]) {
            changed = true;
            break;
          }
        }
      }
      return changed ? measured : prev;
    });
  }, [layout.nodes]);

  const getNodeHeight = (taskId: string) => {
    const liveH = nodeElMapRef.current.get(taskId)?.offsetHeight;
    if (liveH && liveH > 0) return liveH;
    return nodeHeights[taskId] ?? DEFAULT_MEASURED_NODE_H;
  };

  const applyDraggedNodeDom = (
    taskId: string,
    nextX: number,
    nextY: number,
    connectedEdgeIndices: number[],
  ) => {
    const nodeEl = nodeElMapRef.current.get(taskId);
    if (nodeEl) {
      nodeEl.style.transform = `translate3d(${nextX}px, ${nextY}px, 0)`;
    }
    for (const idx of connectedEdgeIndices) {
      const edge = layout.edges[idx];
      if (!edge) continue;
      const fromNode = nodeMap.get(edge.fromId);
      const toNode = nodeMap.get(edge.toId);
      if (!fromNode || !toNode) continue;
      const fromPos = edge.fromId === taskId ? { x: nextX, y: nextY } : fromNode;
      const toPos = edge.toId === taskId ? { x: nextX, y: nextY } : toNode;
      const geom = computeEdgeGeometry(
        fromPos,
        getNodeHeight(edge.fromId),
        toPos,
        getNodeHeight(edge.toId),
      );
      const pathEl = edgePathMapRef.current.get(idx);
      if (pathEl) pathEl.setAttribute("d", geom.d);
      const dotEl = edgeDotMapRef.current.get(idx);
      if (dotEl) {
        dotEl.setAttribute("cx", String(geom.x2));
        dotEl.setAttribute("cy", String(geom.y2));
      }
    }
  };

  const handleNodePointerDown = (
    e: PointerEvent<HTMLButtonElement>,
    taskId: string,
    x: number,
    y: number,
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const connectedEdgeIndices: number[] = [];
    layout.edges.forEach((edge, idx) => {
      if (edge.fromId === taskId || edge.toId === taskId) {
        connectedEdgeIndices.push(idx);
      }
    });
    nodeDragRef.current = {
      taskId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: x,
      origY: y,
      moved: false,
      latestX: x,
      latestY: y,
      rafId: null,
      connectedEdgeIndices,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleNodePointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const drag = nodeDragRef.current;
    if (!drag) return;
    const rawDx = e.clientX - drag.startClientX;
    const rawDy = e.clientY - drag.startClientY;
    if (!drag.moved && Math.hypot(rawDx, rawDy) > 4) {
      drag.moved = true;
      setDraggingTaskId(drag.taskId);
    }
    if (!drag.moved) return;
    drag.latestX = Math.round(drag.origX + rawDx / zoom);
    drag.latestY = Math.round(drag.origY + rawDy / zoom);
    if (drag.rafId == null) {
      drag.rafId = requestAnimationFrame(() => {
        const active = nodeDragRef.current;
        if (!active) return;
        active.rafId = null;
        applyDraggedNodeDom(
          active.taskId,
          active.latestX,
          active.latestY,
          active.connectedEdgeIndices,
        );
      });
    }
  };

  const handleNodePointerUp = (e: PointerEvent<HTMLButtonElement>) => {
    const drag = nodeDragRef.current;
    if (!drag) return;
    if (drag.rafId != null) {
      cancelAnimationFrame(drag.rafId);
      drag.rafId = null;
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    nodeDragRef.current = null;
    if (drag.moved) {
      applyDraggedNodeDom(
        drag.taskId,
        drag.latestX,
        drag.latestY,
        drag.connectedEdgeIndices,
      );
      suppressClickTaskIdRef.current = drag.taskId;
      setDraggingTaskId(null);
      setManualPositions((prev) => {
        const next = {
          ...prev,
          [drag.taskId]: { x: drag.latestX, y: drag.latestY },
        };
        saveManualPositions(selectedSpaceId, next);
        return next;
      });
    }
  };

  const fitNodesInView = (
    nodesToFit: PositionedNode[],
    forcedZoom?: number,
  ) => {
    const viewport = canvasViewportRef.current;
    if (!viewport || nodesToFit.length === 0) {
      setZoom(forcedZoom ?? 1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    if (vw <= 0 || vh <= 0) {
      setZoom(forcedZoom ?? 1);
      setPan({ x: 0, y: 0 });
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of nodesToFit) {
      const h = getNodeHeight(n.task.task_id);
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + NODE_W);
      maxY = Math.max(maxY, n.y + h);
    }
    const contentW = Math.max(1, maxX - minX);
    const contentH = Math.max(1, maxY - minY);
    const nextZoom =
      forcedZoom ??
      Math.max(
        0.6,
        Math.min(
          1,
          Math.floor(
            Math.min(
              Math.max(160, vw - 96) / contentW,
              Math.max(140, vh - 96) / contentH,
            ) * 20,
          ) / 20,
        ),
      );
    const bboxCx = (minX + maxX) / 2;
    const bboxCy = (minY + maxY) / 2;
    setZoom(nextZoom);
    setPan({
      x: Math.round(vw / 2 - bboxCx * nextZoom),
      y: Math.round(vh / 2 - bboxCy * nextZoom),
    });
  };

  const centerView = (forcedZoom?: number) => {
    const selectedNode = selectedTaskId ? nodeMap.get(selectedTaskId) : undefined;
    if (selectedNode) {
      const viewport = canvasViewportRef.current;
      const targetZoom = forcedZoom ?? zoom;
      if (forcedZoom !== undefined) setZoom(targetZoom);
      if (viewport && viewport.clientWidth > 0 && viewport.clientHeight > 0) {
        const cx = selectedNode.x + NODE_W / 2;
        const cy = selectedNode.y + getNodeHeight(selectedNode.task.task_id) / 2;
        setPan({
          x: Math.round(viewport.clientWidth / 2 - cx * targetZoom),
          y: Math.round(viewport.clientHeight / 2 - cy * targetZoom),
        });
        return;
      }
    }
    fitNodesInView(positionedNodes, forcedZoom);
  };

  const resetManualLayout = () => {
    setManualPositions({});
    saveManualPositions(selectedSpaceId, {});
    fitNodesInView(layout.nodes);
  };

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
    if (
      (e.target as HTMLElement).closest("[data-canvas-node='true']") ||
      (e.target as HTMLElement).closest("[data-canvas-toolbar='true']")
    ) {
      return;
    }
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: pan.x,
      origY: pan.y,
      moved: false,
      pendingX: pan.x,
      pendingY: pan.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
      drag.moved = true;
    }
    drag.pendingX = drag.origX + dx;
    drag.pendingY = drag.origY + dy;
    if (panRafRef.current == null) {
      panRafRef.current = requestAnimationFrame(() => {
        panRafRef.current = null;
        if (!dragRef.current) return;
        setPan({ x: dragRef.current.pendingX, y: dragRef.current.pendingY });
      });
    }
  };

  const handlePointerUp = () => {
    if (panRafRef.current != null) {
      cancelAnimationFrame(panRafRef.current);
      panRafRef.current = null;
      if (dragRef.current?.moved) {
        setPan({ x: dragRef.current.pendingX, y: dragRef.current.pendingY });
      }
    }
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

  const adjustZoom = (delta: number) => {
    setZoom((z) => Math.max(0.6, Math.min(1.5, Number((z + delta).toFixed(2)))));
  };

  const resetView = () => {
    centerView(1);
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* 边到边超纤薄顶栏：空间切换 + 新建空间 + 列表视图 + 刷新 */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface-rail/45 px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <Select value={selectedSpaceId} onValueChange={onSelectSpace}>
            <SelectTrigger className="h-7 w-auto gap-1.5 border-0 bg-transparent px-2 text-xs font-medium text-foreground shadow-none hover:bg-muted/60 focus:ring-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {spaces.map((space) => (
                <SelectItem key={space.space_id} value={space.space_id}>
                  {space.space_id === "default" ? t("默认空间") : space.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t("新建任务空间")}
                className="size-7 rounded-md p-0 text-muted-foreground hover:text-foreground"
                onClick={onCreateSpace}
              >
                <Plus className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("新建任务空间")}</TooltipContent>
          </Tooltip>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 rounded-md px-2 text-xs font-normal text-foreground hover:bg-muted/60"
            onClick={onSwitchToList}
          >
            <List className="size-3.5 shrink-0" />
            {t("列表视图")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 rounded-md px-2 text-xs font-normal text-foreground hover:bg-muted/60"
            disabled={refreshing}
            onClick={onRefresh}
          >
            <RefreshCw className={cn("size-3.5 shrink-0", refreshing && "animate-spin")} />
            {t("刷新")}
          </Button>
        </div>
      </div>

      {/* 主体：全幅 DAG 画布 + 宽屏右侧常驻/窄屏覆盖抽屉检视栏 */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={canvasViewportRef}
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-surface-rail"
          style={
            tasks.length === 0
              ? {
                  backgroundImage:
                    "radial-gradient(circle, rgba(255, 255, 255, 0.11) 1.25px, transparent 1.25px)",
                  backgroundSize: "22px 22px",
                }
              : undefined
          }
        >
          {tasks.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-caption text-muted-foreground">
              <Inbox className="size-5 opacity-45" />
              <span>
                {t("当前空间暂无任务节点；Muse 派发任务后将在此按依赖关系自动排布。")}
              </span>
            </div>
          ) : (
            <div
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              onWheel={handleWheel}
              className="relative flex-1 cursor-grab overflow-hidden active:cursor-grabbing"
              style={{
                backgroundImage:
                  "radial-gradient(circle, rgba(255, 255, 255, 0.11) 1.25px, transparent 1.25px)",
                backgroundSize: `${Math.round(22 * zoom)}px ${Math.round(22 * zoom)}px`,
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
                {(() => {
                  const animateEdgeFlow = !reducedMotion && draggingTaskId === null;
                  const renderedEdges = layout.edges
                    .map((edge, idx) => {
                      const from = nodeMap.get(edge.fromId);
                      const to = nodeMap.get(edge.toId);
                      if (!from || !to) return null;
                      const { x1, y1, x2, y2, d } = computeEdgeGeometry(
                        from,
                        getNodeHeight(edge.fromId),
                        to,
                        getNodeHeight(edge.toId),
                      );
                      const emphasized = Boolean(
                        selectedTaskId &&
                          (edge.fromId === selectedTaskId || edge.toId === selectedTaskId),
                      );
                      const blockedEdge = to.task.status === "blocked_by_dependency";
                      const strokeColor = blockedEdge
                        ? "var(--status-warning)"
                        : emphasized
                          ? "var(--link-accent)"
                          : "var(--border)";
                      const baseHex = blockedEdge ? "#facc15" : "#22bee9";
                      const peakHex = blockedEdge ? "#fef9c3" : "#d8f6ff";
                      const vx = x2 - x1;
                      const vy = y2 - y1;
                      const dist = Math.max(1, Math.hypot(vx, vy));
                      const ux = vx / dist;
                      const uy = vy / dist;
                      const band = Math.max(110, dist * 0.68);
                      const sx0 = x1 - ux * band;
                      const sy0 = y1 - uy * band;
                      const ex0 = x1;
                      const ey0 = y1;
                      const sx1 = x2;
                      const sy1 = y2;
                      const ex1 = x2 + ux * band;
                      const ey1 = y2 + uy * band;
                      const gradId = `edge-flow-grad-${svgScopeId}-${idx}`;
                      return {
                        idx,
                        edge,
                        d,
                        x1,
                        y1,
                        x2,
                        y2,
                        emphasized,
                        strokeColor,
                        baseHex,
                        peakHex,
                        sx0,
                        sy0,
                        ex0,
                        ey0,
                        sx1,
                        sy1,
                        ex1,
                        ey1,
                        gradId,
                      };
                    })
                    .filter((item): item is NonNullable<typeof item> => item !== null);

                  return (
                    <svg
                      className="pointer-events-none absolute inset-0 overflow-visible"
                      width={layout.width}
                      height={layout.height}
                    >
                      {animateEdgeFlow ? (
                        <defs>
                          {renderedEdges
                            .filter((item) => item.emphasized)
                            .map((item) => (
                              <linearGradient
                                key={item.gradId}
                                id={item.gradId}
                                gradientUnits="userSpaceOnUse"
                                spreadMethod="pad"
                                x1={item.sx0}
                                y1={item.sy0}
                                x2={item.ex0}
                                y2={item.ey0}
                              >
                                <stop offset="0%" stopColor={item.baseHex} stopOpacity="0.42" />
                                <stop offset="32%" stopColor={item.baseHex} stopOpacity="0.8" />
                                <stop offset="50%" stopColor={item.peakHex} stopOpacity="1" />
                                <stop offset="68%" stopColor={item.baseHex} stopOpacity="0.8" />
                                <stop offset="100%" stopColor={item.baseHex} stopOpacity="0.42" />
                                <animate
                                  attributeName="x1"
                                  from={item.sx0}
                                  to={item.sx1}
                                  dur="2.2s"
                                  repeatCount="indefinite"
                                />
                                <animate
                                  attributeName="y1"
                                  from={item.sy0}
                                  to={item.sy1}
                                  dur="2.2s"
                                  repeatCount="indefinite"
                                />
                                <animate
                                  attributeName="x2"
                                  from={item.ex0}
                                  to={item.ex1}
                                  dur="2.2s"
                                  repeatCount="indefinite"
                                />
                                <animate
                                  attributeName="y2"
                                  from={item.ey0}
                                  to={item.ey1}
                                  dur="2.2s"
                                  repeatCount="indefinite"
                                />
                              </linearGradient>
                            ))}
                        </defs>
                      ) : null}

                      {renderedEdges.map((item) => {
                        const useFlowGrad = item.emphasized && animateEdgeFlow;
                        return (
                          <g key={item.idx}>
                            <path
                              ref={(el) => {
                                if (el) edgePathMapRef.current.set(item.idx, el);
                                else edgePathMapRef.current.delete(item.idx);
                              }}
                              d={item.d}
                              fill="none"
                              stroke={useFlowGrad ? `url(#${item.gradId})` : item.strokeColor}
                              strokeWidth={item.emphasized ? 1.8 : 1.5}
                              strokeDasharray={item.edge.kind === "depends" ? "5 4" : undefined}
                              opacity={
                                item.emphasized
                                  ? 1
                                  : selectedTaskId
                                    ? 0.24
                                    : 0.85
                              }
                            />
                            <circle
                              ref={(el) => {
                                if (el) edgeDotMapRef.current.set(item.idx, el);
                                else edgeDotMapRef.current.delete(item.idx);
                              }}
                              cx={item.x2}
                              cy={item.y2}
                              r={item.emphasized ? 3.2 : 3}
                              fill={item.strokeColor}
                              opacity={selectedTaskId && !item.emphasized ? 0.3 : 0.95}
                            />
                          </g>
                        );
                      })}
                    </svg>
                  );
                })()}

                {positionedNodes.map(({ task, x, y }) => {
                  const meta = statusMeta(t, task.status);
                  const reverse = isReverseHandoff(task);
                  const museLabel = formatEndpointLabel(
                    t,
                    reverse ? task.to : task.from,
                    task.token_label,
                  );
                  const workerLabel =
                    task.worker?.worker_name ??
                    task.worker?.worker_kind ??
                    (reverse ? t("本机 Agent") : t("等待接取"));
                  const routeTooltip = reverse
                    ? `${workerLabel} → ${museLabel}`
                    : `${museLabel} → ${workerLabel}`;
                  const selected = task.task_id === selectedTaskId;
                  const dragging = task.task_id === draggingTaskId;
                  const dimmed = Boolean(selectedTaskId && !highlightedIds.has(task.task_id));
                  const hasDrift = Boolean(task.latest_result?.git_evidence.drift_warnings.length);
                  const pendingMerge = task.status === "completed" && hasPendingWorktreeMerge(task);
                  const warningRing =
                    !selected &&
                    (task.status === "blocked_by_dependency" || Boolean(task.host_restarted_stale));

                  const hasTags =
                    Boolean(task.worktree_branch && !task.worktree_cleaned) ||
                    task.handoff_files.length > 0 ||
                    Boolean(task.host_restarted_stale) ||
                    Boolean(task.previous_attempt && task.status === "queued") ||
                    pendingMerge ||
                    hasDrift;

                  return (
                    <button
                      key={task.task_id}
                      ref={(el) => {
                        if (el) nodeElMapRef.current.set(task.task_id, el);
                        else nodeElMapRef.current.delete(task.task_id);
                      }}
                      type="button"
                      data-canvas-node="true"
                      onPointerDown={(e) => handleNodePointerDown(e, task.task_id, x, y)}
                      onPointerMove={handleNodePointerMove}
                      onPointerUp={handleNodePointerUp}
                      onPointerCancel={handleNodePointerUp}
                      onClick={() => {
                        if (suppressClickTaskIdRef.current === task.task_id) {
                          suppressClickTaskIdRef.current = null;
                          return;
                        }
                        onSelectTask(selected ? null : task.task_id);
                      }}
                      style={{
                        width: NODE_W,
                        transform: `translate3d(${x}px, ${y}px, 0)`,
                        willChange: dragging ? "transform" : undefined,
                      }}
                      className={cn(
                        "absolute top-0 left-0 flex select-none flex-col gap-2 rounded-xl border bg-card p-3 text-left transition-[border-color,opacity,box-shadow]",
                        dragging ? "z-20 cursor-grabbing shadow-xl ring-1 ring-foreground/25" : "cursor-grab",
                        selected
                          ? "border-link-accent ring-1 ring-link-accent/35"
                          : warningRing
                            ? "border-status-warning/65 hover:border-status-warning"
                            : "border-border hover:border-foreground/35",
                        dimmed && !dragging && "opacity-45",
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="line-clamp-2 min-w-0 flex-1 text-xs leading-[17px] font-medium text-foreground">
                          {task.spec.title}
                        </span>
                        <Badge variant={meta.variant} className="shrink-0 px-[7px] py-[2px] text-[10px] leading-none">
                          {meta.label}
                        </Badge>
                      </div>

                      <div
                        className="flex items-center gap-1.5 text-[11px] leading-none text-muted-foreground"
                        title={routeTooltip}
                      >
                        <span className="inline-flex min-w-0 items-center gap-1">
                          {reverse ? (
                            <>
                              <AgentBrandLogo
                                workerKind={task.worker?.worker_kind}
                                workerName={task.worker?.worker_name}
                                className="size-3.5 text-foreground/90"
                              />
                              <ArrowRight className="size-3 shrink-0 opacity-60" />
                              <MuseLogo className="size-3.5" />
                            </>
                          ) : (
                            <>
                              <MuseLogo className="size-3.5" />
                              <ArrowRight className="size-3 shrink-0 opacity-60" />
                              {task.worker ? (
                                <AgentBrandLogo
                                  workerKind={task.worker.worker_kind}
                                  workerName={task.worker.worker_name}
                                  className="size-3.5 text-foreground/90"
                                />
                              ) : (
                                <span className="truncate text-[10px] text-muted-foreground/85">
                                  {t("等待接取")}
                                </span>
                              )}
                            </>
                          )}
                        </span>
                        <span className="opacity-55">·</span>
                        <span className="shrink-0 tabular-nums">
                          R{task.revision}/{task.spec.max_revisions}
                        </span>
                      </div>

                      {hasTags ? (
                        <div className="flex flex-wrap items-center gap-1">
                          {pendingMerge ? (
                            <Badge variant="outline" className="gap-1 border-link-accent/60 px-[7px] py-[2px] text-[10px] leading-none text-link-accent">
                              <GitBranch className="size-[11px]" />
                              {t("待合并")}
                            </Badge>
                          ) : task.worktree_branch && !task.worktree_cleaned ? (
                            <Badge variant="outline" className="gap-1 px-[7px] py-[2px] text-[10px] leading-none">
                              <GitBranch className="size-[11px]" />
                              {t("独立副本")}
                            </Badge>
                          ) : null}
                          {task.handoff_files.length > 0 ? (
                            <Badge variant="secondary" className="gap-1 px-[7px] py-[2px] text-[10px] leading-none">
                              <FileText className="size-[11px]" />
                              {t("{0} 个交接件", task.handoff_files.length)}
                            </Badge>
                          ) : null}
                          {task.host_restarted_stale ? (
                            <Badge variant="warning" className="gap-1 px-[7px] py-[2px] text-[10px] leading-none">
                              <AlertTriangle className="size-[11px]" />
                              {t("会话可能已断开")}
                            </Badge>
                          ) : task.previous_attempt && task.status === "queued" ? (
                            <Badge variant="warning" className="px-[7px] py-[2px] text-[10px] leading-none">
                              {t("待接手")}
                            </Badge>
                          ) : null}
                          {hasDrift ? (
                            <Badge variant="danger" className="gap-1 px-[7px] py-[2px] text-[10px] leading-none">
                              <AlertTriangle className="size-[11px]" />
                              {t("超出约定范围")}
                            </Badge>
                          ) : null}
                        </div>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* 左下角极简真实控制条（仅保留真实可用控制：缩小 / 100% / 放大 / 居中，去除无效占位按钮） */}
          <div
            data-canvas-toolbar="true"
            className="absolute bottom-3 left-3 z-10 flex items-center gap-1 rounded-lg border border-border bg-card/90 p-1 backdrop-blur-sm"
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t("缩小画布")}
                  onClick={() => adjustZoom(-0.1)}
                  className="size-7 rounded-md p-0 text-muted-foreground hover:text-foreground"
                >
                  <Minus className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{t("缩小画布")}</TooltipContent>
            </Tooltip>

            <button
              type="button"
              onClick={resetView}
              title={t("按住 Ctrl + 滚轮缩放，点击恢复 100%")}
              className="inline-flex h-7 min-w-11 cursor-pointer items-center justify-center rounded-md px-1.5 font-mono text-[11px] font-medium tabular-nums text-foreground transition-colors hover:bg-muted/70"
            >
              {Math.round(zoom * 100)}%
            </button>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t("放大画布")}
                  onClick={() => adjustZoom(0.1)}
                  className="size-7 rounded-md p-0 text-muted-foreground hover:text-foreground"
                >
                  <Plus className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{t("放大画布")}</TooltipContent>
            </Tooltip>

            <span className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={selectedTaskId ? t("定位到选中节点") : t("居中显示全部节点")}
                  onClick={() => centerView()}
                  className="size-7 rounded-md p-0 text-muted-foreground hover:text-foreground"
                >
                  <LocateFixed className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                {selectedTaskId ? t("定位到选中节点") : t("居中显示全部节点")}
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t("整理布局")}
                  disabled={!hasManualPositions}
                  onClick={resetManualLayout}
                  className="size-7 rounded-md p-0 text-muted-foreground hover:text-foreground disabled:opacity-35"
                >
                  <LayoutGrid className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{t("恢复自动依赖排布")}</TooltipContent>
            </Tooltip>
          </div>
        </div>

        {/* 响应式检视栏：宽屏 (>= 1024px) 并排固定 336px；中窄屏覆盖抽屉避免压垮画布 */}
        {selectedTaskId ? (
          <>
            <button
              type="button"
              aria-label={t("关闭详情")}
              onClick={() => onSelectTask(null)}
              className="absolute inset-0 z-10 bg-black/45 lg:hidden"
            />
            <aside className="absolute inset-y-0 right-0 z-20 flex h-full min-h-0 w-[min(360px,92%)] shrink-0 flex-col overflow-hidden border-l border-border bg-card shadow-2xl lg:static lg:z-auto lg:w-[336px] lg:shadow-none xl:w-[368px]">
              {inspector}
            </aside>
          </>
        ) : null}
      </div>
    </div>
  );
}
