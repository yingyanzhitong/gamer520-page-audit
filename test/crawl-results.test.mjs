import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CrawlerDatabase } from "../src/database.mjs";
import { startDashboardServer } from "../src/dashboard-server.mjs";

test("结果接口按任务保存标题快照、分类和失败原因，兼容历史记录", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gamer520-results-"));
  const dbPath = path.join(directory, "test.sqlite");
  const database = new CrawlerDatabase(dbPath);
  const timestamp = "2026-12-10T00:00:00.000Z";
  const runId = database.startRun("test", timestamp, {});
  const legacyId = database.startRun("test", timestamp, {});
  const emptyId = database.startRun("test", timestamp, {});
  const statistics = {
    listPagesSucceeded: 1, listPagesFailed: 1, discoveredCount: 5,
    detailSucceeded: 4, detailFailed: 1, detailSkipped: 0,
  };
  for (const [index, changeType] of ["new", "updated", "unchanged", null, "failed"].entries()) {
    database.recordTaskLog({
      taskType: "crawl", runId, gameId: index + 1,
      stage: "detail", action: changeType === "failed" ? "failed" : "succeeded",
      message: changeType === "failed" ? "详情页面超时" : "采集成功",
      details: { title: `当时的标题 ${index + 1}`, changeType },
      createdAt: timestamp,
    });
  }
  database.finishRun(runId, "partial", timestamp, statistics);
  database.finishRun(legacyId, "partial", timestamp, { ...statistics, detailSucceeded: 2 });
  database.finishRun(emptyId, "success", timestamp, { ...statistics, detailSucceeded: 0, detailFailed: 0, listPagesFailed: 0 });
  for (const id of [runId, legacyId]) {
    database.recordError({
      runId: id, gameId: 5, targetUrl: "https://www.gamer520.com/5.html",
      stage: "detail", attemptCount: 1, errorName: "Error", errorMessage: "详情页面超时", createdAt: timestamp,
    });
  }
  // A later title edit must not change the historical title snapshot.
  database.upsertDiscoveredGames([{
    id: 1, sourceUrl: "https://www.gamer520.com/1.html", title: "后来修改的标题",
    imageUrl: null, hotPage: 1, hotPosition: 1, hotRank: 1,
  }], timestamp);
  const dashboard = await startDashboardServer({ dashboardHost: "127.0.0.1", dashboardPort: 0, dbPath }, () => ({}));
  t.after(async () => {
    await dashboard.close();
    database.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${dashboard.address.port}`;
  const fetchResult = (id) => fetch(`${base}/api/runs/crawl/${id}/results`).then((response) => response.json());
  const result = await fetchResult(runId);
  assert.deepEqual(result.summary, { added: 1, updated: 1, unchanged: 1, failed: 1, unclassified: 1 });
  assert.equal(result.items.length, 5);
  assert.equal(result.items[0].title, "当时的标题 1");
  assert.equal(result.items[4].message, "详情页面超时");
  assert.equal(result.missingDetails, 0);
  assert.equal(result.listPagesFailed, 1);
  const runs = await fetch(`${base}/api/runs`).then((response) => response.json());
  assert.deepEqual(runs.find((run) => run.id === runId).results, result.summary);
  const legacy = await fetchResult(legacyId);
  assert.equal(legacy.summary.unclassified, 2);
  assert.equal(legacy.summary.added, 0);
  assert.equal(legacy.summary.updated, 0);
  assert.equal(legacy.items.length, 1);
  assert.equal(legacy.items[0].result, "failed");
  assert.equal(legacy.missingDetails, 2);
  assert.deepEqual((await fetchResult(emptyId)).items, []);
  assert.equal((await fetch(`${base}/api/runs/crawl/9999/results`)).status, 404);
});
