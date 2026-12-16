import { useLanguage } from "@/lib/i18n";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { AlertTriangle, ExternalLink, Play, Pause, X } from "lucide-react";
import { toast } from "sonner";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Toaster } from "@/components/ui/sonner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Spinner } from "@/components/ui/spinner";
import { StatusBadge } from "@/components/status-badge";
import { ConfirmAction, Notice, type Confirmation } from "@/components/feedback";
import ApprovalDialog from "@/components/approval-dialog";
import ConnectionSwitchDialog from "@/components/connection-switch-dialog";
import ChangelogDialog from "@/components/changelog-dialog";
import { GrantAnnouncements, GrantTime } from "@/components/grant-time";
import RevokeTimedGrantsDialog from "@/components/revoke-timed-grants-dialog";
import UpdateNotice from "@/components/update-notice";
import { useBridge, type BridgeModel, type TunnelStatus } from "@/lib/use-bridge";
import { useUpdater } from "@/lib/use-updater";
import { detectBrowserLanguage, LanguageProvider } from "@/lib/i18n";
import { connectionPresentation } from "@/lib/connection-presentation";
import { providerToolAvailable, readSetupVerification, setupStorageKey } from "@/lib/setup-progress";
import { hasFileGrant } from "@/lib/agent-setup";
import { useDeviceName } from "@/lib/use-device-name";
import Overview from "@/pages/overview";

const Connection = lazy(() => import("@/pages/connection"));
const Roots = lazy(() => import("@/pages/roots"));
const Tasks = lazy(() => import("@/pages/tasks"));
const Logs = lazy(() => import("@/pages/logs"));
const Settings = lazy(() => import("@/pages/settings"));
const About = lazy(() => import("@/pages/about"));
const SetupGuide = lazy(() => import("@/components/setup-guide"));
const pages = [
  ["overview", "概览"],
  ["connection", "连接"],
  ["roots", "权限"],
  ["tasks", "协作"],
  ["logs", "日志"],
  ["settings", "设置"],
  ["about", "关于"],
] as const;
const legacyGuidePreference = "muse-connector:setup-in-progress";

function shouldResumeGuide(key: string, useLegacy: boolean) {
  try {
    return localStorage.getItem(key) === "1" || (useLegacy && localStorage.getItem(legacyGuidePreference) === "1");
  } catch {
    return false;
  }
}

export default function App() {
  const bridge = useBridge();
  const fallbackLanguage = useMemo(detectBrowserLanguage, []);
  return <LanguageProvider language={bridge.snapshot?.desktop.language ?? fallbackLanguage}>
    <AppContent bridge={bridge} />
  </LanguageProvider>;
}

function AppContent({ bridge }: { bridge: BridgeModel }) {
  const { t, diagnostic } = useLanguage();
  const loadingPage = <div className="page-stack" aria-label={t("正在加载")}><Skeleton className="h-48 w-full" /><Skeleton className="h-36 w-full" /></div>;
  const { snapshot: s, busy, error } = bridge;
  const [page, setPage] = useState("overview");
  const [visited, setVisited] = useState(() => new Set<string>());
  const [connectionDirty, setConnectionDirty] = useState(false);
  const pendingTaskApprovals = s?.agent_tasks?.pending_approvals?.length ?? 0;
  const taskAttentionCount = s?.agent_tasks?.needs_attention_count ?? pendingTaskApprovals;
  const taskQueuedCount = s?.agent_tasks?.queued_count ?? 0;
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ page: string; target: string } | null>(null);
  const [guideOverride, setGuideMode] = useState<"hidden" | "collapsed" | "expanded" | null>(null);
  const [guideSpace, setGuideSpace] = useState(0);
  const [guideActivation, setGuideActivation] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [changelogModal, setChangelogModal] = useState<"all" | "release" | null>(null);
  const [revokeBannerOpen, setRevokeBannerOpen] = useState(false);
  const [revokeBannerPreselect, setRevokeBannerPreselect] = useState<string[] | null>(null);
  const [clearLogsRequest, setClearLogsRequest] = useState<{ nonce: number; defaultScope: "deleted_muses" | "all" } | null>(null);
  const openUpdatePromptRef = useRef<() => void>(() => {});
  const updater = useUpdater(s, bridge.windowVisible, () => openUpdatePromptRef.current());
  const activeTimedGrants = s?.timed_grants ?? [];
  const scroll = useRef<HTMLDivElement>(null);
  const confirmationTrigger = useRef<HTMLElement | null>(null);
  const clearGuideTestError = useRef(false);
  const storageKey = s ? setupStorageKey(s) : "";
  const useLegacyGuide = s?.profile === "production" && s.initialized;
  const museEverConnected = Boolean(
    s && !s.fresh_setup && s.agent_ready && s.connection_configured
      && (s.agent_tokens.some((tok) => Boolean(tok.last_used_at || tok.muse_name)) || Boolean(s.stats.file_activity.last_request)),
  );
  const resumeGuide = useMemo(
    () => !!storageKey && !museEverConnected && shouldResumeGuide(storageKey, useLegacyGuide),
    [storageKey, useLegacyGuide, museEverConnected],
  );
  const guideMode = guideOverride ?? (resumeGuide ? "collapsed" : "hidden");
  const guideVisible = guideMode !== "hidden";
  const guiding = guideMode === "expanded";
  const guideSuspended = dialogOpen || confirmation !== null;
  const rememberGuide = useCallback((inProgress: boolean) => {
    if (!storageKey) return;
    try {
      if (inProgress) localStorage.setItem(storageKey, "1");
      else localStorage.removeItem(storageKey);
      if (useLegacyGuide) localStorage.removeItem(legacyGuidePreference);
    } catch {
      // 浏览器存储不可用时仍保留本次会话的进度。
    }
  }, [storageKey, useLegacyGuide]);
  useEffect(() => {
    if (museEverConnected && storageKey) rememberGuide(false);
  }, [museEverConnected, storageKey, rememberGuide]);
  const dismissGuide = useCallback(() => {
    setGuideMode("hidden");
    rememberGuide(false);
  }, [rememberGuide]);
  const handleGuideProgress = useCallback((inProgress: boolean) => {
    rememberGuide(inProgress && !museEverConnected);
  }, [rememberGuide, museEverConnected]);
  const verified = !!storageKey && readSetupVerification(storageKey + ":agent")?.read === true;
  const guideCompleted = verified || museEverConnected;
  const hasPartialSetup = Boolean(s && (s.access_configured || s.agent_ready || s.connection_configured));
  const guideCanContinue = !guideCompleted && (guideOverride === "hidden" || hasPartialSetup);
  const deviceName = useDeviceName(bridge, verified || (!guiding && page === "connection" && !!s?.agent_ready && !!s.desktop.device_name), (name, copy, pending) => {
    if (!pending) { toast.success(t("设备名称已保存")); return; }
    toast(t("本机已改名为「{0}」", name), {
      id: "device-name-update",
      position: guiding ? "top-left" : "bottom-right",
      description: t("请在 Muse 中更新这台设备的名称。"),
      action: {
        label: t(copy ? "复制改名说明" : "查看改名状态"),
        onClick: () => {
          if (copy) void copy().then(ok => {
            if (ok) toast.success(t("改名说明已复制，请粘贴给 Muse。"));
            else navigate("connection", "connection-device-name");
          });
          else navigate("connection", "connection-device-name");
        },
      },
    });
  });
  useEffect(() => {
    if (!deviceName.pending) toast.dismiss("device-name-update");
  }, [deviceName.pending]);
  useEffect(() => {
    const viewport = scroll.current?.querySelector('[data-slot="scroll-area-viewport"]');
    if (!viewport) return;
    if (typeof viewport.scrollTo === "function") viewport.scrollTo(0, 0);
    else viewport.scrollTop = 0;
  }, [page]);
  useEffect(() => {
    if (!guideVisible) return;
    const checkDialogs = () => setDialogOpen(!!document.querySelector('[data-slot="dialog-content"], [data-slot="alert-dialog-content"]'));
    const observer = new MutationObserver(checkDialogs);
    // Radix 将模态弹层挂到 body，避免观察页面里的普通渲染。
    observer.observe(document.body, { childList: true });
    checkDialogs();
    return () => observer.disconnect();
  }, [guideVisible]);
  useEffect(() => {
    if (!focusRequest || focusRequest.page !== page || confirmation || dialogOpen) return;
    const content = scroll.current;
    if (!content) return;
    const focusTarget = () => {
      const target = document.getElementById(focusRequest.target);
      if (!target || !content.contains(target) || !target.getClientRects().length || target.matches(":disabled")) return;
      observer.disconnect();
      target.scrollIntoView({ block: "start", inline: "nearest" });
      target.focus({ preventScroll: true });
      setFocusRequest(current => current === focusRequest ? null : current);
    };
    const observer = new MutationObserver(focusTarget);
    observer.observe(content, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "disabled"] });
    focusTarget();
    return () => observer.disconnect();
  }, [confirmation, dialogOpen, focusRequest, page]);
  const confirm = (value: Confirmation) => { confirmationTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; bridge.setError(null); setConfirmation(value); };
  const selectPage = (next: string, target?: string) => {
    setVisited(previous => previous.has(next) ? previous : new Set(previous).add(next));
    setPage(next);
    setFocusRequest(target ? { page: next, target } : null);
  };
  openUpdatePromptRef.current = () => {
    selectPage("about");
    if (updater.phase !== "downloading" && updater.phase !== "verifying" && updater.phase !== "installing") {
      setChangelogModal("release");
    }
  };
  const navigate = (next: string, target?: string) => {
    if (next === page) {
      if (target) setFocusRequest({ page, target });
      return;
    }
    if (page === "connection" && connectionDirty) {
      confirm({ title: t("连接方式尚未应用"), description: t("草稿会保留。当前连接继续使用已生效的配置，返回连接页后可继续编辑。"), action: t("保留草稿并离开"), execute: async () => { selectPage(next, target); return true; } });
    } else selectPage(next, target);
  };
  const expandGuide = () => {
    setGuideMode("expanded");
    setGuideActivation(value => value + 1);
  };
  const testPublicConnection = (fromGuide = false) => {
    const address = s?.status.url;
    if (!s || !address || s.profile !== "production" || !s.status.api_up || !s.status.funnel_up || busy) return;
    const agent = fromGuide || s.agent_ready;
    if (agent && !s.agent_ready) return;
    if (!agent && !(s.legacy_api_enabled && s.initialized)) return;
    const tailnetOnly = s.desktop.provider.kind === "tailscale_serve";
    clearGuideTestError.current = fromGuide;
    confirm({
      title: tailnetOnly ? t("测试此 Tailnet 入口？") : t("测试此公网入口？"),
      description: agent
        ? t("将从本机尝试访问 {0} 的健康接口作连接参考。若本机使用代理/VPN 或路由器不支持回流，自检可能无法确认，仍可直接交由 Muse 实测。", address)
        : t("将使用文件令牌检查 {0} 的 File Bridge 健康接口。", address),
      action: tailnetOnly ? t("测试 Tailnet 连接") : t("测试公网健康"),
      execute: async () => {
        const result = await bridge.run<{ verified?: boolean; inconclusive?: boolean; message?: string }>(
          tailnetOnly ? t("正在测试 Tailnet 连接") : t("正在测试公网"),
          "test_public_connection",
          { agent },
        );
        if (!result.ok) return false;
        if (result.data?.inconclusive) {
          toast.warning(diagnostic(result.data.message || t("本机自检未能确认，请直接由 Muse 实测")));
        } else {
          toast.success(
            result.data?.message
              ? diagnostic(result.data.message)
              : (tailnetOnly ? t("Tailnet 健康接口已验证") : t("公网健康接口已验证")),
          );
        }
        return true;
      },
    });
  };
  const triggerInstallUpdate = () => {
    const targetVersion = updater.result?.version;
    if (!targetVersion || !updater.result?.can_install_in_app || updater.busy) return;
    const hasActiveService = Boolean(
      s && (s.desktop.desired_enabled || s.status.api_up || s.status.funnel_up || s.pending_approvals.length > 0),
    );
    const startInstall = () => {
      if (page !== "about") selectPage("about");
      void updater.installUpdate();
    };
    if (!hasActiveService) {
      startInstall();
      return;
    }
    confirm({
      title: t("确认安装更新 v{0}？", targetVersion),
      description: t("下载并校验通过后，将短暂暂停当前连接、停止本地索引服务并自动重启完成升级。"),
      action: t("开始更新"),
      execute: async () => {
        if (page !== "about") selectPage("about");
        void updater.installUpdate();
        return true;
      },
    });
  };
  const paused = !s?.desktop.desired_enabled;
  const toggleConnection = async () => {
    const result = await bridge.run<TunnelStatus>(
      paused ? "startConnection" : "pauseConnection", "toggle_connection", { enable: paused },
    );
    if (!paused && result.ok) toast.success(diagnostic(result.data.note));
  };
  const connectionBusy = busy === "startConnection" || busy === "pauseConnection";
  const transitional = connectionBusy || s?.status.health === "Starting" || s?.status.health === "Stopping";
  const stopping = busy === "pauseConnection" || s?.status.health === "Stopping";
  const presentation = connectionPresentation(t, s, busy);
  const needsAttention = !!s?.connection_configured && !s.setup_error && (presentation.tone === "warning" || presentation.tone === "error");
  const showConnectionControl = !!s && (!paused || s.connection_configured && !guiding);
  const bannerGroups = (["full", "sandbox"] as const)
    .map((tier) => ({
      tier,
      grants: activeTimedGrants
        .filter((g) => g.tier === tier)
        .sort((a, b) => a.expires_at_ms - b.expires_at_ms),
    }))
    .filter((group) => group.grants.length > 0);
  return <TooltipProvider><main className="flex h-full flex-col overflow-hidden" style={{ "--setup-guide-space": `${guideSpace}px` } as CSSProperties}>
    <GrantAnnouncements snapshot={s} />
    {bannerGroups.map(({ tier, grants }) => {
      const leadGrant = grants[0];
      const isMulti = grants.length > 1;
      const groupRunningJobs = grants.reduce((sum, g) => sum + g.running_jobs, 0);
      const groupRunningMuseCount = grants.filter((g) => g.running_jobs > 0).length;
      const multiTemplate = isMulti
        ? (tier === "full"
          ? t("完全放行状态：{0} 等 {1} 个 Muse", "\u0000", grants.length)
          : t("沙箱内免审批状态：{0} 等 {1} 个 Muse", "\u0000", grants.length))
        : null;
      const [multiBefore, multiAfter] = multiTemplate ? multiTemplate.split("\u0000") : ["", ""];
      const singleTemplate = !isMulti
        ? (tier === "full"
          ? t("完全放行状态：{0}", "\u0000")
          : t("沙箱内免审批状态：{0}", "\u0000"))
        : null;
      const [singleBefore, singleAfter] = singleTemplate ? singleTemplate.split("\u0000") : ["", ""];
      return (
        <div
          key={tier}
          role="group"
          className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs font-medium ${
            tier === "full"
              ? "border-status-error/30 bg-banner-full-bg text-banner-full-fg"
              : "border-status-warning/30 bg-banner-sandbox-bg text-banner-sandbox-fg"
          }`}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" />
            <span className="inline-flex min-w-0 items-center">
              {isMulti ? (
                <>
                  <span className="whitespace-pre">{multiBefore}</span>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        onClick={() => navigate("roots", "auto-exec-section")}
                        className="inline-block max-w-36 cursor-pointer truncate border-b border-current/80 pb-px leading-4 align-bottom transition-colors hover:border-current focus-visible:outline-none"
                      >
                        {leadGrant.token_label}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent
                      side="bottom"
                      align="start"
                      sideOffset={8}
                      className="w-80 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg"
                      arrowClassName="bg-popover fill-popover"
                    >
                      <div className="flex flex-col gap-2">
                        <div className="flex items-center justify-between gap-2 border-b border-border pb-2 text-xs">
                          <span className="font-medium text-muted-foreground">
                            {t("已授权的 Muse（{0}）", grants.length)}
                          </span>
                          {groupRunningMuseCount > 0 ? (
                            <span className="font-medium text-status-warning tabular-nums">
                              {t("{0} 个执行中", groupRunningMuseCount)}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex flex-col gap-1.5">
                          {grants.map((grant) => (
                            <div
                              key={grant.grant_id}
                              className="flex flex-col gap-1 rounded-lg border border-border/80 bg-muted/45 px-2.5 py-2"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="truncate text-xs font-medium text-foreground">
                                    {grant.token_label}
                                  </span>
                                  <Badge
                                    variant={grant.tier === "full" ? "danger" : "warning"}
                                    className="px-1.5 py-0 text-[10px] leading-4"
                                  >
                                    {grant.tier === "full" ? t("完全放行") : t("沙箱内免审批")}
                                  </Badge>
                                </div>
                                {grant.running_jobs > 0 ? (
                                  <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-status-warning tabular-nums">
                                    <span className="size-1.5 rounded-full bg-status-warning" aria-hidden="true" />
                                    {t("执行中 · {0}", grant.running_jobs)}
                                  </span>
                                ) : (
                                  <span className="shrink-0 text-[11px] text-muted-foreground">{t("空闲")}</span>
                                )}
                              </div>
                              <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
                                <GrantTime snapshot={s} expires={grant.expires_at_ms} mode="remaining" />
                              </div>
                              {grant.running_preview ? (
                                <div className="truncate font-mono text-[11px] text-muted-foreground/85">
                                  {grant.running_preview}
                                </div>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      </div>
                    </TooltipContent>
                  </Tooltip>
                  <span className="whitespace-pre">{multiAfter}</span>
                </>
              ) : (
                <>
                  <span className="whitespace-pre">{singleBefore}</span>
                  <button
                    type="button"
                    onClick={() => navigate("roots", "auto-exec-section")}
                    className="inline-block max-w-44 cursor-pointer truncate border-b border-current/80 pb-px leading-4 align-bottom transition-colors hover:border-current focus-visible:outline-none"
                    title={leadGrant.token_label}
                  >
                    {leadGrant.token_label}
                  </button>
                  <span className="whitespace-pre">{singleAfter}</span>
                </>
              )}
            </span>
            <span className="rounded-full bg-black/30 px-2 py-0.5 font-mono tabular-nums">
              <GrantTime snapshot={s} expires={leadGrant.expires_at_ms} mode={isMulti ? "next" : undefined} />
            </span>
            {groupRunningJobs > 0 ? (
              <span className="rounded-full bg-black/30 px-2 py-0.5 tabular-nums">
                {t("命令执行中 · {0}", groupRunningJobs)}
              </span>
            ) : null}
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 border-white/35 bg-black/30 px-2.5 text-xs text-white hover:bg-black/50 hover:text-white"
            aria-label={[t("收回授权"), tier === "full" ? t("完全放行") : t("沙箱内免审批"), ...grants.map(g => g.token_label)].join(" · ")}
            disabled={!!busy}
            onClick={() => {
              setRevokeBannerPreselect(grants.map((g) => g.grant_id));
              setRevokeBannerOpen(true);
            }}
          >
            {t("收回授权")}
          </Button>
        </div>
      );
    })}
    <header className="app-shell app-header flex shrink-0 items-center justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-3"><h1 className="text-xl leading-7 font-semibold">{t("MuseLink")}</h1>{s ? <Badge variant="outline">{s.profile === "development" ? t("开发隔离") : `v${s.version}`}</Badge> : null}</div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1" role="status" aria-atomic="true"><StatusBadge tone={presentation.tone} pending={presentation.pending}>{presentation.label}</StatusBadge>{connectionDirty ? <span className="text-caption text-muted-foreground">{t("连接草稿未应用")}</span> : null}</div>
      </div>
      {showConnectionControl ? <Button disabled={!s || transitional || (paused && (!!s.setup_error || !!busy || (s.profile === "production" && !providerToolAvailable(s))))} onClick={() => void toggleConnection()}>
        {transitional ? <Spinner data-icon="inline-start" aria-hidden="true" role="presentation" /> : paused ? <Play data-icon="inline-start" /> : <Pause data-icon="inline-start" />}{transitional ? stopping ? t("正在暂停…") : t("正在开启…") : paused ? t("开启连接") : t("暂停连接")}
      </Button> : null}
    </header>
    <Tabs value={page} onValueChange={navigate} className="min-h-0 flex-1 gap-0 overflow-hidden">
      <nav className="app-shell app-navigation shrink-0" aria-label={t("主导航")}><TabsList className="flex h-10 w-full items-center">{pages.map(([value, label]) => {
        const showUpdateDot = value === "about" && updater.hasUpdate;
        const showTaskDot = value === "tasks" && (taskAttentionCount > 0 || taskQueuedCount > 0);
        const isBetaTab = value === "tasks";
        const displayLabel = t(label);
        const taskHintParts: string[] = [];
        if (taskAttentionCount > 0) taskHintParts.push(t("{0} 项待处理", taskAttentionCount));
        if (taskQueuedCount > 0) taskHintParts.push(t("{0} 项等待本机 Agent 接取", taskQueuedCount));
        const tabTitle = showUpdateDot && updater.result?.version
          ? `${displayLabel} · ${t("发现新版本 v{0}", updater.result.version)}`
          : value === "tasks" && taskHintParts.length > 0
            ? `${displayLabel} · ${taskHintParts.join("，")}`
            : displayLabel;
        return <TabsTrigger key={value} value={value} title={tabTitle} className="min-w-0 flex-auto overflow-hidden px-1.5 text-center text-xs sm:px-2 sm:text-sm">
          <span className="inline-flex min-w-0 items-center justify-center gap-1">
            <span className="truncate">{displayLabel}</span>
            {isBetaTab ? (
              <span className="shrink-0 rounded-full border border-link-accent/70 bg-transparent px-1.5 py-0 text-[10px] leading-4 font-medium text-link-accent">
                Beta
              </span>
            ) : null}
            {showUpdateDot ? <span className="size-1.5 shrink-0 rounded-full bg-status-success" aria-hidden="true" /> : null}
            {showTaskDot ? <span className="size-1.5 shrink-0 rounded-full bg-status-warning" aria-hidden="true" /> : null}
          </span>
        </TabsTrigger>;
      })}</TabsList></nav>
      <ScrollArea ref={scroll} className="app-scroll min-h-0 flex-1" type="hover" scrollHideDelay={150}>
        <div className="app-shell app-page flex flex-col gap-4">
          {error && !confirmation && !(needsAttention && error === s?.status.note) ? <Notice title={t("操作未完成")} error><p>{diagnostic(error)}</p><Button variant="ghost" size="sm" onClick={() => bridge.setError(null)}><X data-icon="inline-start" />{t("收起提示")}</Button></Notice> : null}
          {s?.setup_error && !s.fresh_setup ? <Notice title={t("配置需要修复")} tone="warning">{diagnostic(s.setup_error)}</Notice> : null}
          {needsAttention && !guiding ? <Notice title={s.status.health === "Conflict" && !s.status.api_up ? t("本地端口冲突") : s.status.tailscale_out_of_sync && s.status.health === "Up" ? t("Tailscale 同步状态异常") : t("连接需要处理")} tone={presentation.tone === "error" ? "error" : "warning"}>
            <p>{s.status.tailscale_out_of_sync && s.status.health === "Up"
              ? t("检测到本机 Tailscale 可能无法连接协调服务器，可能导致连接中断。请先查看 Tailscale 同步状态，并检查本机代理/VPN 分流规则。")
              : s.agent_ready && s.status.agent_public_verified === false && !s.status.agent_probe_inconclusive && !s.status.agent_peer_verified_at && s.status.health === "Up"
                ? (s.desktop.provider.kind === "tailscale_serve" ? t("Muse 专用令牌的 Tailnet 验证未通过，请重试。") : t("Muse 专用令牌的公网验证未通过，请重试。"))
                : diagnostic(s.status.note)}</p>
            {s.status.note.includes("HTTPS Certificates") ? (
              <div className="mt-2 flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={() => void bridge.run(t("正在打开 Tailscale DNS 设置"), "open_tool_setup", { tool: "tailscale_dns" })}>
                  <ExternalLink data-icon="inline-start" />
                  {t("打开 Tailscale DNS 设置")}
                </Button>
              </div>
            ) : null}
          </Notice> : null}
          {s?.log_errors?.length ? <Notice title={t("日志未能完整保存")} error>{s.log_errors.map(diagnostic).join(" · ")}</Notice> : null}
          {s ? <>
            <TabsContent value="overview"><Overview bridge={bridge} confirm={confirm} guideVisible={guideVisible} guiding={guiding} guideCanContinue={guideCanContinue} onStartGuide={expandGuide} onOpenConnection={() => navigate("connection", "muse-agent-connection")} onOpenRemoteApproval={() => navigate("roots", "exec-and-remote-approval")} onTestPublicConnection={() => testPublicConnection()} /></TabsContent>
            {visited.has("connection") ? <TabsContent value="connection" forceMount className="data-[state=inactive]:hidden"><Suspense fallback={loadingPage}><Connection bridge={bridge} deviceName={deviceName} confirm={confirm} guideVisible={guideVisible} guiding={guiding} guideCanContinue={guideCanContinue} onDirtyChange={setConnectionDirty} onStartGuide={expandGuide} onCollapseGuide={dismissGuide} onOpenRemoteApproval={() => navigate("roots", "remote-approval-card")} /></Suspense></TabsContent> : null}
            <TabsContent value="roots">{page === "roots" ? <Suspense fallback={loadingPage}><Roots bridge={bridge} guided={guideVisible && !hasFileGrant(s.file_access)} guiding={guiding} onAccessSaved={expandGuide} confirm={confirm} onManageTokens={() => navigate("connection", "muse-agent-connection")} onOpenConnection={() => navigate("connection", "connection-provider-card")} /></Suspense> : null}</TabsContent>
            <TabsContent value="tasks">{page === "tasks" ? <Suspense fallback={loadingPage}><Tasks bridge={bridge} confirm={confirm} onManageTokens={() => navigate("connection", "muse-agent-connection")} /></Suspense> : null}</TabsContent>
            {visited.has("logs") ? <TabsContent value="logs" forceMount className="data-[state=inactive]:hidden"><Suspense fallback={loadingPage}><Logs key={s.run_id} bridge={bridge} selected={page === "logs"} onOpenClearLogs={() => { setClearLogsRequest({ nonce: Date.now(), defaultScope: "deleted_muses" }); navigate("settings", "settings-logs-row"); }} /></Suspense></TabsContent> : null}
            {visited.has("settings") ? <TabsContent value="settings" forceMount className="data-[state=inactive]:hidden"><Suspense fallback={loadingPage}><Settings bridge={bridge} confirm={confirm} onManageTokens={() => navigate("connection", "muse-agent-connection")} clearLogsRequest={clearLogsRequest} onConsumeClearLogsRequest={() => setClearLogsRequest(null)} /></Suspense></TabsContent> : null}
            <TabsContent value="about">{page === "about" ? <Suspense fallback={loadingPage}><About version={s.version} updater={updater} onOpenChangelog={() => setChangelogModal("all")} onTriggerUpdate={triggerInstallUpdate} onError={bridge.setError} /></Suspense> : null}</TabsContent>
          </> : loadingPage}
        </div>
      </ScrollArea>
    </Tabs>
    {s ? <UpdateNotice
      updater={updater}
      suspended={guideSuspended || changelogModal !== null || guiding || page === "about"}
      onOpenReleaseDetails={() => setChangelogModal("release")}
      onTriggerUpdate={triggerInstallUpdate}
    /> : null}
    {s && guideVisible ? <Suspense fallback={null}>
      <SetupGuide key={storageKey} snapshot={s} bridge={bridge} deviceName={deviceName} storageKey={storageKey} page={page} expanded={guiding} suspended={guideSuspended} activation={guideActivation}
        onExpand={expandGuide} onCollapse={() => setGuideMode("collapsed")} onDismiss={dismissGuide} onNavigate={navigate}
        onHeightChange={setGuideSpace} onProgressChange={handleGuideProgress} confirm={confirm} onTestPublicConnection={() => testPublicConnection(true)} />
    </Suspense> : null}
    {s ? <ChangelogDialog
      open={changelogModal !== null}
      mode={changelogModal ?? "all"}
      onOpenChange={open => { if (!open) setChangelogModal(null); }}
      currentVersion={s.version}
      latestVersion={updater.result?.available ? updater.result.version : null}
      releaseNotes={updater.result?.notes ?? null}
      releaseDate={updater.result?.date ?? null}
      canInstallInApp={updater.result?.can_install_in_app ?? false}
      installing={updater.phase === "downloading" || updater.phase === "verifying" || updater.phase === "installing"}
      onTriggerUpdate={triggerInstallUpdate}
      onOpenReleases={() => void updater.openReleases()}
      onError={bridge.setError}
    /> : null}
    <ConfirmAction value={confirmation} close={() => {
      if (clearGuideTestError.current) bridge.setError(null);
      clearGuideTestError.current = false;
      setConfirmation(null);
    }} busy={!!busy} error={error} restoreFocus={() => {
      if (focusRequest) return;
      const target = confirmationTrigger.current;
      if (target?.isConnected && target.getClientRects().length && !target.matches(":disabled")) target.focus();
      else document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    }} />
    <ApprovalDialog bridge={bridge} />
    <ConnectionSwitchDialog bridge={bridge} />
    <RevokeTimedGrantsDialog
      open={revokeBannerOpen}
      onOpenChange={setRevokeBannerOpen}
      bridge={bridge}
      preselectedIds={revokeBannerPreselect}
    />
  </main><Toaster theme="dark" richColors={false} containerAriaLabel={t("通知")}
    position={guideVisible ? "top-left" : "bottom-right"}
    toastOptions={{ className: guideVisible ? "setup-guide-toast" : undefined, closeButtonAriaLabel: t("关闭") }} closeButton /></TooltipProvider>;
}
