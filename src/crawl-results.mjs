export function crawlResultSummary(database, run) {
  const counts = database.prepare(`
    SELECT json_extract(detail_json, '$.changeType') AS change_type, COUNT(*) AS count
    FROM task_operation_logs
    WHERE task_type = 'crawl' AND run_id = ? AND stage = 'detail'
      AND action = 'succeeded' AND json_valid(detail_json)
    GROUP BY change_type
  `).all(run.id);
  const count = (type) => counts.find((row) => row.change_type === type)?.count ?? 0;
  const added = count("new");
  const updated = count("updated");
  const unchanged = count("unchanged");
  return {
    added,
    updated,
    unchanged,
    failed: run.detail_failed,
    unclassified: Math.max(0, run.detail_succeeded - added - updated - unchanged),
  };
}

export function crawlResults(database, run) {
  const summary = crawlResultSummary(database, run);
  const items = database.prepare(`
    SELECT id, game_id, action, message, detail_json, created_at
    FROM task_operation_logs
    WHERE task_type = 'crawl' AND run_id = ? AND stage = 'detail'
      AND action IN ('succeeded', 'failed')
    ORDER BY id
  `).all(run.id).map((row) => {
    const details = JSON.parse(row.detail_json ?? "{}") ?? {};
    return {
      id: `log-${row.id}`,
      gameId: row.game_id,
      title: details.title || `游戏 ${row.game_id}`,
      result: row.action === "failed" ? "failed"
        : ({ new: "added", updated: "updated", unchanged: "unchanged" }[details.changeType] ?? "unclassified"),
      message: row.message,
      finishedAt: row.created_at,
    };
  });
  // Older runs may have error records without operation logs.
  const failedIds = new Set(items.filter((item) => item.result === "failed").map((item) => item.gameId));
  const errors = database.prepare(`
    SELECT error.id, error.game_id, game.title, error.error_message, error.created_at
    FROM crawl_errors AS error LEFT JOIN games AS game ON game.id = error.game_id
    WHERE error.run_id = ? AND error.stage = 'detail'
    ORDER BY error.id
  `).all(run.id);
  for (const error of errors) {
    if (failedIds.has(error.game_id)) continue;
    failedIds.add(error.game_id);
    items.push({
      id: `error-${error.id}`,
      gameId: error.game_id,
      title: error.title || `游戏 ${error.game_id}`,
      result: "failed",
      message: error.error_message,
      finishedAt: error.created_at,
    });
  }
  return {
    runId: run.id,
    status: run.status,
    summary,
    items,
    missingDetails: Math.max(0, run.detail_succeeded + run.detail_failed - items.length),
    listPagesFailed: run.list_pages_failed,
  };
}
