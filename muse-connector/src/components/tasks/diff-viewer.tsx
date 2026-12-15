import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { AlertTriangle, ChevronDown, ChevronRight, FileCode2, RefreshCw } from "lucide-react";
import { useLanguage } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { TaskFileDiff } from "@/lib/use-bridge";
import { cn } from "@/lib/utils";

function renderDiffLines(patch: string) {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  return lines.map((line, idx) => {
    const isAdd = line.startsWith("+") && !line.startsWith("+++ ");
    const isDel = line.startsWith("-") && !line.startsWith("--- ");
    const isHunk = line.startsWith("@@");
    const isHeader =
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file") ||
      line.startsWith("deleted file");

    return (
      <div
        key={idx}
        className={cn(
          "px-2.5 font-mono text-[11px] leading-5 whitespace-pre",
          isAdd && "bg-status-success/12 text-status-success",
          isDel && "bg-status-error/12 text-status-error",
          isHunk && "bg-muted/70 text-link-accent",
          isHeader && "text-muted-foreground/80",
          !isAdd && !isDel && !isHunk && !isHeader && "text-foreground/85",
        )}
      >
        {line || " "}
      </div>
    );
  });
}

export function DiffViewer({
  taskId,
  revision,
  changedFiles,
  sensitivePaths,
  outOfScopePaths,
  diffStat,
  worktreeCleaned,
}: {
  taskId: string;
  revision: number;
  changedFiles: string[];
  sensitivePaths: string[];
  outOfScopePaths: string[];
  diffStat: string;
  worktreeCleaned: boolean;
}) {
  const { t, diagnostic } = useLanguage();
  const [diffs, setDiffs] = useState<TaskFileDiff[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const reqSeqRef = useRef(0);

  const flaggedSet = new Set([...sensitivePaths, ...outOfScopePaths]);

  const loadDiffs = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    if (!isTauri() || changedFiles.length === 0 || worktreeCleaned) {
      setDiffs([]);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const items = await invoke<TaskFileDiff[]>("get_agent_task_diff", { taskId });
      if (seq !== reqSeqRef.current) return;
      setDiffs(items);
      // Auto-expand the first file when there are only a few files so review is immediate.
      if (items.length > 0 && items.length <= 3) {
        setExpanded({ [items[0].path]: true });
      } else {
        setExpanded({});
      }
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(diagnostic(err instanceof Error ? err.message : String(err)));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [taskId, changedFiles.length, worktreeCleaned, diagnostic]);

  useEffect(() => {
    setDiffs(null);
    setExpanded({});
    setError(null);
    void loadDiffs();
  }, [loadDiffs, revision]);

  if (changedFiles.length === 0) {
    return <span className="text-xs text-muted-foreground">{t("未检测到仓库文件改动")}</span>;
  }

  if (worktreeCleaned) {
    return (
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap gap-1">
          {changedFiles.map((f) => (
            <code key={f} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{f}</code>
          ))}
        </div>
        {diffStat ? (
          <pre className="max-h-36 overflow-auto rounded bg-muted/50 p-2 font-mono text-[11px] text-muted-foreground">
            {diffStat}
          </pre>
        ) : null}
        <span className="text-caption text-muted-foreground">
          {t("隔离副本已清理，仅保留变更摘要。")}
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-caption text-muted-foreground">
          <FileCode2 className="size-3.5" />
          {t("代码变更明细（共 {0} 个文件）", changedFiles.length)}
        </span>
        <div className="flex items-center gap-1.5">
          {diffs && diffs.length > 1 ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-xs text-muted-foreground"
              onClick={() => {
                const allOpen = diffs.every((d) => expanded[d.path]);
                const next: Record<string, boolean> = {};
                for (const d of diffs) next[d.path] = !allOpen;
                setExpanded(next);
              }}
            >
              {diffs.every((d) => expanded[d.path]) ? t("全部收起") : t("全部展开")}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-xs text-muted-foreground"
            disabled={loading}
            onClick={() => void loadDiffs()}
          >
            <RefreshCw className={cn("size-3", loading && "animate-spin")} />
            {t("刷新")}
          </Button>
        </div>
      </div>

      {error ? (
        <p className="text-caption text-status-error">{error}</p>
      ) : null}

      {diffs && diffs.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {diffs.map((item) => {
            const open = Boolean(expanded[item.path]);
            const flagged = flaggedSet.has(item.path);
            return (
              <div key={item.path} className="overflow-hidden rounded-md border">
                <button
                  type="button"
                  onClick={() => setExpanded((prev) => ({ ...prev, [item.path]: !prev[item.path] }))}
                  className="flex w-full items-center justify-between gap-2 bg-muted/35 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-muted/60"
                >
                  <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
                    {open ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
                    <code className="truncate font-mono text-foreground">{item.path}</code>
                    {flagged ? (
                      <Badge variant="danger" className="gap-0.5 px-1 py-0 text-[10px]">
                        <AlertTriangle className="size-2.5" />
                        {t("越界")}
                      </Badge>
                    ) : null}
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
                    {item.status === "binary" ? (
                      <Badge variant="outline" className="px-1.5 py-0 text-[10px]">{t("二进制")}</Badge>
                    ) : (
                      <>
                        {item.additions > 0 ? <span className="text-status-success">+{item.additions}</span> : null}
                        {item.deletions > 0 ? <span className="text-status-error">-{item.deletions}</span> : null}
                      </>
                    )}
                  </span>
                </button>
                {open ? (
                  <div className="border-t bg-background/60">
                    {item.status === "binary" ? (
                      <div className="px-3 py-2 text-caption text-muted-foreground">
                        {t("二进制文件，不支持文本 Diff 预览。")}
                      </div>
                    ) : item.patch ? (
                      <>
                        <div className="max-h-72 overflow-auto py-1">
                          {renderDiffLines(item.patch)}
                        </div>
                        {item.truncated ? (
                          <div className="border-t bg-muted/30 px-2.5 py-1 text-[11px] text-muted-foreground">
                            {t("文件变更较大，此处仅展示前 64 KiB 预览。")}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div className="px-3 py-2 text-caption text-muted-foreground">
                        {t("暂无可展示的行级差异。")}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : !loading && diffStat ? (
        <pre className="max-h-36 overflow-auto rounded bg-muted/50 p-2 font-mono text-[11px] text-muted-foreground">
          {diffStat}
        </pre>
      ) : null}
    </div>
  );
}
