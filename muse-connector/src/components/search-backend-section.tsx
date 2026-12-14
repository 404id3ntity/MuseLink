import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useLanguage } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type {
  BridgeModel,
  ExternalSearchConfig,
  ExternalSearchTestResult,
  SearchBackendMode,
  SearchBackendSettings,
} from "@/lib/use-bridge";

const DEFAULT_EXTERNAL: ExternalSearchConfig = {
  executable: "",
  args: [],
  fallback_to_built_in: true,
};

function serializeArgs(args: string[]): string {
  return args.join("\n");
}

function parseArgs(raw: string): string[] {
  return raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter(line => line.length > 0);
}

export default function SearchBackendSection({ bridge }: { bridge: BridgeModel }) {
  const { t } = useLanguage();
  const { snapshot: s, busy, run } = bridge;

  const saved: SearchBackendSettings = s?.desktop.search_backend ?? {
    mode: "auto",
    external: DEFAULT_EXTERNAL,
  };
  const savedExternalKey = JSON.stringify(saved);

  const [selectedMode, setSelectedMode] = useState<SearchBackendMode>(saved.mode);
  const [executable, setExecutable] = useState(saved.external.executable);
  const [argsText, setArgsText] = useState(() => serializeArgs(saved.external.args));
  const [fallbackToBuiltIn, setFallbackToBuiltIn] = useState(saved.external.fallback_to_built_in);
  const [testQuery, setTestQuery] = useState("");
  const [testing, setTesting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [testResult, setTestResult] = useState<ExternalSearchTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedMode(saved.mode);
    setExecutable(saved.external.executable);
    setArgsText(serializeArgs(saved.external.args));
    setFallbackToBuiltIn(saved.external.fallback_to_built_in);
    setTestResult(null);
    setTestError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedExternalKey]);

  if (!s) return null;

  const draftExternal: ExternalSearchConfig = {
    executable: executable.trim(),
    args: parseArgs(argsText),
    fallback_to_built_in: fallbackToBuiltIn,
  };

  const dirty = selectedMode !== saved.mode
    || draftExternal.executable !== saved.external.executable.trim()
    || JSON.stringify(draftExternal.args) !== JSON.stringify(saved.external.args)
    || draftExternal.fallback_to_built_in !== saved.external.fallback_to_built_in;

  const autoDescription = s.platform === "windows" && s.everything_bundled
    ? t("自动选择（优先使用内置 Everything 快速索引）")
    : s.platform === "macos"
      ? t("自动选择（优先使用系统 Spotlight，未覆盖目录回退内置索引）")
      : t("自动选择（当前使用内置目录索引）");

  const modeDescription = selectedMode === "auto"
    ? autoDescription
    : selectedMode === "built_in"
      ? t("仅使用内置目录索引，不启动托管 Everything 后台进程。")
      : t("调用本机自定义搜索程序（JSON v1 协议），所有结果仍受授权范围与写保护约束。");

  async function handleModeChange(next: SearchBackendMode) {
    setSelectedMode(next);
    setTestResult(null);
    setTestError(null);
    if (next === "auto" || next === "built_in") {
      const payload: SearchBackendSettings = {
        mode: next,
        external: saved.external,
      };
      const ok = (await run(t("正在更新搜索后端"), "save_search_backend", { settings: payload }, t("搜索后端设置已保存"))).ok;
      if (!ok) {
        setSelectedMode(saved.mode);
      }
    }
  }

  async function handlePickExecutable() {
    if (!isTauri() || picking || !!busy) return;
    setPicking(true);
    try {
      const picked = await invoke<string | null>("pick_executable");
      if (picked) {
        setExecutable(picked);
        setTestResult(null);
        setTestError(null);
      }
    } catch (error) {
      setTestError(String(error));
    } finally {
      setPicking(false);
    }
  }

  async function handleTestExternal() {
    if (!isTauri() || testing || !!busy) return;
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const res = await invoke<ExternalSearchTestResult>("test_external_search", {
        external: draftExternal,
        query: testQuery.trim() || null,
      });
      setTestResult(res);
    } catch (error) {
      setTestError(String(error));
    } finally {
      setTesting(false);
    }
  }

  async function handleSaveExternal() {
    const payload: SearchBackendSettings = {
      mode: "external_command",
      external: draftExternal,
    };
    await run(t("正在保存外部搜索配置"), "save_search_backend", { settings: payload }, t("搜索后端设置已保存"));
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-sm font-medium text-foreground">{t("搜索后端")}</p>
          <p className="text-caption text-muted-foreground">{modeDescription}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Select
            value={selectedMode}
            disabled={!!busy || !isTauri()}
            onValueChange={value => void handleModeChange(value as SearchBackendMode)}
          >
            <SelectTrigger id="search-backend-select" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t("自动")}</SelectItem>
              <SelectItem value="built_in">{t("仅内置索引")}</SelectItem>
              <SelectItem value="external_command">{t("外部搜索命令")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {selectedMode === "external_command" ? (
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/30 p-3.5">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="external-search-executable" className="text-xs font-medium text-foreground">
              {t("可执行文件绝对路径")}
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id="external-search-executable"
                value={executable}
                disabled={!!busy || testing}
                placeholder={s.platform === "windows" ? "C:\\Tools\\search-adapter.exe" : "/usr/local/bin/search-adapter"}
                className="font-mono text-xs"
                onChange={e => {
                  setExecutable(e.target.value);
                  setTestResult(null);
                  setTestError(null);
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-10 shrink-0"
                disabled={!!busy || picking || testing || !isTauri()}
                onClick={() => void handlePickExecutable()}
              >
                {t("选择文件")}
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="external-search-args" className="text-xs font-medium text-foreground">
              {t("启动参数（可选，每行一项）")}
            </label>
            <textarea
              id="external-search-args"
              rows={2}
              value={argsText}
              disabled={!!busy || testing}
              placeholder={t("按参数数组直接传递，不经过 Shell")}
              className="w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs text-foreground outline-none transition-[border-color] placeholder:text-muted-foreground hover:border-ring/70 focus:border-ring disabled:cursor-not-allowed disabled:opacity-50"
              onChange={e => {
                setArgsText(e.target.value);
                setTestResult(null);
                setTestError(null);
              }}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <label htmlFor="external-search-fallback" className="text-xs font-medium text-foreground">
                {t("失败或超时时自动回退内置索引")}
              </label>
              <p className="text-caption text-muted-foreground">
                {t("关闭后，外部搜索不可用时将直接返回错误而不回退。")}
              </p>
            </div>
            <Switch
              id="external-search-fallback"
              checked={fallbackToBuiltIn}
              disabled={!!busy || testing}
              onCheckedChange={setFallbackToBuiltIn}
            />
          </div>

          <div className="rounded-md border border-border/70 bg-background/60 px-3 py-2 text-caption text-muted-foreground">
            <p>{t("协议（JSON v1）：stdin 传入 {\"version\":1,\"query\",\"regex\":false,\"case_sensitive\":false,\"extensions\":[],\"limit\",\"roots\"}，stdout 返回 {\"paths\":[...]}、{\"entries\":[{\"path\":...}]}、路径数组或 {\"error\":{\"code\",\"message\"}}。")}</p>
            <p className="mt-1">{t("安全边界：仅可在本机桌面修改，所选程序与本地脚本会自动加入写保护，结果按授权目录严格过滤。")}</p>
          </div>

          <div className="flex flex-col gap-2 pt-0.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Input
                value={testQuery}
                disabled={!!busy || testing}
                placeholder={t("测试关键词（默认 test）")}
                className="h-8 max-w-52 text-xs"
                onChange={e => setTestQuery(e.target.value)}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!!busy || testing || !draftExternal.executable || !isTauri()}
                onClick={() => void handleTestExternal()}
              >
                {testing ? t("正在测试…") : t("测试搜索")}
              </Button>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={!!busy || testing || !draftExternal.executable || (!dirty && saved.mode === "external_command") || !isTauri()}
              onClick={() => void handleSaveExternal()}
            >
              {t("保存外部搜索")}
            </Button>
          </div>

          {testError ? (
            <p className="text-caption text-status-error">{testError}</p>
          ) : null}
          {testResult ? (
            <div className="rounded-md border border-border/70 bg-background/70 px-3 py-2 text-caption">
              {testResult.ok ? (
                <div className="flex flex-col gap-1">
                  <p className="text-foreground">
                    {t(
                      "测试通过（耗时 {0} ms）：外部返回 {1} 条，通过授权范围校验 {2} 条。",
                      testResult.duration_ms,
                      testResult.raw_count,
                      testResult.matched_count,
                    )}
                  </p>
                  {testResult.sample_paths.length > 0 ? (
                    <ul className="list-disc pl-4 font-mono text-[11px] text-muted-foreground">
                      {testResult.sample_paths.map(sample => (
                        <li key={sample} className="truncate">{sample}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : (
                <p className="text-status-error">{testResult.error ?? t("外部搜索测试失败")}</p>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
