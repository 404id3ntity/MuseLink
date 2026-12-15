import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ArrowRight, Info, KeyRound, Settings2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useLanguage } from "@/lib/i18n";
import { isCollabBriefSynced, markCollabBriefSynced } from "@/lib/agent-setup";
import type { Confirmation } from "@/components/feedback";
import { LocalMcpDialog } from "@/components/local-mcp-card";
import { TaskCanvas } from "@/components/tasks/task-canvas";
import { TaskDetail } from "@/components/tasks/task-detail";
import { isReverseHandoff, trashCopy } from "@/components/tasks/task-meta";
import { TaskSidebar } from "@/components/tasks/task-sidebar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  formatBytes,
  type BridgeModel,
  type TaskDeleteOutcome,
  type TaskDetailView,
  type TaskSpaceSummary,
} from "@/lib/use-bridge";

export default function TasksPage({
  bridge,
  confirm,
  onManageTokens,
}: {
  bridge: BridgeModel;
  confirm: (value: Confirmation) => void;
  onManageTokens?: () => void;
}) {
  const { t, diagnostic } = useLanguage();
  const snap = bridge.snapshot;
  const tasksSnap = snap?.agent_tasks;
  const enabled = Boolean(tasksSnap?.enabled);
  const spaces = tasksSnap?.spaces ?? [];
  const trash = trashCopy(t, snap?.platform);
  const eligibleMuseCount = (snap?.agent_tokens ?? []).filter(
    (tok) => tok.enabled && tok.effective_agent_tasks,
  ).length;
  const hasPreviouslyConnectedMuse = (snap?.agent_tokens ?? []).some(
    (tok) => tok.enabled && tok.effective_agent_tasks && Boolean(tok.last_used_at),
  );
  const profileKey = snap?.profile ?? "production";

  const [selectedSpaceId, setSelectedSpaceId] = useState<string>("default");
  const [viewMode, setViewMode] = useState<"list" | "canvas">("list");
  const [allTasks, setAllTasks] = useState<TaskDetailView[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [briefNoticeDismissed, setBriefNoticeDismissed] = useState(() =>
    isCollabBriefSynced(profileKey),
  );

  // 新建空间 / 编辑空间上下文弹窗状态
  const [spaceDialog, setSpaceDialog] = useState<{
    mode: "create" | "edit";
    spaceId: string | null;
    isDefault: boolean;
    name: string;
    description: string;
  } | null>(null);

  const [replyText, setReplyText] = useState("");
  const [messageText, setMessageText] = useState("");
  const [trashTarget, setTrashTarget] = useState<TaskDetailView | null>(null);
  const [trashIncludeWorktree, setTrashIncludeWorktree] = useState(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    setReplyText("");
    setMessageText("");
  }, [selectedTaskId]);

  useEffect(() => {
    setBriefNoticeDismissed(isCollabBriefSynced(profileKey));
  }, [profileKey, snap?.revision]);

  const visibleSpaces = useMemo(() => spaces.filter((s) => !s.archived), [spaces]);
  const visibleSpaceIdSet = useMemo(
    () => new Set(visibleSpaces.map((s) => s.space_id)),
    [visibleSpaces],
  );

  useEffect(() => {
    if (visibleSpaces.length > 0 && !visibleSpaces.some((s) => s.space_id === selectedSpaceId)) {
      setSelectedSpaceId(visibleSpaces[0].space_id);
    }
  }, [visibleSpaces, selectedSpaceId]);

  const loadTasks = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (!isTauri()) {
      setAllTasks([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const list = await invoke<TaskDetailView[]>("list_agent_tasks", {
        spaceId: null,
      });
      if (seq !== loadSeqRef.current) return;
      setAllTasks(list);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      toast.error(diagnostic(err instanceof Error ? err.message : String(err)));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [diagnostic]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks, snap?.revision]);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const unlistenPromise = listen("agent-tasks-changed", () => {
      if (active) void loadTasks();
    });
    return () => {
      active = false;
      void unlistenPromise.then((fn) => fn());
    };
  }, [loadTasks]);

  const visibleActiveTasks = useMemo(
    () =>
      allTasks.filter(
        (item) => !item.archived && visibleSpaceIdSet.has(item.space_id),
      ),
    [allTasks, visibleSpaceIdSet],
  );

  const canvasTasks = useMemo(
    () => visibleActiveTasks.filter((item) => item.space_id === selectedSpaceId),
    [visibleActiveTasks, selectedSpaceId],
  );

  useEffect(() => {
    if (viewMode === "canvas") {
      if (selectedTaskId && !canvasTasks.some((item) => item.task_id === selectedTaskId)) {
        setSelectedTaskId(null);
      }
      return;
    }
    if (visibleActiveTasks.length === 0) {
      setSelectedTaskId(null);
      return;
    }
    if (!selectedTaskId || !visibleActiveTasks.some((item) => item.task_id === selectedTaskId)) {
      const inCurrentSpace = visibleActiveTasks.find((item) => item.space_id === selectedSpaceId);
      setSelectedTaskId((inCurrentSpace ?? visibleActiveTasks[0]).task_id);
    }
  }, [visibleActiveTasks, canvasTasks, selectedTaskId, selectedSpaceId, viewMode]);

  const selectedTask = useMemo(() => {
    const pool = viewMode === "canvas" ? canvasTasks : visibleActiveTasks;
    return pool.find((item) => item.task_id === selectedTaskId) ?? null;
  }, [viewMode, canvasTasks, visibleActiveTasks, selectedTaskId]);

  if (!snap) return null;

  const currentSpace =
    visibleSpaces.find((s) => s.space_id === (selectedTask?.space_id ?? selectedSpaceId)) ??
    visibleSpaces[0] ??
    null;
  const currentSpaceLabel = currentSpace
    ? currentSpace.space_id === "default"
      ? t("默认空间")
      : currentSpace.name
    : t("默认空间");

  const handleSelectSpace = (spaceId: string) => {
    setSelectedSpaceId(spaceId);
    if (viewMode === "list") {
      const firstInSpace = visibleActiveTasks.find((item) => item.space_id === spaceId);
      if (firstInSpace) setSelectedTaskId(firstInSpace.task_id);
    } else {
      setSelectedTaskId(null);
    }
  };

  const handleSelectTaskFromTree = (taskId: string, spaceId: string) => {
    setSelectedSpaceId(spaceId);
    setSelectedTaskId(taskId);
  };

  const openCreateSpace = () => {
    setSpaceDialog({
      mode: "create",
      spaceId: null,
      isDefault: false,
      name: "",
      description: "",
    });
  };

  const openEditSpaceContext = (space: TaskSpaceSummary) => {
    setSpaceDialog({
      mode: "edit",
      spaceId: space.space_id,
      isDefault: space.space_id === "default",
      name: space.space_id === "default" ? t("默认空间") : space.name,
      description: space.description ?? "",
    });
  };

  const handleSaveSpaceDialog = async () => {
    if (!spaceDialog) return;
    const trimmedName = spaceDialog.name.trim();
    const trimmedDesc = spaceDialog.description.trim();
    if (spaceDialog.mode === "create") {
      if (!trimmedName) return;
      const res = await bridge.run(
        t("正在新建任务空间"),
        "create_task_space",
        { name: trimmedName, description: trimmedDesc || null },
        t("任务空间已创建"),
      );
      if (res.ok) {
        setSpaceDialog(null);
        const created = res.data as { space_id?: string };
        if (created?.space_id) setSelectedSpaceId(created.space_id);
      }
      return;
    }
    if (!spaceDialog.spaceId) return;
    if (!spaceDialog.isDefault && !trimmedName) return;
    const res = await bridge.run(
      t("正在保存空间设置"),
      "update_task_space",
      {
        spaceId: spaceDialog.spaceId,
        name: spaceDialog.isDefault ? null : trimmedName,
        description: trimmedDesc,
      },
      t("空间设置已保存"),
    );
    if (res.ok) setSpaceDialog(null);
  };

  const handleArchiveSpace = (space: TaskSpaceSummary, spaceName: string) => {
    void bridge
      .run(
        t("正在归档空间"),
        "set_task_space_archived",
        { spaceId: space.space_id, archived: true },
        undefined,
      )
      .then((res) => {
        if (!res.ok) return;
        if (selectedSpaceId === space.space_id) {
          setSelectedSpaceId("default");
        }
        toast(t("已归档空间「{0}」", spaceName), {
          description: t("可随时在「设置 → 已归档的协作」中恢复。"),
          action: {
            label: t("撤销"),
            onClick: () => {
              void bridge
                .run(
                  t("正在恢复空间"),
                  "set_task_space_archived",
                  { spaceId: space.space_id, archived: false },
                  t("已恢复空间「{0}」", spaceName),
                )
                .then(() => void loadTasks());
            },
          },
        });
        void loadTasks();
      });
  };

  const handleDeleteSpace = (spaceId: string, spaceName: string) => {
    confirm({
      title: t("删除空间「{0}」？", spaceName),
      description: t("空间内已结束的历史任务会保留并移回「默认空间」，不会丢失文件。"),
      action: t("删除空间"),
      execute: async () => {
        const res = await bridge.run(
          t("正在删除任务空间"),
          "delete_task_space",
          { spaceId },
          t("任务空间已删除"),
        );
        if (res.ok && selectedSpaceId === spaceId) {
          setSelectedSpaceId("default");
        }
        return res.ok;
      },
    });
  };

  const handleApproval = (task: TaskDetailView, approve: boolean) => {
    const reverse = isReverseHandoff(task);
    void bridge
      .run(
        approve
          ? reverse
            ? t("正在同意发送给 Muse")
            : t("正在同意接收任务")
          : t("正在拒绝任务"),
        "decide_agent_task_approval",
        { taskId: task.task_id, approve, reason: null },
        approve
          ? reverse
            ? t("已同意发送，等待 Muse 签收")
            : t("已同意接收，等待本机 Agent 接取")
          : t("已拒绝该任务"),
      )
      .then(() => void loadTasks());
  };

  const handlePostMessage = (taskId: string, message: string) => {
    const clean = message.trim();
    if (!clean) return;
    void bridge
      .run(
        t("正在发送补充说明"),
        "post_agent_task_message",
        { taskId, message: clean },
        t("补充说明已发送"),
      )
      .then((res) => {
        if (res.ok) setMessageText("");
        void loadTasks();
      });
  };

  const handleUnblock = (task: TaskDetailView) => {
    confirm({
      title: t("解除任务「{0}」的前置熔断？", task.spec.title),
      description: t("解除后将不再等待异常的上游前置，任务会重新回到待接取状态。"),
      action: t("解除熔断"),
      execute: async () => {
        const res = await bridge.run(
          t("正在解除前置熔断"),
          "unblock_agent_task",
          { taskId: task.task_id },
          t("已解除前置熔断"),
        );
        await loadTasks();
        return res.ok;
      },
    });
  };

  const handleRequeue = (task: TaskDetailView) => {
    confirm({
      title: t("释放任务「{0}」的当前认领？", task.spec.title),
      description: t("将解绑当前 Agent 会话并重新开放接取；已有独立副本改动与上下文会保留，供新的 Agent 无缝接手。"),
      action: t("释放认领"),
      execute: async () => {
        const res = await bridge.run(
          t("正在释放任务认领"),
          "requeue_agent_task",
          { taskId: task.task_id, reason: "released by user" },
          t("已释放认领，等待重新接取"),
        );
        await loadTasks();
        return res.ok;
      },
    });
  };

  const handleReply = (
    taskId: string,
    action: "answer" | "approve_plan" | "reject_plan" | "accept" | "request_revision",
    message?: string,
  ) => {
    void bridge
      .run(
        t("正在提交任务操作"),
        "reply_agent_task",
        {
          taskId,
          req: {
            action,
            message: message?.trim() || null,
            failed_criteria: [],
          },
        },
        t("已更新任务状态"),
      )
      .then((res) => {
        if (res.ok) setReplyText("");
        void loadTasks();
      });
  };

  const handleCancel = (task: TaskDetailView) => {
    confirm({
      title: t("取消任务「{0}」？", task.spec.title),
      description: t("任务将立即标记为已取消，本机 Agent 将不再写入此任务。"),
      action: t("取消任务"),
      execute: async () => {
        const res = await bridge.run(
          t("正在取消任务"),
          "cancel_agent_task",
          { taskId: task.task_id, reason: "cancelled by user" },
          t("任务已取消"),
        );
        await loadTasks();
        return res.ok;
      },
    });
  };

  const handleToggleArchive = (task: TaskDetailView, archived: boolean) => {
    void bridge
      .run(
        archived ? t("正在归档任务") : t("正在还原任务"),
        "set_agent_task_archived",
        { taskId: task.task_id, archived },
        archived ? undefined : t("已还原到任务列表"),
      )
      .then((res) => {
        if (!res.ok) return;
        if (archived) {
          toast(t("已归档「{0}」", task.spec.title), {
            description: t("可随时在「设置 → 已归档的协作」中查看或恢复。"),
            action: {
              label: t("撤销"),
              onClick: () => {
                void bridge
                  .run(
                    t("正在撤销归档"),
                    "set_agent_task_archived",
                    { taskId: task.task_id, archived: false },
                    t("已撤销归档"),
                  )
                  .then(() => void loadTasks());
              },
            },
          });
        }
        void loadTasks();
      });
  };

  const openTrashDialog = (task: TaskDetailView) => {
    setTrashTarget(task);
    setTrashIncludeWorktree(Boolean(task.worktree_branch && !task.worktree_cleaned));
  };

  const confirmMoveToTrash = async () => {
    if (!trashTarget) return;
    const task = trashTarget;
    const hasManagedWt = Boolean(task.worktree_branch && !task.worktree_cleaned);
    const includeWt = hasManagedWt && trashIncludeWorktree;
    const forceUnmerged = includeWt && task.worktree_has_unmerged;
    const res = await bridge.run<TaskDeleteOutcome>(
      trash.movingStatus,
      "delete_agent_task_to_trash",
      {
        taskId: task.task_id,
        includeWorktree: includeWt,
        forceUnmergedWorktree: forceUnmerged,
      },
      undefined,
    );
    if (res.ok) {
      setTrashTarget(null);
      const savedNote = res.data.patch_saved
        ? trash.movedWithPatch(formatBytes(res.data.freed_bytes))
        : trash.movedWithBytes(formatBytes(res.data.freed_bytes));
      toast.success(savedNote);
      await loadTasks();
    }
  };

  const handleOpenHandoffFolder = (taskId: string) => {
    void invoke("open_task_handoff_folder", { taskId }).catch((err) => {
      toast.error(diagnostic(err instanceof Error ? err.message : String(err)));
    });
  };

  const handleMergeWorktree = (task: TaskDetailView) => {
    confirm({
      title: t("合并改动到主目录？"),
      description: t(
        "将把隔离副本分支 {0} 合并至原仓库当前分支。请确保原仓库工作区干净且副本内改动已提交。",
        task.worktree_branch ?? "",
      ),
      action: t("合并改动"),
      execute: async () => {
        const res = await bridge.run(
          t("正在合并副本改动"),
          "merge_task_worktree",
          { taskId: task.task_id },
          t("改动已合并到主目录"),
        );
        await loadTasks();
        return res.ok;
      },
    });
  };

  const handleDiscardWorktree = (task: TaskDetailView) => {
    const alreadyMerged = task.worktree_merged;
    confirm({
      title: alreadyMerged ? t("清理临时副本目录？") : t("放弃本次副本改动？"),
      description: alreadyMerged
        ? t("改动已合并至主目录，此操作仅删除临时副本目录与临时分支 {0}，不影响已合并的代码。", task.worktree_branch ?? "")
        : t("将删除隔离代码副本目录与临时分支 {0}，不影响原仓库主工作区。", task.worktree_branch ?? ""),
      action: alreadyMerged ? t("清理临时副本") : t("放弃副本"),
      execute: async () => {
        const res = await bridge.run(
          t("正在清理隔离副本"),
          "discard_task_worktree",
          { taskId: task.task_id },
          t("隔离副本已清理"),
        );
        await loadTasks();
        return res.ok;
      },
    });
  };

  const showLegacyBriefNotice = enabled && hasPreviouslyConnectedMuse && !briefNoticeDismissed;
  const busy = Boolean(bridge.busy);

  const canvasInspectorNode = (
    <TaskDetail
      task={selectedTask}
      mode="canvas"
      platform={snap.platform}
      busy={busy}
      replyText={replyText}
      onReplyTextChange={setReplyText}
      messageText={messageText}
      onMessageTextChange={setMessageText}
      onApproval={handleApproval}
      onReply={handleReply}
      onPostMessage={handlePostMessage}
      onUnblock={handleUnblock}
      onRequeue={handleRequeue}
      onCancel={handleCancel}
      onToggleArchive={handleToggleArchive}
      onOpenTrash={openTrashDialog}
      onOpenHandoffFolder={handleOpenHandoffFolder}
      onMergeWorktree={handleMergeWorktree}
      onDiscardWorktree={handleDiscardWorktree}
      onOpenMcpModal={() => setMcpModalOpen(true)}
      onClose={() => setSelectedTaskId(null)}
    />
  );

  return (
    <div className="flex flex-col gap-3.5">
      {/* 仅在异常/未授权/手动关闭时展示轻量提醒条，正常就绪态零冗余横条 */}
      {!enabled ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-warning/45 bg-banner-sandbox-bg/30 px-3.5 py-2.5 text-xs">
          <span className="text-status-warning">
            {t("本机 Agent 协作服务已关闭，开启后才能承接 Muse 派发的任务。")}
          </span>
          <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => setMcpModalOpen(true)}>
            <Settings2 data-icon="inline-start" />
            {t("配置 Agent 协作")}
          </Button>
        </div>
      ) : eligibleMuseCount === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-warning/45 bg-banner-sandbox-bg/30 px-3.5 py-2.5 text-xs">
          <div className="flex items-center gap-2 text-status-warning">
            <KeyRound className="size-4 shrink-0" />
            <span>{t("暂无具备本地读写权限的 Muse 令牌，请在「权限」与「连接」页完成基础授权。")}</span>
          </div>
          {onManageTokens ? (
            <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={onManageTokens}>
              {t("前往连接页")}
              <ArrowRight data-icon="inline-end" />
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* 老版本用户提示：提醒重新复制接入说明给已有 Muse */}
      {showLegacyBriefNotice ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/35 px-3.5 py-2.5 text-xs">
          <div className="flex min-w-0 flex-1 items-center gap-2 text-foreground">
            <Info className="size-4 shrink-0 text-muted-foreground" />
            <span>
              {t("若已有 Muse 是在旧版本接入的，请前往「连接」页重新复制接入说明发给 Muse，之后它才能向本机派发协作任务。")}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {onManageTokens ? (
              <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={onManageTokens}>
                {t("前往复制说明")}
                <ArrowRight data-icon="inline-end" />
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs text-muted-foreground"
              onClick={() => {
                markCollabBriefSynced(profileKey);
                setBriefNoticeDismissed(true);
              }}
            >
              {t("知道了")}
            </Button>
          </div>
        </div>
      ) : null}

      {/* 主工作区：列表视图（左树状侧栏 + 右详情卡）或画布视图（全宽画布 + 选中时右侧检视栏） */}
      {viewMode === "canvas" ? (
        <TaskCanvas
          spaces={visibleSpaces}
          selectedSpaceId={selectedSpaceId}
          onSelectSpace={handleSelectSpace}
          tasks={canvasTasks}
          selectedTaskId={selectedTaskId}
          onSelectTask={setSelectedTaskId}
          onSwitchToList={() => setViewMode("list")}
          onRefresh={() => void loadTasks()}
          refreshing={loading}
          inspector={canvasInspectorNode}
        />
      ) : (
        <div className="grid items-stretch gap-4 lg:grid-cols-[276px_minmax(0,1fr)]">
          <TaskSidebar
            spaces={visibleSpaces}
            allTasks={visibleActiveTasks}
            selectedSpaceId={selectedSpaceId}
            selectedTaskId={selectedTask?.task_id ?? null}
            busy={busy}
            onSelectSpace={handleSelectSpace}
            onSelectTask={handleSelectTaskFromTree}
            onCreateSpace={openCreateSpace}
            onEditSpaceContext={openEditSpaceContext}
            onArchiveSpace={handleArchiveSpace}
            onDeleteSpace={handleDeleteSpace}
            onArchiveTask={(task) => handleToggleArchive(task, true)}
            onOpenMcpModal={() => setMcpModalOpen(true)}
          />
          <TaskDetail
            task={selectedTask}
            mode="list"
            spaceLabel={currentSpaceLabel}
            platform={snap.platform}
            busy={busy}
            refreshing={loading}
            replyText={replyText}
            onReplyTextChange={setReplyText}
            messageText={messageText}
            onMessageTextChange={setMessageText}
            onApproval={handleApproval}
            onReply={handleReply}
            onPostMessage={handlePostMessage}
            onUnblock={handleUnblock}
            onRequeue={handleRequeue}
            onCancel={handleCancel}
            onToggleArchive={handleToggleArchive}
            onOpenTrash={openTrashDialog}
            onOpenHandoffFolder={handleOpenHandoffFolder}
            onMergeWorktree={handleMergeWorktree}
            onDiscardWorktree={handleDiscardWorktree}
            onSwitchToCanvas={() => {
              setSelectedTaskId(null);
              setViewMode("canvas");
            }}
            onRefresh={() => void loadTasks()}
            onOpenMcpModal={() => setMcpModalOpen(true)}
          />
        </div>
      )}

      {/* 本机 Agent 协作（本地 MCP）弹窗 */}
      <LocalMcpDialog
        open={mcpModalOpen}
        onOpenChange={setMcpModalOpen}
        bridge={bridge}
        snapshot={snap}
        confirm={confirm}
        onManageTokens={onManageTokens}
      />

      {/* 新建 / 编辑空间与上下文说明弹窗 */}
      <Dialog open={spaceDialog !== null} onOpenChange={(open) => { if (!open) setSpaceDialog(null); }}>
        <DialogContent className="max-w-md rounded-xl">
          <DialogHeader>
            <DialogTitle>
              {spaceDialog?.mode === "edit" ? t("编辑空间上下文") : t("新建任务空间")}
            </DialogTitle>
            <DialogDescription>
              {spaceDialog?.mode === "edit"
                ? t("本机 Agent 接取此空间内的任务时，会自动收到这份上下文与协作约定。")
                : t("用独立空间整理某一条开发线或主题的全部交接任务与执行记录。")}
            </DialogDescription>
          </DialogHeader>
          {spaceDialog ? (
            <div className="flex flex-col gap-3">
              {!spaceDialog.isDefault ? (
                <Field className="gap-1.5">
                  <FieldLabel htmlFor="space-dialog-name">{t("空间名称")}</FieldLabel>
                  <Input
                    id="space-dialog-name"
                    value={spaceDialog.name}
                    maxLength={64}
                    placeholder={t("例如：子机线验证、v0.7 发版")}
                    onChange={(e) =>
                      setSpaceDialog((prev) => (prev ? { ...prev, name: e.target.value } : null))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !busy && spaceDialog.name.trim()) {
                        e.preventDefault();
                        void handleSaveSpaceDialog();
                      }
                    }}
                  />
                </Field>
              ) : null}
              <Field className="gap-1.5">
                <FieldLabel htmlFor="space-dialog-desc">{t("空间上下文说明（选填）")}</FieldLabel>
                <textarea
                  id="space-dialog-desc"
                  rows={5}
                  maxLength={2000}
                  value={spaceDialog.description}
                  placeholder={t("例如：项目技术栈、必须运行的测试命令、禁止修改的目录或代码规范…")}
                  onChange={(e) =>
                    setSpaceDialog((prev) =>
                      prev ? { ...prev, description: e.target.value } : null,
                    )
                  }
                  className="w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline focus-visible:outline-ring"
                />
                <FieldDescription>
                  {t("最多 2,000 字；本机 Agent 领单时会自动附带此说明，避免每次重复交代背景。")}
                </FieldDescription>
              </Field>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setSpaceDialog(null)}>
              {t("取消")}
            </Button>
            <Button
              disabled={busy || !spaceDialog || (!spaceDialog.isDefault && !spaceDialog.name.trim())}
              onClick={() => void handleSaveSpaceDialog()}
            >
              {spaceDialog?.mode === "edit" ? t("保存设置") : t("创建空间")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 移至系统回收站 / 废纸篓确认弹窗 */}
      <Dialog open={trashTarget !== null} onOpenChange={(open) => { if (!open) setTrashTarget(null); }}>
        <DialogContent className="max-w-md rounded-xl">
          <DialogHeader>
            <DialogTitle>{trash.confirmTaskTitle}</DialogTitle>
            <DialogDescription>{trash.confirmTaskDesc}</DialogDescription>
          </DialogHeader>
          {trashTarget ? (
            <div className="flex flex-col gap-3 text-sm">
              <div className="rounded-md border bg-muted/30 p-3 text-xs">
                <div className="font-medium text-foreground">{trashTarget.spec.title}</div>
                <div className="mt-1 text-muted-foreground">
                  {t(
                    "任务记录 {0} · 交接文件 {1}",
                    formatBytes(trashTarget.disk_usage.record_bytes),
                    formatBytes(trashTarget.disk_usage.handoff_bytes),
                  )}
                </div>
              </div>

              {trashTarget.worktree_branch && !trashTarget.worktree_cleaned ? (
                <div className="flex flex-col gap-2 rounded-md border p-3">
                  <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground">
                      {t("同时清理隔离代码副本（释放 {0}）", formatBytes(trashTarget.disk_usage.worktree_bytes))}
                    </span>
                    <Switch checked={trashIncludeWorktree} onCheckedChange={setTrashIncludeWorktree} />
                  </label>
                  {trashIncludeWorktree && trashTarget.worktree_has_unmerged ? (
                    <div className="rounded-md border border-status-error/45 bg-status-error/10 p-2 text-xs text-status-error">
                      {trash.unmergedPatchNote}
                    </div>
                  ) : null}
                </div>
              ) : (
                <p className="text-caption text-muted-foreground">
                  {t("此操作不会删除或修改你的原项目目录文件。")}
                </p>
              )}
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setTrashTarget(null)}>
              {t("取消")}
            </Button>
            <Button variant="danger" disabled={busy} onClick={() => void confirmMoveToTrash()}>
              <Trash2 data-icon="inline-start" />
              {trash.moveSystem}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
