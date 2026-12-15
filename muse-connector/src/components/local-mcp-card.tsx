import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  ArrowRight,
  Bot,
  Check,
  Clipboard,
  Copy,
  KeyRound,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { useLanguage, type Language, type Translate } from "@/lib/i18n";
import { CopyLabel } from "@/components/copy-label";
import type { Confirmation } from "@/components/feedback";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type {
  AgentTaskInboxMode,
  BridgeModel,
  LocalMcpConfigView,
  Snapshot,
  WorkspaceMode,
} from "@/lib/use-bridge";

type ClientPreset = "claude" | "codex" | "antigravity" | "cursor" | "generic";

function buildMcpSnippet(preset: ClientPreset, endpoint: string, token: string): string {
  const headerObj = { Authorization: `Bearer ${token}` };
  if (preset === "codex") {
    return [
      "[mcp_servers.muselink]",
      `url = "${endpoint}"`,
      `http_headers = { Authorization = "Bearer ${token}" }`,
    ].join("\n");
  }
  const serverEntry =
    preset === "claude"
      ? { type: "http", url: endpoint, headers: headerObj }
      : { url: endpoint, headers: headerObj };
  return JSON.stringify({ mcpServers: { muselink: serverEntry } }, null, 2);
}

function presetDisplayName(preset: Exclude<ClientPreset, "generic">): string {
  switch (preset) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    case "cursor":
      return "Cursor";
  }
}

function presetInstallHint(t: Translate, preset: ClientPreset): string {
  if (preset === "generic") {
    return t("适用于支持 Streamable HTTP MCP 的任意本地 Agent，可直接发送「协作说明」或手动导入下方配置。");
  }
  const name = presetDisplayName(preset);
  return t("可将「协作说明」直接发给 {0} 自动配置，或手动把下方 MCP 配置添加到 {0} 的配置文件。", name);
}

function presetTargetConfigHint(language: Language, preset: ClientPreset): string {
  if (language === "en") {
    switch (preset) {
      case "claude":
        return "your Claude MCP configuration file (or Claude Code HTTP MCP config)";
      case "codex":
        return "~/.codex/config.toml";
      case "antigravity":
        return "Antigravity's MCP configuration";
      case "cursor":
        return "Cursor's MCP configuration (Settings → MCP / mcp.json)";
      case "generic":
        return "your local Streamable HTTP MCP client configuration";
    }
  }
  if (language === "ja") {
    switch (preset) {
      case "claude":
        return "Claude の MCP 設定ファイル";
      case "codex":
        return "~/.codex/config.toml";
      case "antigravity":
        return "Antigravity の MCP 設定";
      case "cursor":
        return "Cursor の MCP 設定（Settings → MCP / mcp.json）";
      case "generic":
        return "Streamable HTTP MCP 対応クライアントの設定";
    }
  }
  if (language === "ko") {
    switch (preset) {
      case "claude":
        return "Claude MCP 구성 파일";
      case "codex":
        return "~/.codex/config.toml";
      case "antigravity":
        return "Antigravity MCP 설정";
      case "cursor":
        return "Cursor MCP 설정(Settings → MCP / mcp.json)";
      case "generic":
        return "Streamable HTTP MCP 지원 클라이언트 설정";
    }
  }
  switch (preset) {
    case "claude":
      return "Claude 的 MCP 配置文件";
    case "codex":
      return "本机 ~/.codex/config.toml";
    case "antigravity":
      return "Antigravity 的 MCP 配置文件";
    case "cursor":
      return "Cursor 的 MCP 配置（Settings → MCP / mcp.json）";
    case "generic":
      return "本地 Streamable HTTP MCP 配置文件";
  }
}

function buildCollaborationBrief(
  language: Language,
  preset: ClientPreset,
  endpoint: string,
  token: string,
): string {
  const snippet = buildMcpSnippet(preset, endpoint, token);
  const langTag = preset === "codex" ? "toml" : "json";
  const targetHint = presetTargetConfigHint(language, preset);

  if (language === "en") {
    return [
      "Please configure the local `muselink` MCP server for me and follow the collaboration rules below when picking up tasks from Muse.",
      "",
      "## 1. Configure Local MCP (loopback only)",
      `- Target config: ${targetHint}`,
      `- Endpoint: ${endpoint}`,
      `- Auth header: Authorization: Bearer ${token}`,
      "- Add or update the `muselink` server entry without overwriting other existing MCP servers. If a reload or restart is needed for the new MCP tools to appear, tell me after saving the config.",
      "",
      `\`\`\`${langTag}`,
      snippet,
      "```",
      "",
      "## 2. MuseLink Collaboration Rules",
      "1. Call `muselink_list_tasks` to find approved `queued` tasks.",
      "2. Call `muselink_claim_task` with your `worker_kind`, unique `worker_id`, and `worker_name`.",
      "3. Make code changes strictly inside `effective_cwd`, and place non-code deliverables (reports, screenshots, logs) inside `handoff_dir` so the Git tree stays clean.",
      "4. Respect boundaries: never touch `.git/hooks`, `.git/config`, user credentials, or `out_of_scope` paths.",
      "5. If `require_plan_review` is true, inspect code read-only first, call `muselink_submit_plan`, and wait via `muselink_poll_reply` until approved.",
      "6. If requirements are ambiguous, pause and call `muselink_ask_clarification` instead of guessing.",
      "7. Run verification commands and finish with `muselink_submit_result` including checklist statuses and exit codes.",
    ].join("\n");
  }

  if (language === "ja") {
    return [
      "ローカルの `muselink` MCP サーバーを設定し、今後 Muse からのタスクを引き受ける際は以下のルールに従ってください。",
      "",
      "## 1. ローカル MCP の設定（ローカルループバック専用）",
      `- 設定先: ${targetHint}`,
      `- エンドポイント: ${endpoint}`,
      `- 認証ヘッダー: Authorization: Bearer ${token}`,
      "- 既存の他 MCP サーバー設定を上書きせず `muselink` を追加または更新してください。反映に再読み込みや再起動が必要な場合は保存後に私へ案内してください。",
      "",
      `\`\`\`${langTag}`,
      snippet,
      "```",
      "",
      "## 2. MuseLink 連携ルール",
      "1. `muselink_list_tasks` で承認済みの `queued` タスクを確認します。",
      "2. `worker_kind`・一意な `worker_id`・`worker_name` を指定して `muselink_claim_task` を呼び出します。",
      "3. コード変更は `effective_cwd` 内のみで行い、レポート・スクリーンショット・ログ等の成果物は Git を汚さないよう `handoff_dir` に保存します。",
      "4. `.git/hooks`・`.git/config`・認証情報・`out_of_scope` パスには触れないでください。",
      "5. `require_plan_review` が true の場合、まず読み取り専用で調査して `muselink_submit_plan` を提出し、`muselink_poll_reply` で承認を待ちます。",
      "6. 要件が曖昧な場合は推測せず `muselink_ask_clarification` で確認します。",
      "7. 検証コマンドを実行し、チェックリスト結果と終了コードを添えて `muselink_submit_result` で完了報告します。",
    ].join("\n");
  }

  if (language === "ko") {
    return [
      "로컬 `muselink` MCP 서버를 설정해 주시고, 앞으로 Muse가 전달한 작업을 수행할 때 아래 협업 규칙을 따라 주세요.",
      "",
      "## 1. 로컬 MCP 설정(로컬 루프백 전용)",
      `- 설정 위치: ${targetHint}`,
      `- 엔드포인트: ${endpoint}`,
      `- 인증 헤더: Authorization: Bearer ${token}`,
      "- 기존 다른 MCP 서버 설정을 덮어쓰지 말고 `muselink` 항목만 추가하거나 갱신해 주세요. 적용을 위해 새로고침이나 재시작이 필요하면 저장 후 알려 주세요.",
      "",
      `\`\`\`${langTag}`,
      snippet,
      "```",
      "",
      "## 2. MuseLink 협업 규칙",
      "1. `muselink_list_tasks`로 승인된 `queued` 작업을 조회합니다.",
      "2. `worker_kind`, 고유한 `worker_id`, `worker_name`을 지정해 `muselink_claim_task`를 호출합니다.",
      "3. 코드 수정은 반드시 `effective_cwd` 안에서만 수행하고, 보고서·스크린샷·로그 등 비코드 산출물은 Git 트리를 오염시키지 않도록 `handoff_dir`에 저장합니다.",
      "4. `.git/hooks`, `.git/config`, 사용자 자격 증명 및 `out_of_scope` 경로는 건드리지 마세요.",
      "5. `require_plan_review`가 true이면 먼저 읽기 전용으로 분석한 뒤 `muselink_submit_plan`을 제출하고 `muselink_poll_reply`로 승인을 기다립니다.",
      "6. 요구사항이 모호하면 추측하지 말고 `muselink_ask_clarification`으로 질문합니다.",
      "7. 검증 명령을 실행한 뒤 체크리스트 상태와 종료 코드를 포함해 `muselink_submit_result`로 결과를 제출합니다.",
    ].join("\n");
  }

  return [
    "请帮我把本机 `muselink` MCP 服务配置好；之后当我让你承接 Muse 派发的任务时，请按以下协作规范执行。",
    "",
    "## 1. 配置本机 MCP（仅 127.0.0.1 本机访问）",
    `- 配置位置：${targetHint}`,
    `- 服务地址：${endpoint}`,
    `- 认证请求头：Authorization: Bearer ${token}`,
    "- 请新增或更新 `muselink` 这一项配置，不要覆盖我已有的其他 MCP 服务；如果生效需要重载或重启，请在保存后提醒我。",
    "",
    `\`\`\`${langTag}`,
    snippet,
    "```",
    "",
    "## 2. MuseLink 协作规范",
    "1. 先调用 `muselink_list_tasks` 查看已放行的 `queued` 任务。",
    "2. 调用 `muselink_claim_task`（传入 `worker_kind`、唯一 `worker_id` 与 `worker_name`）认领任务。",
    "3. 代码改动严格限制在 `effective_cwd` 内；报告、截图、日志等非代码交付件请放入 `handoff_dir`，不要污染 Git 工作区。",
    "4. 严守边界：绝不修改 `.git/hooks`、`.git/config`、本机凭证或 `out_of_scope` 明确排除的路径。",
    "5. 若 `require_plan_review` 为 true，先只读调研并调用 `muselink_submit_plan` 提交方案，再通过 `muselink_poll_reply` 等待批准后动手。",
    "6. 需求不明确时不要猜测，直接调用 `muselink_ask_clarification` 暂停追问。",
    "7. 完成后运行验证命令，并调用 `muselink_submit_result` 提交验收清单状态与命令退出码。",
  ].join("\n");
}

export function LocalMcpDialog({
  open,
  onOpenChange,
  bridge,
  snapshot,
  confirm,
  onManageTokens,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bridge: BridgeModel;
  snapshot: Snapshot;
  confirm: (value: Confirmation) => void;
  onManageTokens?: () => void;
}) {
  const { language, t, diagnostic } = useLanguage();
  const tasksSnap = snapshot.agent_tasks;
  const enabled = Boolean(tasksSnap?.enabled);
  const running = Boolean(tasksSnap?.mcp_running);
  const endpoint = tasksSnap?.mcp_endpoint ?? "http://127.0.0.1:18796/mcp";
  const defaultMode: WorkspaceMode = tasksSnap?.default_workspace_mode ?? "managed_worktree";
  const inboxMode: AgentTaskInboxMode = tasksSnap?.inbox_mode ?? "strict_approval";
  const busy = Boolean(bridge.busy);

  const eligibleMuseCount = (snapshot.agent_tokens ?? []).filter(
    (tok) => tok.enabled && tok.effective_agent_tasks,
  ).length;

  const [preset, setPreset] = useState<ClientPreset>("claude");
  const [mcpConfig, setMcpConfig] = useState<LocalMcpConfigView | null>(null);
  const [copiedKind, setCopiedKind] = useState<"config" | "brief" | null>(null);

  useEffect(() => {
    if (!open || !enabled || !isTauri()) {
      return;
    }
    let cancelled = false;
    void invoke<LocalMcpConfigView>("get_local_mcp_config")
      .then((cfg) => {
        if (!cancelled) setMcpConfig(cfg);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, enabled, running, tasksSnap?.mcp_port, tasksSnap?.mcp_token_hint]);

  const toggleEnabled = (next: boolean) => {
    void bridge.run(
      next ? t("正在开启本机 Agent 协作（MCP）") : t("正在关闭本机 Agent 协作（MCP）"),
      "set_agent_tasks_enabled",
      { enabled: next },
      next ? t("已开启本机 Agent 协作（MCP）") : t("已关闭本机 Agent 协作（MCP）"),
    );
  };

  const changeWorkspaceMode = (mode: WorkspaceMode) => {
    void bridge.run(
      t("正在保存代码改动工作区设置"),
      "set_agent_task_workspace_mode",
      { mode },
      t("代码改动工作区设置已保存"),
    );
  };

  const changeInboxMode = (mode: AgentTaskInboxMode) => {
    void bridge.run(
      t("正在保存任务确认方式"),
      "set_agent_task_inbox_mode",
      { mode },
      t("任务确认方式已保存"),
    );
  };

  const rotateToken = () => {
    confirm({
      title: t("重置本地连接密钥？"),
      description: t("旧的本地连接密钥将立即失效，已在 Claude、Codex、Antigravity 或 Cursor 中保存的配置需同步更新。"),
      action: t("重置密钥"),
      execute: async () => {
        const res = await bridge.run<LocalMcpConfigView>(
          t("正在重置本地连接密钥"),
          "rotate_local_mcp_token",
          undefined,
          t("本地连接密钥已重置"),
        );
        if (res.ok) setMcpConfig(res.data);
        return res.ok;
      },
    });
  };

  const copyWithFreshConfig = async (kind: "config" | "brief") => {
    try {
      let cfg = mcpConfig;
      if (!cfg && isTauri()) {
        cfg = await invoke<LocalMcpConfigView>("get_local_mcp_config");
        setMcpConfig(cfg);
      }
      const resolvedEndpoint = cfg?.endpoint ?? endpoint;
      if (!cfg?.token) {
        toast.error(t("本地 MCP 尚未就绪，请稍后重试。"));
        return;
      }
      const text =
        kind === "config"
          ? buildMcpSnippet(preset, resolvedEndpoint, cfg.token)
          : buildCollaborationBrief(language, preset, resolvedEndpoint, cfg.token);
      await navigator.clipboard.writeText(text);
      setCopiedKind(kind);
      toast.success(
        kind === "config"
          ? t("配置已复制")
          : t("协作说明已复制，可直接发给本机 Agent 自动配置"),
      );
      window.setTimeout(() => setCopiedKind((prev) => (prev === kind ? null : prev)), 2200);
    } catch (err) {
      toast.error(diagnostic(err instanceof Error ? err.message : String(err)));
    }
  };

  const previewEndpoint = mcpConfig?.endpoint ?? endpoint;
  const maskedSnippet = buildMcpSnippet(
    preset,
    previewEndpoint,
    tasksSnap?.mcp_token_hint ?? "mcp_***",
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] max-w-[780px] flex-col gap-0 overflow-hidden rounded-2xl p-0">
        {/* 顶部标题区：保留本地 MCP 开关以便用户按需关闭 */}
        <div className="flex items-start justify-between gap-4 border-b px-6 py-5 pr-12">
          <DialogHeader className="gap-1.5 text-left">
            <div className="flex flex-wrap items-center gap-2">
              <Bot className="size-4 text-muted-foreground" />
              <DialogTitle className="text-base">{t("本机 Agent 协作（MCP）")}</DialogTitle>
              <Badge variant={enabled && running ? "secondary" : enabled ? "warning" : "outline"}>
                {enabled && running ? t("已就绪") : enabled ? t("未监听") : t("已关闭")}
              </Badge>
            </div>
            <DialogDescription className="text-xs leading-relaxed">
              {t("让 Muse 把任务交给你电脑上的 Claude、Codex、Antigravity、Cursor 等本机 Agent 完成，并把改动结果与交接文件回传给 Muse。仅本机可连，不经过公网。")}
            </DialogDescription>
          </DialogHeader>
          <div className="flex shrink-0 items-center pt-0.5">
            <Switch
              aria-label={t("开启或关闭本机 Agent 协作（MCP）")}
              checked={enabled}
              disabled={busy}
              onCheckedChange={toggleEnabled}
            />
          </div>
        </div>

        {/* 主体可滚动区 */}
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-5">
          {/* 3 步协作流程条 */}
          <div className="grid gap-3 rounded-lg border bg-muted/25 p-3.5 text-xs sm:grid-cols-3">
            <div className="flex items-start gap-2">
              <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[11px]">1</Badge>
              <div className="flex flex-col gap-0.5">
                <span className="font-medium text-foreground">{t("Muse 派发任务")}</span>
                <span className="text-muted-foreground">{t("在聊天中让 Muse 整理需求并派给本机")}</span>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[11px]">2</Badge>
              <div className="flex flex-col gap-0.5">
                <span className="font-medium text-foreground">{t("在 MuseLink 确认")}</span>
                <span className="text-muted-foreground">{t("核对目标目录与验收标准后同意接收")}</span>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[11px]">3</Badge>
              <div className="flex flex-col gap-0.5">
                <span className="font-medium text-foreground">{t("本机 Agent 接单")}</span>
                <span className="text-muted-foreground">{t("在本机 Agent 中说「接一下 Muse 的任务」")}</span>
              </div>
            </div>
          </div>

          {enabled ? (
            <>
              {eligibleMuseCount === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-warning/45 bg-banner-sandbox-bg/30 px-3.5 py-2.5 text-xs">
                  <div className="flex items-center gap-2 text-status-warning">
                    <KeyRound className="size-4 shrink-0" />
                    <span>{t("暂无具备本地读写权限的 Muse 令牌，请在「权限」与「连接」页完成基础授权。")}</span>
                  </div>
                  {onManageTokens ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        onOpenChange(false);
                        onManageTokens();
                      }}
                    >
                      {t("前往连接页")}
                      <ArrowRight data-icon="inline-end" />
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {/* 接入本机 Agent 卡片 */}
              <div className="flex flex-col gap-3 rounded-xl border p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium text-foreground">{t("接入本机 Agent")}</span>
                  <Tabs value={preset} onValueChange={(v) => setPreset(v as ClientPreset)}>
                    <TabsList className="h-8">
                      <TabsTrigger value="claude" className="text-xs">Claude</TabsTrigger>
                      <TabsTrigger value="codex" className="text-xs">Codex</TabsTrigger>
                      <TabsTrigger value="antigravity" className="text-xs">Antigravity</TabsTrigger>
                      <TabsTrigger value="cursor" className="text-xs">Cursor</TabsTrigger>
                      <TabsTrigger value="generic" className="text-xs">{t("其他")}</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>

                <p className="text-caption text-muted-foreground">{presetInstallHint(t, preset)}</p>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => void copyWithFreshConfig("brief")}
                  >
                    <CopyLabel
                      copied={copiedKind === "brief"}
                      icon={<Clipboard className="size-3.5 shrink-0" />}
                      label={t("复制协作说明")}
                      copiedLabel={t("已复制")}
                    />
                  </Button>
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="relative">
                    <pre className="max-h-44 overflow-auto rounded-lg border bg-muted/50 p-3 pr-10 font-mono text-xs text-muted-foreground">
                      {maskedSnippet}
                    </pre>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label={t("复制配置")}
                          disabled={busy}
                          onClick={() => void copyWithFreshConfig("config")}
                          className="absolute top-2.5 right-2.5 inline-flex size-6 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
                        >
                          {copiedKind === "config" ? (
                            <Check className="size-4 text-status-success" />
                          ) : (
                            <Copy className="size-4" />
                          )}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>
                        {copiedKind === "config" ? t("已复制") : t("复制配置")}
                      </TooltipContent>
                    </Tooltip>
                  </div>
                  <p className="text-caption text-muted-foreground">
                    {t("预览中已隐藏完整密钥，复制时会自动填入完整本地密钥。")}
                  </p>
                </div>
              </div>

              {/* 任务确认方式与代码改动工作区设置 */}
              <div className="flex flex-col gap-3.5">
                <Field className="gap-1.5">
                  <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
                    <div className="flex flex-col gap-0.5">
                      <FieldLabel htmlFor="agent-task-inbox-mode">{t("任务确认方式")}</FieldLabel>
                      <FieldDescription>
                        {t("控制 Muse 派发的新任务是否先经本机确认；设为直接接收后，任务将直接进入待接取队列并提醒。")}
                      </FieldDescription>
                    </div>
                    <Select
                      value={inboxMode}
                      disabled={busy}
                      onValueChange={(v) => changeInboxMode(v as AgentTaskInboxMode)}
                    >
                      <SelectTrigger id="agent-task-inbox-mode" className="w-full sm:w-44">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="strict_approval">{t("手动确认")}</SelectItem>
                          <SelectItem value="notify_direct">{t("直接接收")}</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                </Field>

                <Field className="gap-1.5">
                  <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
                    <div className="flex flex-col gap-0.5">
                      <FieldLabel htmlFor="agent-task-workspace-mode">{t("代码改动工作区")}</FieldLabel>
                      <FieldDescription>
                        {t("在 Git 项目中建议启用独立副本，验收后再合并，避免影响你正在改的代码；非 Git 目录自动在原目录执行。")}
                      </FieldDescription>
                    </div>
                    <Select
                      value={defaultMode}
                      disabled={busy}
                      onValueChange={(v) => changeWorkspaceMode(v as WorkspaceMode)}
                    >
                      <SelectTrigger id="agent-task-workspace-mode" className="w-full sm:w-44">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value="managed_worktree">{t("独立副本")}</SelectItem>
                          <SelectItem value="inplace">{t("原目录修改")}</SelectItem>
                          <SelectItem value="external_worktree">{t("外部工具管理")}</SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  </div>
                </Field>
              </div>

              <Separator />

              {/* 底部极简安全边界行（不冗余回显本机地址与密钥） */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck className="size-3.5" />
                  {t("仅本机可访问")}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={busy}
                  onClick={rotateToken}
                >
                  <RefreshCw data-icon="inline-start" />
                  {t("重置密钥")}
                </Button>
              </div>
            </>
          ) : (
            <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed bg-muted/20 px-6 py-8 text-center">
              <p className="max-w-md text-xs text-muted-foreground">
                {t("本机 Agent 协作服务当前已关闭，本地 MCP 端口未监听。重新开启后即可承接 Muse 派发的任务。")}
              </p>
              <Button size="sm" disabled={busy} onClick={() => toggleEnabled(true)}>
                {t("开启本机 Agent 协作")}
              </Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default LocalMcpDialog;
