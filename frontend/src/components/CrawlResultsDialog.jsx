import { useEffect, useState } from "react";

import {
  Badge, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from "@/components/ui";
import { api } from "@/lib/api";

const groups = [
  { key: "added", label: "新增", tone: "success" },
  { key: "updated", label: "更新", tone: "info" },
  { key: "failed", label: "失败", tone: "danger" },
  { key: "unchanged", label: "未变化", tone: "neutral" },
  { key: "unclassified", label: "历史成功（未分类）", tone: "warning" },
];

export function CrawlResultsDialog({ task, onOpenChange }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    setData(null);
    setError("");
    if (!task) return;
    let cancelled = false;
    let timer;
    async function load() {
      try {
        const result = await api(`/api/runs/crawl/${task.id}/results`);
        if (cancelled) return;
        setData(result);
        setError("");
        if (result.status === "running") timer = setTimeout(load, 5000);
      } catch (err) {
        if (!cancelled) setError(err.message);
      }
    }
    void load();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [task, retry]);

  return (
    <Dialog open={Boolean(task)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader className="pr-8">
          <DialogTitle>采集任务 #{task?.id} 处理结果</DialogTitle>
          <DialogDescription>按本次采集结果展示游戏标题；未发生内容变化的成功采集单独列出。</DialogDescription>
        </DialogHeader>
        {error && (
          <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">
            {error}
            <Button variant="outline" size="sm" className="ml-3" onClick={() => setRetry((value) => value + 1)}>重试</Button>
          </div>
        )}
        {!data && !error && <p role="status" className="text-sm text-muted-foreground">正在加载处理结果…</p>}
        {data && (
          <>
            {data.missingDetails > 0 && (
              <p className="text-sm text-amber-700">历史记录中有 {data.missingDetails} 条结果未保留明细，无法还原标题或新增/更新分类。</p>
            )}
            {data.listPagesFailed > 0 && (
              <p className="text-sm text-muted-foreground">另有 {data.listPagesFailed} 个列表页读取失败，可在任务日志中查看。</p>
            )}
            {groups.filter((group) => ["added", "updated", "failed"].includes(group.key) || data.summary[group.key] > 0).map((group) => {
              const items = data.items.filter((item) => item.result === group.key);
              return (
                <section key={group.key} className="space-y-2" aria-label={group.label}>
                  <h3 className="text-sm font-semibold"><Badge tone={group.tone}>{group.label} {data.summary[group.key]}</Badge></h3>
                  {items.length ? (
                    <ul className="divide-y rounded-lg border">
                      {items.map((item) => (
                        <li key={item.id} className="px-4 py-3">
                          <p className="break-words text-sm font-medium">{item.title}</p>
                          <p className="mt-1 text-xs text-muted-foreground">游戏 #{item.gameId}</p>
                          {group.key === "failed" && <p className="mt-2 break-words text-xs text-rose-700">{item.message}</p>}
                        </li>
                      ))}
                    </ul>
                  ) : <p className="text-sm text-muted-foreground">{data.summary[group.key] > 0 ? "未保留该分类的结果明细。" : `本次没有${group.label}记录。`}</p>}
                </section>
              );
            })}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
