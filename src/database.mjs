import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import {
  DEFAULT_XIANYU_TEMPLATES,
  normalizeXianyuTemplates,
  shortenedXianyuTitle,
} from "./xianyu-templates.mjs";

function transaction(database, callback) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = callback();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function normalizeHashValue(value) {
  return typeof value === "string" ? value.trim() : (value ?? null);
}

function isHttpUrl(value) {
  try {
    const url = new URL(String(value ?? "").trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeGameTags(value) {
  let tags = value;
  if (typeof tags === "string") {
    try {
      tags = JSON.parse(tags);
    } catch {
      tags = [];
    }
  }
  if (!Array.isArray(tags)) return [];
  return [
    ...new Set(tags.map((tag) => String(tag ?? "").trim()).filter(Boolean)),
  ];
}

export function isDomesticCloudDriveDownload(download) {
  if (!isHttpUrl(download?.url)) return false;
  if (/百度|夸克|迅雷/u.test(String(download?.provider ?? ""))) return true;
  try {
    return /^(?:pan\.baidu\.com|pan\.quark\.cn|pan\.xunlei\.com)$/i.test(
      new URL(download.url).hostname,
    );
  } catch {
    return false;
  }
}

function hasCompleteGameData({
  title,
  description,
  imageUrl,
  imageAccessible = true,
  downloads = [],
}) {
  return (
    Boolean(String(title ?? "").trim()) &&
    Boolean(String(description ?? "").trim()) &&
    imageAccessible &&
    isHttpUrl(imageUrl) &&
    downloads.some(isDomesticCloudDriveDownload)
  );
}

function missingGameDataError({ imageAccessible, downloads = [] }) {
  if (!imageAccessible) return "图片链接无法访问";
  if (!downloads.some(isDomesticCloudDriveDownload)) {
    return "缺少国内网盘资源";
  }
  return "缺少图片或资源";
}

function normalizedXianyuTitle(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, "");
}

const DOMESTIC_CLOUD_DRIVE_SQL_CONDITION = `
  (
    downloads.provider LIKE '%百度%'
    OR downloads.provider LIKE '%夸克%'
    OR downloads.provider LIKE '%迅雷%'
    OR lower(trim(downloads.url)) LIKE 'http://pan.baidu.com%'
    OR lower(trim(downloads.url)) LIKE 'https://pan.baidu.com%'
    OR lower(trim(downloads.url)) LIKE 'http://pan.quark.cn%'
    OR lower(trim(downloads.url)) LIKE 'https://pan.quark.cn%'
    OR lower(trim(downloads.url)) LIKE 'http://pan.xunlei.com%'
    OR lower(trim(downloads.url)) LIKE 'https://pan.xunlei.com%'
  )
`;

const COMPLETE_GAME_CONTENT_CONDITION = `
  games.content_hash IS NOT NULL
  AND games.title IS NOT NULL
  AND length(trim(games.title)) > 0
  AND games.description IS NOT NULL
  AND length(trim(games.description)) > 0
  AND (
    trim(games.image_url) LIKE 'http://%'
    OR trim(games.image_url) LIKE 'https://%'
  )
  AND EXISTS (
    SELECT 1
    FROM downloads
    WHERE downloads.game_id = games.id
      AND (${DOMESTIC_CLOUD_DRIVE_SQL_CONDITION})
      AND (
        trim(downloads.url) LIKE 'http://%'
        OR trim(downloads.url) LIKE 'https://%'
      )
  )
`;

export const VALID_GAME_DATA_CONDITION = `
  games.scrape_status = 'success'
  AND (${COMPLETE_GAME_CONTENT_CONDITION})
`;

export const ALL_SYNC_CANDIDATE_CONDITION = `
  publication.item_id IS NULL
  AND COALESCE(publication.status, 'pending') NOT IN ('publishing', 'unknown', 'success')
  AND COALESCE(material.status, 'pending') != 'skipped'
`;

const syncModes = new Set(["all", "pending", "updated", "selected-force"]);
const syncSorts = new Set([
  "created",
  "created-desc",
  "updated",
  "updated-desc",
  "hot",
  "hot-asc",
]);
const xianyuPublishModes = new Set(["batch", "shop-batch"]);
const xianyuShippingMethods = new Set(["free", "distance", "fixed", "none"]);

function publishOptionsError(message) {
  const error = new Error(message);
  error.statusCode = 422;
  return error;
}

function parsePublishOptions(value) {
  if (!value) return {};
  if (typeof value === "object" && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function optionalText(value, maximum, fieldName) {
  const normalized = String(value ?? "").trim();
  if (normalized.length > maximum) {
    throw publishOptionsError(`${fieldName}不能超过${maximum}个字符`);
  }
  return normalized || null;
}

function positiveOptionalNumber(value, fieldName) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw publishOptionsError(`${fieldName}必须是大于 0 的数字`);
  }
  return number;
}

function optionalPositiveInteger(value, fieldName) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw publishOptionsError(`${fieldName}必须是正整数`);
  }
  return number;
}

function normalizeXianyuPublishOptions(value, defaultStock = 999) {
  const options = parsePublishOptions(value);
  const fish = parsePublishOptions(options.fish);
  const shippingMethod = String(options.shippingMethod ?? "free").trim();
  if (!xianyuShippingMethods.has(shippingMethod)) {
    throw publishOptionsError("运费方式必须是 free、distance、fixed 或 none");
  }
  const postage = Number(options.postage ?? 0);
  if (!Number.isFinite(postage) || postage < 0 || postage > 1000) {
    throw publishOptionsError("邮费必须是 0 到 1000 之间的数字");
  }
  const quantity = Number.parseInt(fish.quantity ?? defaultStock, 10);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999999) {
    throw publishOptionsError("鱼小铺库存必须是 1 到 999999 的整数");
  }
  const specifications = Array.isArray(fish.specifications)
    ? fish.specifications
    : [];
  const skuRows = Array.isArray(fish.skuRows) ? fish.skuRows : [];
  const platformAttributes = Array.isArray(options.platformAttributes)
    ? options.platformAttributes
    : [];
  const deliveryMethod = String(options.deliveryMethod ?? "express").trim();
  if (!new Set(["express", "pickup"]).has(deliveryMethod)) {
    throw publishOptionsError("配送方式必须是 express 或 pickup");
  }
  if (specifications.length > 2) {
    throw publishOptionsError("鱼小铺最多支持 2 组规格");
  }
  if (skuRows.length > 200) {
    throw publishOptionsError("鱼小铺最多支持 200 条 SKU");
  }
  if (platformAttributes.length > 30) {
    throw publishOptionsError("平台属性最多支持 30 条");
  }
  return {
    cardId: Object.hasOwn(options, "cardId")
      ? optionalPositiveInteger(options.cardId, "绑定卡券")
      : null,
    originalPrice: positiveOptionalNumber(options.originalPrice, "原价"),
    category: optionalText(options.category ?? "虚拟商品", 100, "商品分类"),
    condition: optionalText(options.condition ?? "全新", 20, "成色") ?? "全新",
    deliveryMethod,
    shippingMethod,
    postage,
    address: optionalText(options.address, 200, "宝贝所在地"),
    addressExpectedText: optionalText(
      options.addressExpectedText,
      200,
      "所在地期望文本",
    ),
    supportPickup: Boolean(options.supportPickup),
    brand: optionalText(options.brand, 100, "品牌"),
    platformAttributes,
    fish: {
      quantity,
      specifications,
      skuRows,
    },
  };
}

function normalizeSyncMode(mode) {
  return syncModes.has(mode) ? mode : "all";
}

function normalizeSyncSort(sort) {
  return syncSorts.has(sort) ? sort : "created";
}

function schedulerSyncTasks(settings) {
  const legacyAccountIds = Array.isArray(settings.syncAccountIds)
    ? settings.syncAccountIds
    : [];
  const tasks = Array.isArray(settings.syncTasks)
    ? settings.syncTasks
    : legacyAccountIds.map((accountId) => ({
        accountId,
        enabled: settings.syncEnabled,
        cronSchedule: settings.syncCronSchedule,
        mode: settings.syncMode,
        gameIds: settings.syncGameIds,
        materialConcurrency: settings.materialConcurrency,
        publishBatchSize: settings.publishBatchSize,
        publishLimit: settings.publishLimit,
        sort: settings.syncSort,
      }));
  return tasks.map((task) => ({
    accountId: String(task.accountId ?? "").trim(),
    enabled: Boolean(task.enabled),
    cronSchedule: String(task.cronSchedule ?? "").trim(),
    mode: normalizeSyncMode(task.mode),
    gameIds: Array.isArray(task.gameIds) ? task.gameIds : [],
    materialConcurrency: Number(task.materialConcurrency ?? 4),
    publishBatchSize: Number(task.publishBatchSize ?? 20),
    publishLimit: Number(task.publishLimit ?? 0),
    sort: normalizeSyncSort(task.sort),
  }));
}

function normalizeXianyuPublishMode(mode) {
  return xianyuPublishModes.has(mode) ? mode : "batch";
}

function syncScopeConditions(mode) {
  const normalizedMode = normalizeSyncMode(mode);
  if (normalizedMode === "pending") {
    return [
      "publication.item_id IS NULL",
      "COALESCE(publication.status, 'pending') NOT IN ('failed', 'publishing', 'unknown', 'success')",
    ];
  }
  if (normalizedMode === "updated") {
    return [
      "games.last_change_type IN ('new', 'updated')",
      "COALESCE(publication.status, 'pending') NOT IN ('publishing', 'unknown')",
    ];
  }
  if (normalizedMode === "selected-force") {
    return ["1 = 1"];
  }
  return [
    "publication.item_id IS NULL",
    "COALESCE(publication.status, 'pending') NOT IN ('publishing', 'unknown', 'success')",
  ];
}

export function computeGameContentHash(game, downloads = []) {
  const canonicalDownloads = downloads
    .map((download) => ({
      provider: normalizeHashValue(download.provider),
      url: normalizeHashValue(download.url),
      password: normalizeHashValue(download.password),
      extractionCode: normalizeHashValue(
        download.extractionCode ?? download.extraction_code,
      ),
      qrImageUrl: normalizeHashValue(
        download.qrImageUrl ?? download.qr_image_url,
      ),
      decodeMethod: normalizeHashValue(
        download.qrDecodeMethod ??
          download.decodeMethod ??
          download.decode_method,
      ),
    }))
    .sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );

  const canonical = {
    title: normalizeHashValue(game.title),
    description: normalizeHashValue(
      game.description ?? game.gameDescription,
    ),
    imageUrl: normalizeHashValue(
      game.imageUrl ?? game.image ?? game.image_url,
    ),
    resourceCode: normalizeHashValue(
      game.resourceCode ?? game.resource_code,
    ),
    detailPageUrl: normalizeHashValue(
      game.detailPageUrl ?? game.detail_page_url,
    ),
    archivePassword: normalizeHashValue(
      game.archivePassword ?? game.archive_password,
    ),
    downloads: canonicalDownloads,
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex");
}

export class CrawlerDatabase {
  constructor(databasePath) {
    fs.mkdirSync(path.dirname(path.resolve(databasePath)), {
      recursive: true,
    });
    this.database = new DatabaseSync(databasePath);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS games (
        id INTEGER PRIMARY KEY,
        source_url TEXT NOT NULL UNIQUE,
        title TEXT,
        description TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        image_url TEXT,
        resource_code TEXT,
        detail_page_url TEXT,
        archive_password TEXT,
        hot_page INTEGER,
        hot_position INTEGER,
        hot_rank INTEGER,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        last_scraped_at TEXT,
        last_attempt_at TEXT,
        source_updated_at TEXT,
        sale_price REAL,
        scrape_status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        content_hash TEXT,
        last_change_type TEXT,
        last_changed_at TEXT,
        xianyu_item_id TEXT,
        xianyu_item_url TEXT,
        xianyu_account_id TEXT,
        xianyu_published_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS games_hot_rank_idx
      ON games(hot_rank);

      CREATE INDEX IF NOT EXISTS games_last_seen_at_idx
      ON games(last_seen_at);

      CREATE TABLE IF NOT EXISTS downloads (
        game_id INTEGER NOT NULL,
        provider TEXT NOT NULL,
        url TEXT NOT NULL,
        password TEXT,
        extraction_code TEXT,
        qr_image_url TEXT,
        decode_method TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (game_id, provider, url),
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS crawl_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trigger_type TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,
        list_pages_succeeded INTEGER NOT NULL DEFAULT 0,
        list_pages_failed INTEGER NOT NULL DEFAULT 0,
        discovered_count INTEGER NOT NULL DEFAULT 0,
        detail_succeeded INTEGER NOT NULL DEFAULT 0,
        detail_failed INTEGER NOT NULL DEFAULT 0,
        detail_skipped INTEGER NOT NULL DEFAULT 0,
        error_summary TEXT,
        config_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS crawl_errors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        game_id INTEGER,
        target_url TEXT NOT NULL,
        stage TEXT NOT NULL,
        attempt_count INTEGER NOT NULL,
        error_name TEXT NOT NULL,
        error_message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES crawl_runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS xianyu_sync_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_id TEXT,
        default_price REAL NOT NULL DEFAULT 1,
        default_stock INTEGER NOT NULL DEFAULT 999,
        publish_mode TEXT NOT NULL DEFAULT 'batch',
        title_template TEXT,
        description_template TEXT,
        image_template TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS xianyu_account_settings (
        account_id TEXT PRIMARY KEY,
        default_price REAL NOT NULL DEFAULT 1,
        default_stock INTEGER NOT NULL DEFAULT 999,
        publish_mode TEXT NOT NULL DEFAULT 'batch',
        title_template TEXT,
        description_template TEXT,
        image_template TEXT,
        publish_options TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scheduler_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cron_timezone TEXT NOT NULL,
        crawl_cron_schedule TEXT NOT NULL,
        crawl_enabled INTEGER NOT NULL DEFAULT 1,
        sync_cron_schedule TEXT NOT NULL,
        sync_enabled INTEGER NOT NULL DEFAULT 1,
        sync_mode TEXT NOT NULL DEFAULT 'all',
        sync_game_ids TEXT NOT NULL DEFAULT '[]',
        sync_account_ids TEXT NOT NULL DEFAULT '[]',
        sync_tasks TEXT NOT NULL DEFAULT '[]',
        crawl_concurrency INTEGER NOT NULL DEFAULT 3,
        material_concurrency INTEGER NOT NULL DEFAULT 4,
        publish_batch_size INTEGER NOT NULL DEFAULT 20,
        sync_publish_limit INTEGER NOT NULL DEFAULT 0,
        sync_sort TEXT NOT NULL DEFAULT 'created',
        publish_concurrency INTEGER NOT NULL DEFAULT 4,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS xianyu_material_sync (
        game_id INTEGER PRIMARY KEY,
        material_id INTEGER,
        synced_content_hash TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        last_synced_at TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS xianyu_account_material_sync (
        game_id INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        material_id INTEGER,
        synced_content_hash TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        last_synced_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (game_id, account_id),
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS xianyu_account_material_sync_account_status_idx
      ON xianyu_account_material_sync(account_id, status);

      CREATE TABLE IF NOT EXISTS xianyu_publications (
        game_id INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        material_id INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        batch_id TEXT,
        item_id TEXT,
        item_url TEXT,
        last_error TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        published_at TEXT,
        card_id INTEGER,
        card_bind_status TEXT NOT NULL DEFAULT 'pending',
        card_bind_error TEXT,
        card_bound_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (game_id, account_id),
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS xianyu_publications_account_status_idx
      ON xianyu_publications(account_id, status);

      CREATE TABLE IF NOT EXISTS xianyu_item_history (
        item_id TEXT NOT NULL,
        game_id INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (item_id, game_id, account_id),
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS xianyu_sync_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trigger_type TEXT NOT NULL,
        account_id TEXT,
        sync_mode TEXT NOT NULL DEFAULT 'all',
        requested_limit INTEGER NOT NULL,
        status TEXT NOT NULL,
        selected_count INTEGER NOT NULL DEFAULT 0,
        material_created INTEGER NOT NULL DEFAULT 0,
        material_updated INTEGER NOT NULL DEFAULT 0,
        material_unchanged INTEGER NOT NULL DEFAULT 0,
        material_skipped INTEGER NOT NULL DEFAULT 0,
        material_failed INTEGER NOT NULL DEFAULT 0,
        material_processed_count INTEGER NOT NULL DEFAULT 0,
        publish_selected_count INTEGER NOT NULL DEFAULT 0,
        publish_processed_count INTEGER NOT NULL DEFAULT 0,
        publish_submitted INTEGER NOT NULL DEFAULT 0,
        publish_success INTEGER NOT NULL DEFAULT 0,
        publish_failed INTEGER NOT NULL DEFAULT 0,
        card_bound INTEGER NOT NULL DEFAULT 0,
        card_bind_failed INTEGER NOT NULL DEFAULT 0,
        batch_count INTEGER NOT NULL DEFAULT 0,
        batch_id TEXT,
        processed_count INTEGER NOT NULL DEFAULT 0,
        current_game_id INTEGER,
        current_title TEXT,
        error_summary TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS task_operation_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_type TEXT NOT NULL
          CHECK (task_type IN ('crawl', 'sync')),
        run_id INTEGER NOT NULL,
        game_id INTEGER,
        level TEXT NOT NULL DEFAULT 'info'
          CHECK (level IN ('info', 'success', 'warning', 'error')),
        stage TEXT NOT NULL,
        action TEXT NOT NULL,
        message TEXT NOT NULL,
        detail_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS task_operation_logs_task_idx
      ON task_operation_logs(task_type, run_id, id);

      CREATE TABLE IF NOT EXISTS service_credentials (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        xianyu_api_key TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS download_api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        api_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
    `);

    this.#migrateSchema();
    this.#backfillContentHashes();
    this.#backfillMissingGameStatuses();
    this.#backfillXianyuItemIds();
    this.#backfillSyncRunProgress();
    if (this.queryOne("PRAGMA user_version").user_version < 23) {
      this.#backfillXianyuItemHistory(databasePath);
    }
    this.database.exec("PRAGMA user_version = 23;");
  }

  #migrateSchema() {
    const gameColumns = new Set(
      this.database
        .prepare("PRAGMA table_info(games)")
        .all()
        .map((column) => column.name),
    );
    const additions = [
      ["content_hash", "TEXT"],
      ["last_change_type", "TEXT"],
      ["last_changed_at", "TEXT"],
      ["source_updated_at", "TEXT"],
      ["sale_price", "REAL"],
      ["tags", "TEXT NOT NULL DEFAULT '[]'"],
      ["xianyu_item_id", "TEXT"],
      ["xianyu_item_url", "TEXT"],
      ["xianyu_account_id", "TEXT"],
      ["xianyu_published_at", "TEXT"],
    ];
    for (const [name, definition] of additions) {
      if (!gameColumns.has(name)) {
        this.database.exec(`ALTER TABLE games ADD COLUMN ${name} ${definition}`);
      }
    }

    const syncRunColumns = new Set(
      this.database
        .prepare("PRAGMA table_info(xianyu_sync_runs)")
        .all()
        .map((column) => column.name),
    );
    const syncRunAdditions = [
      ["material_skipped", "INTEGER NOT NULL DEFAULT 0"],
      ["material_failed", "INTEGER NOT NULL DEFAULT 0"],
      ["material_processed_count", "INTEGER NOT NULL DEFAULT 0"],
      ["publish_selected_count", "INTEGER NOT NULL DEFAULT 0"],
      ["publish_processed_count", "INTEGER NOT NULL DEFAULT 0"],
      ["batch_count", "INTEGER NOT NULL DEFAULT 0"],
      ["sync_mode", "TEXT NOT NULL DEFAULT 'all'"],
      ["processed_count", "INTEGER NOT NULL DEFAULT 0"],
      ["current_game_id", "INTEGER"],
      ["current_title", "TEXT"],
      ["card_bound", "INTEGER NOT NULL DEFAULT 0"],
      ["card_bind_failed", "INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [name, definition] of syncRunAdditions) {
      if (!syncRunColumns.has(name)) {
        this.database.exec(
          `ALTER TABLE xianyu_sync_runs ADD COLUMN ${name} ${definition}`,
        );
      }
    }

    const xianyuSettingsColumns = new Set(
      this.database
        .prepare("PRAGMA table_info(xianyu_sync_settings)")
        .all()
        .map((column) => column.name),
    );
    if (!xianyuSettingsColumns.has("default_price")) {
      this.database.exec(
        "ALTER TABLE xianyu_sync_settings ADD COLUMN default_price REAL NOT NULL DEFAULT 1",
      );
    }
    if (!xianyuSettingsColumns.has("default_stock")) {
      this.database.exec(
        "ALTER TABLE xianyu_sync_settings ADD COLUMN default_stock INTEGER NOT NULL DEFAULT 999",
      );
    }
    if (!xianyuSettingsColumns.has("publish_mode")) {
      this.database.exec(
        "ALTER TABLE xianyu_sync_settings ADD COLUMN publish_mode TEXT NOT NULL DEFAULT 'batch'",
      );
    }
    const xianyuTemplateAdditions = [
      ["title_template", "TEXT"],
      ["description_template", "TEXT"],
      ["image_template", "TEXT"],
    ];
    for (const [name, definition] of xianyuTemplateAdditions) {
      if (!xianyuSettingsColumns.has(name)) {
        this.database.exec(
          `ALTER TABLE xianyu_sync_settings ADD COLUMN ${name} ${definition}`,
        );
      }
    }
    const xianyuAccountSettingsColumns = new Set(
      this.database
        .prepare("PRAGMA table_info(xianyu_account_settings)")
        .all()
        .map((column) => column.name),
    );
    if (!xianyuAccountSettingsColumns.has("publish_options")) {
      this.database.exec(
        "ALTER TABLE xianyu_account_settings ADD COLUMN publish_options TEXT NOT NULL DEFAULT '{}'",
      );
    }
    this.database.exec(`
      INSERT OR IGNORE INTO xianyu_account_settings (
        account_id,
        default_price,
        default_stock,
        publish_mode,
        title_template,
        description_template,
        image_template,
        updated_at
      )
      SELECT
        account_id,
        default_price,
        default_stock,
        publish_mode,
        title_template,
        description_template,
        image_template,
        updated_at
      FROM xianyu_sync_settings
      WHERE account_id IS NOT NULL AND length(trim(account_id)) > 0
    `);

    const schedulerColumns = new Set(
      this.database
        .prepare("PRAGMA table_info(scheduler_settings)")
        .all()
        .map((column) => column.name),
    );
    if (!schedulerColumns.has("sync_mode")) {
      this.database.exec(
        "ALTER TABLE scheduler_settings ADD COLUMN sync_mode TEXT NOT NULL DEFAULT 'all'",
      );
    }
    if (!schedulerColumns.has("sync_game_ids")) {
      this.database.exec(
        "ALTER TABLE scheduler_settings ADD COLUMN sync_game_ids TEXT NOT NULL DEFAULT '[]'",
      );
    }
    if (!schedulerColumns.has("sync_account_ids")) {
      this.database.exec(
        "ALTER TABLE scheduler_settings ADD COLUMN sync_account_ids TEXT NOT NULL DEFAULT '[]'",
      );
      this.database.exec(`
        UPDATE scheduler_settings
        SET sync_account_ids = COALESCE(
          (
            SELECT json_array(account_id)
            FROM xianyu_sync_settings
            WHERE id = 1
              AND account_id IS NOT NULL
              AND length(trim(account_id)) > 0
          ),
          '[]'
        )
      `);
    }
    const schedulerConcurrencyAdditions = [
      ["crawl_concurrency", "INTEGER NOT NULL DEFAULT 3"],
      ["crawl_sort", "TEXT NOT NULL DEFAULT 'hot'"],
      ["material_concurrency", "INTEGER NOT NULL DEFAULT 4"],
      ["publish_batch_size", "INTEGER NOT NULL DEFAULT 20"],
      ["sync_publish_limit", "INTEGER NOT NULL DEFAULT 0"],
      ["sync_sort", "TEXT NOT NULL DEFAULT 'created'"],
      ["publish_concurrency", "INTEGER NOT NULL DEFAULT 4"],
    ];
    for (const [name, definition] of schedulerConcurrencyAdditions) {
      if (!schedulerColumns.has(name)) {
        this.database.exec(
          `ALTER TABLE scheduler_settings ADD COLUMN ${name} ${definition}`,
        );
      }
    }
    if (!schedulerColumns.has("sync_tasks")) {
      this.database.exec(
        "ALTER TABLE scheduler_settings ADD COLUMN sync_tasks TEXT NOT NULL DEFAULT '[]'",
      );
      const legacy = this.database
        .prepare("SELECT * FROM scheduler_settings WHERE id = 1")
        .get();
      if (legacy) {
        let accountIds = [];
        let gameIds = [];
        try {
          accountIds = JSON.parse(legacy.sync_account_ids ?? "[]");
        } catch {
          accountIds = [];
        }
        try {
          gameIds = JSON.parse(legacy.sync_game_ids ?? "[]");
        } catch {
          gameIds = [];
        }
        const syncTasks = schedulerSyncTasks({
          syncAccountIds: Array.isArray(accountIds) ? accountIds : [],
          syncEnabled: Boolean(legacy.sync_enabled),
          syncCronSchedule: legacy.sync_cron_schedule,
          syncMode: legacy.sync_mode,
          syncGameIds: Array.isArray(gameIds) ? gameIds : [],
          materialConcurrency: legacy.material_concurrency,
          publishBatchSize: legacy.publish_batch_size,
          publishLimit: legacy.sync_publish_limit,
          syncSort: legacy.sync_sort,
        });
        this.database
          .prepare(
            "UPDATE scheduler_settings SET sync_tasks = ? WHERE id = 1",
          )
          .run(JSON.stringify(syncTasks));
      }
    }

    const publicationColumns = new Set(
      this.database
        .prepare("PRAGMA table_info(xianyu_publications)")
        .all()
        .map((column) => column.name),
    );
    const publicationAdditions = [
      ["card_id", "INTEGER"],
      ["card_bind_status", "TEXT NOT NULL DEFAULT 'pending'"],
      ["card_bind_error", "TEXT"],
      ["card_bound_at", "TEXT"],
    ];
    for (const [name, definition] of publicationAdditions) {
      if (!publicationColumns.has(name)) {
        this.database.exec(
          `ALTER TABLE xianyu_publications ADD COLUMN ${name} ${definition}`,
        );
      }
    }
  }

  #backfillXianyuItemHistory(databasePath) {
    transaction(this.database, () => {
      this.database.exec(`
        INSERT OR IGNORE INTO xianyu_item_history (
          item_id, game_id, account_id, recorded_at
        )
        SELECT trim(item_id), game_id, account_id,
          COALESCE(published_at, updated_at)
        FROM xianyu_publications
        WHERE status = 'success' AND trim(COALESCE(item_id, '')) != '';

        INSERT OR IGNORE INTO xianyu_item_history (
          item_id, game_id, account_id, recorded_at
        )
        SELECT trim(xianyu_item_id), id, COALESCE(xianyu_account_id, ''),
          COALESCE(xianyu_published_at, updated_at)
        FROM games
        WHERE trim(COALESCE(xianyu_item_id, '')) != '';

        INSERT OR IGNORE INTO xianyu_item_history (
          item_id, game_id, account_id, recorded_at
        )
        SELECT trim(json_extract(log.detail_json, '$.itemId')),
          log.game_id, run.account_id, log.created_at
        FROM task_operation_logs AS log
        JOIN xianyu_sync_runs AS run ON run.id = log.run_id
        JOIN games ON games.id = log.game_id
        WHERE log.task_type = 'sync'
          AND log.stage = 'publish' AND log.action = 'success'
          AND run.account_id IS NOT NULL
          AND CASE WHEN json_valid(log.detail_json)
            THEN json_type(log.detail_json, '$.itemId') = 'text'
              AND trim(json_extract(log.detail_json, '$.itemId')) != ''
            ELSE 0 END;
      `);
      this.#restoreXianyuItemHistoryFromBackups(databasePath);
    });
  }

  #restoreXianyuItemHistoryFromBackups(databasePath) {
    const directory = path.dirname(path.resolve(databasePath));
    const gameExists = this.database.prepare("SELECT 1 FROM games WHERE id = ?");
    const recordedAt = new Date().toISOString();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !/^gamer520-(?:before-|pre-).*\.sqlite$/u.test(entry.name)) {
        continue;
      }
      const backup = new DatabaseSync(path.join(directory, entry.name), { readOnly: true });
      try {
        const publicationColumns = new Set(
          backup.prepare("PRAGMA table_info(xianyu_publications)").all().map((row) => row.name),
        );
        const rows = [];
        if (["item_id", "game_id", "account_id", "status"].every((column) => publicationColumns.has(column))) {
          rows.push(...backup.prepare(`
            SELECT item_id, game_id, account_id FROM xianyu_publications
            WHERE status = 'success' AND trim(COALESCE(item_id, '')) != ''
          `).all());
        }
        const gameColumns = new Set(
          backup.prepare("PRAGMA table_info(games)").all().map((row) => row.name),
        );
        if (gameColumns.has("id") && gameColumns.has("xianyu_item_id")) {
          const accountColumn = gameColumns.has("xianyu_account_id")
            ? "COALESCE(xianyu_account_id, '')" : "''";
          rows.push(...backup.prepare(`
            SELECT xianyu_item_id AS item_id, id AS game_id,
              ${accountColumn} AS account_id
            FROM games WHERE trim(COALESCE(xianyu_item_id, '')) != ''
          `).all());
        }
        for (const row of rows) {
          if (!gameExists.get(row.game_id)) continue;
          this.#recordXianyuItemHistory(
            row.game_id, row.account_id ?? "", row.item_id, recordedAt,
          );
        }
      } finally {
        backup.close();
      }
    }
  }

  #recordXianyuItemHistory(gameId, accountId, itemId, recordedAt) {
    return this.database.prepare(`
      INSERT OR IGNORE INTO xianyu_item_history (
        item_id, game_id, account_id, recorded_at
      ) VALUES (?, ?, ?, ?)
    `).run(String(itemId).trim(), gameId, accountId, recordedAt).changes;
  }

  restorePublishedItemHistory(materials, logs, recordedAt) {
    const byMaterialId = new Map(materials
      .filter((material) => material.source_type === "gamer520")
      .map((material) => [Number(material.id), material]));
    const gameExists = this.database.prepare("SELECT 1 FROM games WHERE id = ?");
    let matchedCount = 0;
    let restoredCount = 0;
    transaction(this.database, () => {
      for (const log of logs) {
        if (log.status !== "success" || !String(log.item_id ?? "").trim()) continue;
        const material = byMaterialId.get(Number(log.material_id));
        const source = String(material?.source_item_id ?? "").match(/^(?:(.+):)?(\d+)$/u);
        const accountId = String(log.account_id ?? "").trim();
        if (!source || !accountId || (source[1] && source[1] !== accountId)) continue;
        const gameId = Number(source[2]);
        if (!Number.isSafeInteger(gameId) || !gameExists.get(gameId)) continue;
        matchedCount += 1;
        restoredCount += this.#recordXianyuItemHistory(
          gameId, accountId, log.item_id, recordedAt,
        );
      }
    });
    return { matchedCount, restoredCount };
  }

  #backfillSyncRunProgress() {
    this.database.exec(`
      UPDATE xianyu_sync_runs
      SET processed_count = selected_count
      WHERE finished_at IS NOT NULL
        AND processed_count = 0
        AND status IN ('success', 'partial');

      UPDATE xianyu_sync_runs
      SET material_processed_count =
        material_created +
        material_updated +
        material_unchanged +
        material_skipped +
        material_failed
      WHERE material_processed_count = 0;

      UPDATE xianyu_sync_runs
      SET publish_selected_count = publish_submitted
      WHERE publish_selected_count = 0;

      UPDATE xianyu_sync_runs
      SET publish_processed_count = publish_success + publish_failed
      WHERE publish_processed_count = 0;
    `);
  }

  #backfillMissingGameStatuses() {
    this.database.exec(`
      UPDATE games
      SET scrape_status = 'missing',
          last_error = CASE
            WHEN NOT EXISTS (
              SELECT 1
              FROM downloads
              WHERE downloads.game_id = games.id
                AND (${DOMESTIC_CLOUD_DRIVE_SQL_CONDITION})
                AND (
                  trim(downloads.url) LIKE 'http://%'
                  OR trim(downloads.url) LIKE 'https://%'
                )
            ) THEN '缺少国内网盘资源'
            ELSE COALESCE(NULLIF(last_error, ''), '缺少图片或资源')
          END
      WHERE scrape_status = 'success'
        AND NOT (${COMPLETE_GAME_CONTENT_CONDITION});
    `);
  }

  #backfillContentHashes() {
    const rows = this.database
      .prepare(
        `SELECT *
         FROM games
         WHERE content_hash IS NULL`,
      )
      .all();
    if (rows.length === 0) return;

    const downloadStatement = this.database.prepare(
      "SELECT * FROM downloads WHERE game_id = ? ORDER BY provider, url",
    );
    const updateStatement = this.database.prepare(`
      UPDATE games
      SET content_hash = ?,
          last_change_type = COALESCE(last_change_type, 'new'),
          last_changed_at = COALESCE(last_changed_at, last_scraped_at, updated_at)
      WHERE id = ?
    `);
    const now = new Date().toISOString();
    const ensureMaterialStatement = this.database.prepare(`
      INSERT INTO xianyu_material_sync (
        game_id, status, updated_at
      ) VALUES (?, 'pending', ?)
      ON CONFLICT(game_id) DO NOTHING
    `);

    transaction(this.database, () => {
      for (const row of rows) {
        const downloads = downloadStatement.all(row.id);
        updateStatement.run(computeGameContentHash(row, downloads), row.id);
        if (downloads.length > 0) {
          ensureMaterialStatement.run(row.id, now);
        }
      }
    });
  }

  #backfillXianyuItemIds() {
    const rows = this.database
      .prepare(`
        SELECT
          publication.game_id,
          publication.account_id,
          publication.item_id,
          publication.item_url,
          publication.published_at,
          publication.updated_at
        FROM xianyu_publications AS publication
        JOIN games ON games.id = publication.game_id
        WHERE publication.status = 'success'
          AND publication.item_id IS NOT NULL
          AND games.xianyu_item_id IS NULL
        ORDER BY
          COALESCE(publication.published_at, publication.updated_at) DESC
      `)
      .all();
    if (rows.length === 0) return;

    const update = this.database.prepare(`
      UPDATE games
      SET xianyu_item_id = ?,
          xianyu_item_url = ?,
          xianyu_account_id = ?,
          xianyu_published_at = ?
      WHERE id = ? AND xianyu_item_id IS NULL
    `);
    transaction(this.database, () => {
      for (const row of rows) {
        update.run(
          row.item_id,
          row.item_url,
          row.account_id,
          row.published_at ?? row.updated_at,
          row.game_id,
        );
      }
    });
  }

  close() {
    this.database.close();
  }

  markInterruptedRuns(timestamp) {
    this.database
      .prepare(`
        UPDATE crawl_runs
        SET status = 'interrupted',
            finished_at = COALESCE(finished_at, ?),
            error_summary = COALESCE(error_summary, '进程在任务完成前退出')
        WHERE status = 'running'
      `)
      .run(timestamp);
    this.database
      .prepare(`
        UPDATE xianyu_sync_runs
        SET status = 'interrupted',
            finished_at = COALESCE(finished_at, ?),
            error_summary = COALESCE(error_summary, '进程在同步完成前退出')
        WHERE status IN ('running', 'publishing')
      `)
      .run(timestamp);
  }

  startRun(triggerType, startedAt, publicConfig) {
    const result = this.database
      .prepare(`
        INSERT INTO crawl_runs (
          trigger_type,
          started_at,
          status,
          config_json
        ) VALUES (?, ?, 'running', ?)
      `)
      .run(triggerType, startedAt, JSON.stringify(publicConfig));
    return Number(result.lastInsertRowid);
  }

  updateRunProgress(runId, statistics) {
    this.database
      .prepare(`
        UPDATE crawl_runs
        SET list_pages_succeeded = ?,
            list_pages_failed = ?,
            discovered_count = ?,
            detail_succeeded = ?,
            detail_failed = ?,
            detail_skipped = ?
        WHERE id = ?
      `)
      .run(
        statistics.listPagesSucceeded,
        statistics.listPagesFailed,
        statistics.discoveredCount,
        statistics.detailSucceeded,
        statistics.detailFailed,
        statistics.detailSkipped,
        runId,
      );
  }

  finishRun(runId, status, finishedAt, statistics, errorSummary = null) {
    this.database
      .prepare(`
        UPDATE crawl_runs
        SET finished_at = ?,
            status = ?,
            list_pages_succeeded = ?,
            list_pages_failed = ?,
            discovered_count = ?,
            detail_succeeded = ?,
            detail_failed = ?,
            detail_skipped = ?,
            error_summary = ?
        WHERE id = ?
      `)
      .run(
        finishedAt,
        status,
        statistics.listPagesSucceeded,
        statistics.listPagesFailed,
        statistics.discoveredCount,
        statistics.detailSucceeded,
        statistics.detailFailed,
        statistics.detailSkipped,
        errorSummary,
        runId,
      );
  }

  recordError({
    runId,
    gameId = null,
    targetUrl,
    stage,
    attemptCount,
    errorName,
    errorMessage,
    createdAt,
  }) {
    this.database
      .prepare(`
        INSERT INTO crawl_errors (
          run_id,
          game_id,
          target_url,
          stage,
          attempt_count,
          error_name,
          error_message,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        runId,
        gameId,
        targetUrl,
        stage,
        attemptCount,
        errorName,
        errorMessage.slice(0, 4_000),
        createdAt,
      );
  }

  recordTaskLog({
    taskType,
    runId,
    gameId = null,
    level = "info",
    stage,
    action,
    message,
    details = null,
    createdAt,
  }) {
    this.database
      .prepare(`
        INSERT INTO task_operation_logs (
          task_type,
          run_id,
          game_id,
          level,
          stage,
          action,
          message,
          detail_json,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        taskType,
        runId,
        gameId,
        level,
        String(stage).slice(0, 100),
        String(action).slice(0, 100),
        String(message).slice(0, 4_000),
        details == null ? null : JSON.stringify(details),
        createdAt,
      );
  }

  listTaskOperationLogs({
    taskType,
    runId,
    afterId = 0,
    limit = 500,
  }) {
    return this.database
      .prepare(`
        SELECT *
        FROM task_operation_logs
        WHERE task_type = ?
          AND run_id = ?
          AND id > ?
        ORDER BY id ASC
        LIMIT ?
      `)
      .all(taskType, runId, afterId, limit);
  }

  getXianyuApiKey(fallback = "") {
    const row = this.database
      .prepare(
        "SELECT xianyu_api_key FROM service_credentials WHERE id = 1",
      )
      .get();
    return String(row?.xianyu_api_key ?? fallback ?? "").trim();
  }

  setXianyuApiKey(apiKey, updatedAt) {
    this.database
      .prepare(`
        INSERT INTO service_credentials (
          id,
          xianyu_api_key,
          updated_at
        ) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          xianyu_api_key = excluded.xianyu_api_key,
          updated_at = excluded.updated_at
      `)
      .run(apiKey, updatedAt);
  }

  ensureDownloadApiKey({ id, name, apiKey, createdAt }) {
    this.database
      .prepare(`
        INSERT OR IGNORE INTO download_api_keys (
          id,
          name,
          api_key,
          created_at
        ) VALUES (?, ?, ?, ?)
      `)
      .run(id, name, apiKey, createdAt);
  }

  addDownloadApiKey({ id, name, apiKey, createdAt }) {
    this.database
      .prepare(`
        INSERT INTO download_api_keys (
          id,
          name,
          api_key,
          created_at
        ) VALUES (?, ?, ?, ?)
      `)
      .run(id, name, apiKey, createdAt);
  }

  listDownloadApiKeys() {
    return this.database
      .prepare(`
        SELECT id, name, api_key, created_at
        FROM download_api_keys
        ORDER BY created_at ASC, id ASC
      `)
      .all();
  }

  deleteDownloadApiKey(id) {
    return (
      this.database
        .prepare("DELETE FROM download_api_keys WHERE id = ?")
        .run(id).changes > 0
    );
  }

  upsertDiscoveredGames(games, seenAt, { updateHotRanks = true } = {}) {
    const statement = this.database.prepare(`
      INSERT INTO games (
        id,
        source_url,
        title,
        tags,
        image_url,
        hot_page,
        hot_position,
        hot_rank,
        first_seen_at,
        last_seen_at,
        scrape_status,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      ON CONFLICT(id) DO UPDATE SET
        source_url = excluded.source_url,
        title = CASE
          WHEN games.last_scraped_at IS NULL
          THEN COALESCE(excluded.title, games.title)
          ELSE games.title
        END,
        tags = excluded.tags,
        image_url = CASE
          WHEN games.last_scraped_at IS NULL
          THEN COALESCE(excluded.image_url, games.image_url)
          ELSE games.image_url
        END,
        hot_page = CASE WHEN ? THEN excluded.hot_page ELSE games.hot_page END,
        hot_position = CASE WHEN ? THEN excluded.hot_position ELSE games.hot_position END,
        hot_rank = CASE WHEN ? THEN excluded.hot_rank ELSE games.hot_rank END,
        last_seen_at = excluded.last_seen_at,
        scrape_status = CASE
          WHEN games.scrape_status = 'violation' THEN 'violation'
          ELSE 'pending'
        END,
        updated_at = excluded.updated_at
    `);

    transaction(this.database, () => {
      for (const game of games) {
        statement.run(
          game.id,
          game.sourceUrl,
          game.title,
          JSON.stringify(normalizeGameTags(game.tags)),
          game.imageUrl,
          updateHotRanks ? game.hotPage : null,
          updateHotRanks ? game.hotPosition : null,
          updateHotRanks ? game.hotRank : null,
          seenAt,
          seenAt,
          seenAt,
          Number(updateHotRanks),
          Number(updateHotRanks),
          Number(updateHotRanks),
        );
      }
    });
  }

  clearStaleHotRanks(seenAt) {
    return this.database
      .prepare(`
        UPDATE games
        SET hot_page = NULL,
            hot_position = NULL,
            hot_rank = NULL
        WHERE hot_rank IS NOT NULL
          AND (last_seen_at IS NULL OR last_seen_at < ?)
      `)
      .run(seenAt).changes;
  }

  markGameAttempt(gameId, attemptedAt) {
    this.database
      .prepare(`
        UPDATE games
        SET last_attempt_at = ?,
            scrape_status = CASE
              WHEN scrape_status = 'violation' THEN 'violation'
              ELSE 'running'
            END,
            updated_at = ?
        WHERE id = ?
      `)
      .run(attemptedAt, attemptedAt, gameId);
  }

  getGameRefreshState(gameId) {
    return this.database
      .prepare(`
        SELECT
          title,
          description,
          image_url,
          archive_password,
          source_updated_at,
          last_scraped_at,
          scrape_status,
          (SELECT COUNT(*) FROM downloads WHERE game_id = games.id) AS download_count
        FROM games
        WHERE id = ?
      `)
      .get(gameId);
  }

  saveGameUnchanged(
    gameId,
    sourceUpdatedAt,
    checkedAt,
    imageAccessible = true,
  ) {
    const game = this.database
      .prepare(`
        SELECT title, description, image_url, scrape_status, last_error
        FROM games
        WHERE id = ?
      `)
      .get(gameId);
    const downloads = this.database
      .prepare("SELECT provider, url FROM downloads WHERE game_id = ?")
      .all(gameId);
    const complete = hasCompleteGameData({
      title: game?.title,
      description: game?.description,
      imageUrl: game?.image_url,
      imageAccessible,
      downloads,
    });
    this.database
      .prepare(`
        UPDATE games
        SET source_updated_at = ?,
            last_attempt_at = ?,
            scrape_status = ?,
            last_error = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        sourceUpdatedAt,
        checkedAt,
        game?.scrape_status === "violation"
          ? "violation"
          : complete
            ? "success"
            : "missing",
        game?.scrape_status === "violation"
          ? game.last_error
          : complete
            ? null
            : missingGameDataError({ imageAccessible, downloads }),
        checkedAt,
        gameId,
      );
  }

  markGameImageMissing(gameId, checkedAt) {
    this.database
      .prepare(`
        UPDATE games
        SET last_attempt_at = ?,
            scrape_status = CASE
              WHEN scrape_status = 'violation' THEN 'violation'
              ELSE 'missing'
            END,
            last_error = CASE
              WHEN scrape_status = 'violation' THEN last_error
              ELSE '图片链接无法访问'
            END,
            updated_at = ?
        WHERE id = ?
      `)
      .run(checkedAt, checkedAt, gameId);
  }

  saveGameSuccess(game, result, savedAt) {
    return transaction(this.database, () => {
      const previous = this.database
        .prepare("SELECT * FROM games WHERE id = ?")
        .get(game.id);
      const previousDownloads = this.database
        .prepare(
          "SELECT * FROM downloads WHERE game_id = ? ORDER BY provider, url",
        )
        .all(game.id);
      const nextDownloads = result.resource.downloads ?? [];
      const archivePassword =
        result.resource.archivePassword?.trim() ||
        previous?.archive_password?.trim() ||
        null;
      const nextTags = normalizeGameTags(
        result.page.tags ?? game.tags ?? previous?.tags,
      );
      const imageAccessible = result.page.imageAccessible !== false;
      const complete = hasCompleteGameData({
        title: result.page.title,
        description: result.page.gameDescription,
        imageUrl: result.page.image,
        imageAccessible,
        downloads: nextDownloads,
      });
      const scrapeStatus =
        previous?.scrape_status === "violation"
          ? "violation"
          : complete
            ? "success"
            : "missing";
      const nextHash = computeGameContentHash(
        {
          title: result.page.title,
          description: result.page.gameDescription,
          imageUrl: result.page.image,
          resourceCode: result.resource.resourceCode,
          detailPageUrl: result.resource.detailPageUrl,
          archivePassword,
        },
        nextDownloads,
      );
      const previousHash = previous?.last_scraped_at
        ? (previous.content_hash ??
          computeGameContentHash(previous, previousDownloads))
        : null;
      const contentChanged = previousHash !== nextHash;
      const changeType = !previousHash
        ? "new"
        : contentChanged
          ? "updated"
          : (previous?.last_change_type ?? "unchanged");
      const changedAt = contentChanged
        ? savedAt
        : (previous?.last_changed_at ?? savedAt);

      this.database
        .prepare(`
          UPDATE games
          SET source_url = ?,
              title = ?,
              description = ?,
              tags = ?,
              image_url = ?,
              resource_code = ?,
              detail_page_url = ?,
              archive_password = ?,
              last_scraped_at = ?,
              last_attempt_at = ?,
              source_updated_at = ?,
              scrape_status = ?,
              last_error = ?,
              content_hash = ?,
              last_change_type = ?,
              last_changed_at = ?,
              updated_at = ?
          WHERE id = ?
        `)
        .run(
          result.page.url || game.sourceUrl,
          result.page.title,
          result.page.gameDescription,
          JSON.stringify(nextTags),
          result.page.image,
          result.resource.resourceCode,
          result.resource.detailPageUrl,
          archivePassword,
          savedAt,
          savedAt,
          result.page.sourceUpdatedAt ?? null,
          scrapeStatus,
          scrapeStatus === "violation"
            ? previous.last_error
            : complete
              ? null
              : missingGameDataError({
                  imageAccessible,
                  downloads: nextDownloads,
                }),
          nextHash,
          changeType,
          changedAt,
          savedAt,
          game.id,
        );

      this.database
        .prepare("DELETE FROM downloads WHERE game_id = ?")
        .run(game.id);

      const insertDownload = this.database.prepare(`
        INSERT INTO downloads (
          game_id,
          provider,
          url,
          password,
          extraction_code,
          qr_image_url,
          decode_method,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const download of nextDownloads) {
        insertDownload.run(
          game.id,
          download.provider,
          download.url,
          download.password,
          download.extractionCode,
          download.qrImageUrl,
          download.qrDecodeMethod,
          savedAt,
          savedAt,
        );
      }

      if (scrapeStatus === "success") {
        this.database
          .prepare(`
            INSERT INTO xianyu_material_sync (
              game_id,
              status,
              updated_at
            ) VALUES (?, 'pending', ?)
            ON CONFLICT(game_id) DO UPDATE SET
              status = CASE
                WHEN xianyu_material_sync.synced_content_hash IS NULL
                  OR xianyu_material_sync.synced_content_hash != ?
                THEN 'pending'
                ELSE xianyu_material_sync.status
              END,
              last_error = CASE
                WHEN xianyu_material_sync.synced_content_hash IS NULL
                  OR xianyu_material_sync.synced_content_hash != ?
                THEN NULL
                ELSE xianyu_material_sync.last_error
              END,
              updated_at = excluded.updated_at
          `)
          .run(game.id, savedAt, nextHash, nextHash);
      } else if (
        previousDownloads.length > 0 &&
        nextDownloads.length === 0
      ) {
        this.database
          .prepare(`
            INSERT INTO xianyu_material_sync (
              game_id,
              status,
              last_error,
              updated_at
            ) VALUES (?, 'failed', '下载资源已消失，未修改或下架线上闲鱼商品', ?)
            ON CONFLICT(game_id) DO UPDATE SET
              status = 'failed',
              last_error = excluded.last_error,
              updated_at = excluded.updated_at
          `)
          .run(game.id, savedAt);
      }
      return !previousHash ? "new" : contentChanged ? "updated" : "unchanged";
    });
  }

  saveGameFailure(gameId, errorMessage, attemptedAt) {
    this.database
      .prepare(`
        UPDATE games
        SET last_attempt_at = ?,
            scrape_status = CASE
              WHEN scrape_status = 'violation' THEN 'violation'
              ELSE 'failed'
            END,
            last_error = CASE
              WHEN scrape_status = 'violation' THEN last_error
              ELSE ?
            END,
            updated_at = ?
        WHERE id = ?
      `)
      .run(
        attemptedAt,
        errorMessage.slice(0, 4_000),
        attemptedAt,
        gameId,
      );
  }

  setGameViolationStatus(gameId, status, updatedAt) {
    if (status === "violation") {
      return (
        this.database
          .prepare(`
            UPDATE games
            SET scrape_status = 'violation',
                last_error = '闲鱼认定违规，已人工排除发布',
                updated_at = ?
            WHERE id = ?
          `)
          .run(updatedAt, gameId).changes > 0
      );
    }

    return (
      this.database
        .prepare(`
          UPDATE games
          SET scrape_status = 'success',
              last_error = NULL,
              updated_at = ?
          WHERE id = ?
            AND scrape_status = 'violation'
            AND (${COMPLETE_GAME_CONTENT_CONDITION})
        `)
        .run(updatedAt, gameId).changes > 0
    );
  }

  getXianyuSyncSettings(accountId = null) {
    const normalizedAccountId = String(accountId ?? "").trim();
    const globalRow = this.database
      .prepare(
        `SELECT
           account_id,
           default_price,
           default_stock,
           publish_mode,
           title_template,
           description_template,
           image_template,
           updated_at
         FROM xianyu_sync_settings
         WHERE id = 1`,
      )
      .get();
    const accountRow = normalizedAccountId
      ? this.database
          .prepare(
            `SELECT
               account_id,
               default_price,
               default_stock,
               publish_mode,
               title_template,
               description_template,
               image_template,
               publish_options,
               updated_at
             FROM xianyu_account_settings
             WHERE account_id = ?`,
          )
          .get(normalizedAccountId)
      : null;
    const row = accountRow ?? globalRow;
    const defaultStock = Number(row?.default_stock ?? 999);
    return {
      account_id: normalizedAccountId || globalRow?.account_id || null,
      default_price: Number(row?.default_price ?? 1),
      default_stock: defaultStock,
      publish_mode: normalizeXianyuPublishMode(row?.publish_mode),
      title_template:
        row?.title_template ?? DEFAULT_XIANYU_TEMPLATES.titleTemplate,
      description_template:
        row?.description_template ??
        DEFAULT_XIANYU_TEMPLATES.descriptionTemplate,
      image_template:
        row?.image_template ?? DEFAULT_XIANYU_TEMPLATES.imageTemplate,
      publish_options: normalizeXianyuPublishOptions(
        accountRow?.publish_options,
        defaultStock,
      ),
      updated_at: row?.updated_at ?? null,
    };
  }

  setXianyuSettings(
    accountId,
    defaultPrice,
    updatedAt,
    templates = null,
    defaultStock = null,
    publishMode = null,
    publishOptions = null,
  ) {
    transaction(this.database, () => {
      const resolvedAccountId =
        String(accountId ?? "").trim() ||
        this.getXianyuSyncSettings().account_id ||
        null;
      const previous = this.getXianyuSyncSettings(resolvedAccountId);
      const resolvedDefaultStock = Number(
        defaultStock ?? previous.default_stock ?? 999,
      );
      const resolvedPublishMode = normalizeXianyuPublishMode(
        publishMode ?? previous.publish_mode,
      );
      const normalizedTemplates = normalizeXianyuTemplates(
        templates ?? {
          titleTemplate: previous.title_template,
          descriptionTemplate: previous.description_template,
          imageTemplate: previous.image_template,
        },
      );
      const normalizedPublishOptions = normalizeXianyuPublishOptions(
        publishOptions ?? previous.publish_options,
        resolvedDefaultStock,
      );
      this.database
        .prepare(`
          INSERT INTO xianyu_sync_settings (
            id,
            account_id,
            default_price,
            default_stock,
            publish_mode,
            title_template,
            description_template,
            image_template,
            updated_at
          ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            account_id = excluded.account_id,
            default_price = excluded.default_price,
            default_stock = excluded.default_stock,
            publish_mode = excluded.publish_mode,
            title_template = excluded.title_template,
            description_template = excluded.description_template,
            image_template = excluded.image_template,
            updated_at = excluded.updated_at
        `)
        .run(
          resolvedAccountId,
          defaultPrice,
          resolvedDefaultStock,
          resolvedPublishMode,
          normalizedTemplates.titleTemplate,
          normalizedTemplates.descriptionTemplate,
          normalizedTemplates.imageTemplate,
          updatedAt,
        );
      if (resolvedAccountId) {
        this.database
          .prepare(`
            INSERT INTO xianyu_account_settings (
              account_id,
              default_price,
              default_stock,
              publish_mode,
              title_template,
              description_template,
              image_template,
              publish_options,
              updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(account_id) DO UPDATE SET
              default_price = excluded.default_price,
              default_stock = excluded.default_stock,
              publish_mode = excluded.publish_mode,
              title_template = excluded.title_template,
              description_template = excluded.description_template,
              image_template = excluded.image_template,
              publish_options = excluded.publish_options,
              updated_at = excluded.updated_at
          `)
          .run(
            resolvedAccountId,
            defaultPrice,
            resolvedDefaultStock,
            resolvedPublishMode,
            normalizedTemplates.titleTemplate,
            normalizedTemplates.descriptionTemplate,
            normalizedTemplates.imageTemplate,
            JSON.stringify(normalizedPublishOptions),
            updatedAt,
          );
      }
      const changed =
        Number(previous.default_price) !== Number(defaultPrice) ||
        Number(previous.default_stock) !== resolvedDefaultStock ||
        previous.title_template !== normalizedTemplates.titleTemplate ||
        previous.description_template !== normalizedTemplates.descriptionTemplate ||
        previous.image_template !== normalizedTemplates.imageTemplate ||
        JSON.stringify(previous.publish_options) !==
          JSON.stringify(normalizedPublishOptions);
      if (changed && resolvedAccountId) {
        this.database
          .prepare(`
            UPDATE xianyu_account_material_sync
            SET status = 'pending',
                updated_at = ?
            WHERE account_id = ?
          `)
          .run(updatedAt, resolvedAccountId);
      }
    });
  }

  setXianyuAccountId(accountId, updatedAt) {
    const settings = this.getXianyuSyncSettings();
    this.setXianyuSettings(
      accountId,
      Number(settings.default_price ?? 1),
      updatedAt,
      null,
      Number(settings.default_stock ?? 999),
      settings.publish_mode,
      settings.publish_options,
    );
  }

  setGameSalePrice(gameId, salePrice, updatedAt) {
    const result = this.database
      .prepare(`
        UPDATE games
        SET sale_price = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .run(salePrice, updatedAt, gameId);
    if (result.changes === 0) return false;
    this.database
      .prepare(`
        UPDATE xianyu_account_material_sync
        SET status = 'pending',
            updated_at = ?
        WHERE game_id = ?
      `)
      .run(updatedAt, gameId);
    return true;
  }

  getSchedulerSettings(defaults, updatedAt) {
    const syncTasks = schedulerSyncTasks(defaults);
    const primarySyncTask = syncTasks[0] ?? null;
    this.database
      .prepare(`
        INSERT OR IGNORE INTO scheduler_settings (
          id,
          cron_timezone,
          crawl_cron_schedule,
          crawl_enabled,
          sync_cron_schedule,
          sync_enabled,
          sync_mode,
          sync_game_ids,
          sync_account_ids,
          sync_tasks,
          crawl_concurrency,
          crawl_sort,
          material_concurrency,
          publish_batch_size,
          sync_publish_limit,
          sync_sort,
          publish_concurrency,
          updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        defaults.cronTimezone,
        defaults.crawlCronSchedule,
        defaults.crawlEnabled ? 1 : 0,
        primarySyncTask?.cronSchedule ??
          defaults.syncCronSchedule ??
          "0 */6 * * *",
        syncTasks.some((task) => task.enabled) ? 1 : 0,
        primarySyncTask?.mode ?? defaults.syncMode ?? "all",
        JSON.stringify(primarySyncTask?.gameIds ?? defaults.syncGameIds ?? []),
        JSON.stringify(syncTasks.map((task) => task.accountId)),
        JSON.stringify(syncTasks),
        defaults.crawlConcurrency ?? 3,
        defaults.crawlSort ?? "hot",
        primarySyncTask?.materialConcurrency ??
          defaults.materialConcurrency ??
          4,
        primarySyncTask?.publishBatchSize ?? defaults.publishBatchSize ?? 20,
        primarySyncTask?.publishLimit ?? defaults.publishLimit ?? 0,
        primarySyncTask?.sort ?? normalizeSyncSort(defaults.syncSort),
        defaults.publishConcurrency ?? 4,
        updatedAt,
      );
    return this.database
      .prepare("SELECT * FROM scheduler_settings WHERE id = 1")
      .get();
  }

  setSchedulerSettings(settings, updatedAt) {
    const syncTasks = schedulerSyncTasks(settings);
    const primarySyncTask = syncTasks[0] ?? null;
    this.database
      .prepare(`
        INSERT INTO scheduler_settings (
          id,
          cron_timezone,
          crawl_cron_schedule,
          crawl_enabled,
          sync_cron_schedule,
          sync_enabled,
          sync_mode,
          sync_game_ids,
          sync_account_ids,
          sync_tasks,
          crawl_concurrency,
          crawl_sort,
          material_concurrency,
          publish_batch_size,
          sync_publish_limit,
          sync_sort,
          publish_concurrency,
          updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          cron_timezone = excluded.cron_timezone,
          crawl_cron_schedule = excluded.crawl_cron_schedule,
          crawl_enabled = excluded.crawl_enabled,
          sync_cron_schedule = excluded.sync_cron_schedule,
          sync_enabled = excluded.sync_enabled,
          sync_mode = excluded.sync_mode,
          sync_game_ids = excluded.sync_game_ids,
          sync_account_ids = excluded.sync_account_ids,
          sync_tasks = excluded.sync_tasks,
          crawl_concurrency = excluded.crawl_concurrency,
          crawl_sort = excluded.crawl_sort,
          material_concurrency = excluded.material_concurrency,
          publish_batch_size = excluded.publish_batch_size,
          sync_publish_limit = excluded.sync_publish_limit,
          sync_sort = excluded.sync_sort,
          publish_concurrency = excluded.publish_concurrency,
          updated_at = excluded.updated_at
      `)
      .run(
        settings.cronTimezone,
        settings.crawlCronSchedule,
        settings.crawlEnabled ? 1 : 0,
        primarySyncTask?.cronSchedule ??
          settings.syncCronSchedule ??
          "0 */6 * * *",
        syncTasks.some((task) => task.enabled) ? 1 : 0,
        primarySyncTask?.mode ?? settings.syncMode ?? "all",
        JSON.stringify(primarySyncTask?.gameIds ?? settings.syncGameIds ?? []),
        JSON.stringify(syncTasks.map((task) => task.accountId)),
        JSON.stringify(syncTasks),
        settings.crawlConcurrency ?? 3,
        settings.crawlSort ?? "hot",
        primarySyncTask?.materialConcurrency ??
          settings.materialConcurrency ??
          4,
        primarySyncTask?.publishBatchSize ??
          settings.publishBatchSize ??
          20,
        primarySyncTask?.publishLimit ?? settings.publishLimit ?? 0,
        primarySyncTask?.sort ?? normalizeSyncSort(settings.syncSort),
        settings.publishConcurrency ?? 4,
        updatedAt,
      );
    return this.database
      .prepare("SELECT * FROM scheduler_settings WHERE id = 1")
      .get();
  }

  startSyncRun(triggerType, accountId, syncMode, requestedLimit, startedAt) {
    const result = this.database
      .prepare(`
        INSERT INTO xianyu_sync_runs (
          trigger_type,
          account_id,
          sync_mode,
          requested_limit,
          status,
          started_at
        ) VALUES (?, ?, ?, ?, 'running', ?)
      `)
      .run(triggerType, accountId, syncMode, requestedLimit, startedAt);
    return Number(result.lastInsertRowid);
  }

  updateSyncRun(runId, fields) {
    const allowed = new Set([
      "status",
      "selected_count",
      "material_created",
      "material_updated",
      "material_unchanged",
      "material_skipped",
      "material_failed",
      "material_processed_count",
      "publish_selected_count",
      "publish_processed_count",
      "publish_submitted",
      "publish_success",
      "publish_failed",
      "card_bound",
      "card_bind_failed",
      "batch_count",
      "batch_id",
      "processed_count",
      "current_game_id",
      "current_title",
      "error_summary",
      "finished_at",
    ]);
    const entries = Object.entries(fields).filter(([key]) => allowed.has(key));
    if (entries.length === 0) return;
    const assignments = entries.map(([key]) => `${key} = ?`).join(", ");
    this.database
      .prepare(`UPDATE xianyu_sync_runs SET ${assignments} WHERE id = ?`)
      .run(...entries.map(([, value]) => value), runId);
  }

  getSyncScopeProgress(accountId, mode = "all", gameIds = null) {
    const conditions = [
      VALID_GAME_DATA_CONDITION,
      ...syncScopeConditions(mode),
    ];
    const parameters = [accountId, accountId];
    const requestedGameIds = Array.isArray(gameIds)
      ? gameIds
          .map((gameId) => Number(gameId))
          .filter(Number.isInteger)
      : [];
    if (requestedGameIds.length > 0) {
      conditions.push(
        `games.id IN (${requestedGameIds.map(() => "?").join(", ")})`,
      );
      parameters.push(...requestedGameIds);
    }
    const row = this.database
      .prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(
            CASE
              WHEN material.material_id IS NOT NULL
               AND material.status IN ('synced', 'skipped')
              THEN 1
              ELSE 0
            END
          ) AS material_completed,
          SUM(
            CASE
              WHEN publication.item_id IS NOT NULL
                OR publication.status = 'success'
              THEN 1
              ELSE 0
            END
          ) AS publish_completed,
          SUM(
            CASE
              WHEN material.status = 'skipped'
               AND publication.item_id IS NULL
               AND COALESCE(publication.status, 'pending') != 'success'
              THEN 1
              ELSE 0
            END
          ) AS publish_skipped
        FROM games
        LEFT JOIN xianyu_account_material_sync AS material
          ON material.game_id = games.id
         AND material.account_id = ?
        LEFT JOIN xianyu_publications AS publication
          ON publication.game_id = games.id
         AND publication.account_id = ?
        WHERE ${conditions.join("\n          AND ")}
      `)
      .get(...parameters);
    return {
      total: Number(row.total ?? 0),
      materialCompleted: Number(row.material_completed ?? 0),
      publishCompleted: Number(row.publish_completed ?? 0),
      publishSkipped: Number(row.publish_skipped ?? 0),
    };
  }

  listCardBindingCandidates(accountId, cardId) {
    const settings = this.getXianyuSyncSettings(accountId);
    return this.database.prepare(`
      SELECT games.*, COALESCE(games.sale_price, ?, 1) AS effective_price,
        publication.item_id AS publication_item_id
      FROM games
      JOIN xianyu_publications AS publication ON publication.game_id = games.id
      WHERE publication.account_id = ?
        AND publication.status = 'success'
        AND trim(COALESCE(publication.item_id, '')) != ''
        AND (publication.card_id IS NULL OR publication.card_id != ?
          OR COALESCE(publication.card_bind_status, '') != 'success')
      ORDER BY games.id
    `).all(settings.default_price, accountId, cardId).map((row) => ({
      ...row,
      downloads: this.database.prepare(
        "SELECT * FROM downloads WHERE game_id = ? ORDER BY provider, url",
      ).all(row.id),
    }));
  }

  listSyncCandidates(accountId, limit, mode = "all", sort = "created") {
    const settings = this.getXianyuSyncSettings(accountId);
    const normalizedMode = normalizeSyncMode(mode);
    const normalizedSort = normalizeSyncSort(sort);
    const candidateConditions = [VALID_GAME_DATA_CONDITION];
    if (normalizedMode === "all") {
      candidateConditions.push(ALL_SYNC_CANDIDATE_CONDITION);
    } else {
      candidateConditions.push(...syncScopeConditions(normalizedMode));
    }
    const sortClause = {
      created: "games.first_seen_at ASC, games.id ASC",
      "created-desc": "games.first_seen_at DESC, games.id DESC",
      updated: "games.updated_at ASC, games.id ASC",
      "updated-desc": "games.updated_at DESC, games.id DESC",
      hot: `
        CASE WHEN games.hot_rank IS NULL THEN 1 ELSE 0 END,
        games.hot_rank ASC,
        games.updated_at DESC,
        games.id DESC
      `,
      "hot-asc": `
        CASE WHEN games.hot_rank IS NULL THEN 1 ELSE 0 END,
        games.hot_rank DESC,
        games.updated_at ASC,
        games.id ASC
      `,
    }[normalizedSort];
    const rows = this.database
      .prepare(`
        SELECT
          games.*,
          COALESCE(
            games.sale_price,
            ?,
            1
          ) AS effective_price,
          material.material_id,
          material.synced_content_hash,
          material.status AS material_sync_status,
          publication.status AS publication_status,
          publication.batch_id AS publication_batch_id,
          publication.item_id AS publication_item_id,
          publication.item_url AS publication_item_url,
          publication.card_id AS publication_card_id,
          publication.card_bind_status AS publication_card_bind_status,
          publication.card_bind_error AS publication_card_bind_error
        FROM games
        LEFT JOIN xianyu_account_material_sync AS material
          ON material.game_id = games.id
         AND material.account_id = ?
        LEFT JOIN xianyu_publications AS publication
          ON publication.game_id = games.id
         AND publication.account_id = ?
        WHERE ${candidateConditions.join("\n          AND ")}
        ORDER BY
          CASE WHEN publication.status = 'failed' THEN 0 ELSE 1 END,
          ${sortClause}
      `)
      .all(settings.default_price, accountId, accountId);
    const downloadStatement = this.database.prepare(
      `SELECT *
       FROM downloads
       WHERE game_id = ?
         AND (
           trim(url) LIKE 'http://%'
           OR trim(url) LIKE 'https://%'
         )
       ORDER BY provider, url`,
    );
    return rows
      .map((row) => {
        const downloads = downloadStatement.all(row.id);
        const syncContentHash = createHash("sha256")
          .update(
            JSON.stringify({
              contentHash: row.content_hash,
              effectivePrice: Number(row.effective_price).toFixed(2),
              defaultStock: Number(settings.default_stock ?? 999),
              titleTemplate: settings.title_template,
              descriptionTemplate: settings.description_template,
              imageTemplate: settings.image_template,
              publishOptions: settings.publish_options,
              copyVersion: 4,
              // 未缩短时省略此字段，沿用旧素材哈希。
              shortenedTitle: shortenedXianyuTitle(
                { ...row, downloads },
                settings.title_template,
              ),
            }),
          )
          .digest("hex");
        return {
          ...row,
          sync_content_hash: syncContentHash,
          downloads,
        };
      })
      .filter((row) => {
        const materialNeedsSync =
          row.material_id == null ||
          row.synced_content_hash == null ||
          row.synced_content_hash !== row.sync_content_hash ||
          ["pending", "failed"].includes(row.material_sync_status);
        const publicationNeedsSync =
          ([null, "pending"].includes(row.publication_status) &&
            row.material_sync_status !== "skipped") ||
          row.publication_status === "failed" ||
          (row.publication_status === "success" &&
            row.publication_card_bind_status !== "success");
        if (normalizedMode === "pending") {
          return publicationNeedsSync;
        }
        if (normalizedMode === "updated") {
          return materialNeedsSync || publicationNeedsSync;
        }
        if (normalizedMode === "selected-force") {
          return true;
        }
        return true;
      })
      .slice(0, limit);
  }

  markMaterialSynced(gameId, accountId, materialId, contentHash, syncedAt) {
    this.database
      .prepare(`
        INSERT INTO xianyu_account_material_sync (
          game_id,
          account_id,
          material_id,
          synced_content_hash,
          status,
          last_error,
          last_synced_at,
          updated_at
        ) VALUES (?, ?, ?, ?, 'synced', NULL, ?, ?)
        ON CONFLICT(game_id, account_id) DO UPDATE SET
          material_id = excluded.material_id,
          synced_content_hash = excluded.synced_content_hash,
          status = 'synced',
          last_error = NULL,
          last_synced_at = excluded.last_synced_at,
          updated_at = excluded.updated_at
      `)
      .run(gameId, accountId, materialId, contentHash, syncedAt, syncedAt);
  }

  markMaterialFailed(gameId, accountId, errorMessage, updatedAt) {
    this.database
      .prepare(`
        INSERT INTO xianyu_account_material_sync (
          game_id,
          account_id,
          status,
          last_error,
          updated_at
        ) VALUES (?, ?, 'failed', ?, ?)
        ON CONFLICT(game_id, account_id) DO UPDATE SET
          status = 'failed',
          last_error = excluded.last_error,
          updated_at = excluded.updated_at
      `)
      .run(gameId, accountId, String(errorMessage).slice(0, 4_000), updatedAt);
  }

  markMaterialSkipped(
    gameId,
    accountId,
    materialId,
    contentHash,
    reason,
    updatedAt,
  ) {
    this.database
      .prepare(`
        INSERT INTO xianyu_account_material_sync (
          game_id,
          account_id,
          material_id,
          synced_content_hash,
          status,
          last_error,
          last_synced_at,
          updated_at
        ) VALUES (?, ?, ?, ?, 'skipped', ?, ?, ?)
        ON CONFLICT(game_id, account_id) DO UPDATE SET
          material_id = excluded.material_id,
          synced_content_hash = excluded.synced_content_hash,
          status = 'skipped',
          last_error = excluded.last_error,
          last_synced_at = excluded.last_synced_at,
          updated_at = excluded.updated_at
      `)
      .run(
        gameId,
        accountId,
        materialId,
        contentHash,
        String(reason).slice(0, 4_000),
        updatedAt,
        updatedAt,
      );
  }

  markPublicationSubmitted(
    gameId,
    accountId,
    materialId,
    batchId,
    attemptedAt,
  ) {
    this.database
      .prepare(`
        INSERT INTO xianyu_publications (
          game_id,
          account_id,
          material_id,
          status,
          batch_id,
          attempt_count,
          last_attempt_at,
          updated_at
        ) VALUES (?, ?, ?, 'publishing', ?, 1, ?, ?)
        ON CONFLICT(game_id, account_id) DO UPDATE SET
          material_id = excluded.material_id,
          status = 'publishing',
          batch_id = excluded.batch_id,
          last_error = NULL,
          card_id = NULL,
          card_bind_status = 'pending',
          card_bind_error = NULL,
          card_bound_at = NULL,
          attempt_count = xianyu_publications.attempt_count + 1,
          last_attempt_at = excluded.last_attempt_at,
          updated_at = excluded.updated_at
      `)
      .run(
        gameId,
        accountId,
        materialId,
        batchId,
        attemptedAt,
        attemptedAt,
      );
  }

  markPublicationResult({
    gameId,
    accountId,
    status,
    itemId = null,
    itemUrl = null,
    errorMessage = null,
    updatedAt,
  }) {
    transaction(this.database, () => {
      this.database
        .prepare(`
          UPDATE xianyu_publications
          SET status = ?,
              item_id = COALESCE(?, item_id),
              item_url = COALESCE(?, item_url),
              last_error = ?,
              published_at = CASE WHEN ? = 'success' THEN ? ELSE published_at END,
              updated_at = ?
          WHERE game_id = ? AND account_id = ?
        `)
        .run(
          status,
          itemId,
          itemUrl,
          errorMessage ? String(errorMessage).slice(0, 4_000) : null,
          status,
          updatedAt,
          updatedAt,
          gameId,
          accountId,
        );
      if (status !== "success") return;
      const publication = this.database
        .prepare(`
          SELECT item_id, item_url, published_at
          FROM xianyu_publications
          WHERE game_id = ? AND account_id = ?
        `)
        .get(gameId, accountId);
      if (!publication?.item_id) return;
      this.#recordXianyuItemHistory(
        gameId, accountId, publication.item_id, updatedAt,
      );
      this.database
        .prepare(`
          UPDATE games
          SET xianyu_item_id = ?,
              xianyu_item_url = ?,
              xianyu_account_id = ?,
              xianyu_published_at = ?
          WHERE id = ?
        `)
        .run(
          publication.item_id,
          publication.item_url,
          accountId,
          publication.published_at ?? updatedAt,
          gameId,
        );
    });
  }

  reconcileRemoteMaterials(accountId, materials, syncedAt) {
    const normalizedAccountId = String(accountId ?? "").trim();
    if (!normalizedAccountId) {
      throw new Error("核对闲鱼素材时缺少账号 ID");
    }
    const remoteByMaterialId = new Map();
    const remoteBySourceItemId = new Map();
    for (const material of materials ?? []) {
      const materialId = Number(material?.id ?? material?.material_id);
      if (!Number.isInteger(materialId) || materialId <= 0) continue;
      const remote = {
        materialId,
        sourceType: String(
          material?.source_type ?? material?.sourceType ?? "",
        ).trim(),
        sourceItemId: String(
          material?.source_item_id ?? material?.sourceItemId ?? "",
        ).trim(),
        sourceContentHash: String(
          material?.source_content_hash ?? material?.sourceContentHash ?? "",
        ).trim() || null,
      };
      remoteByMaterialId.set(materialId, remote);
      if (
        remote.sourceType === "gamer520" &&
        remote.sourceItemId &&
        !remoteBySourceItemId.has(remote.sourceItemId)
      ) {
        remoteBySourceItemId.set(remote.sourceItemId, remote);
      }
    }
    const localMaterials = this.database
      .prepare(`
        SELECT game_id, material_id, synced_content_hash, status
        FROM xianyu_account_material_sync
        WHERE account_id = ? AND material_id IS NOT NULL
      `)
      .all(normalizedAccountId);
    const gameExists = this.database.prepare(
      "SELECT id FROM games WHERE id = ?",
    );
    const upsertSynced = this.database.prepare(`
      INSERT INTO xianyu_account_material_sync (
        game_id,
        account_id,
        material_id,
        synced_content_hash,
        status,
        last_error,
        last_synced_at,
        updated_at
      ) VALUES (?, ?, ?, ?, 'synced', NULL, ?, ?)
      ON CONFLICT(game_id, account_id) DO UPDATE SET
        material_id = excluded.material_id,
        synced_content_hash = excluded.synced_content_hash,
        status = 'synced',
        last_error = NULL,
        last_synced_at = excluded.last_synced_at,
        updated_at = excluded.updated_at
    `);
    const upsertSkipped = this.database.prepare(`
      INSERT INTO xianyu_account_material_sync (
        game_id,
        account_id,
        material_id,
        synced_content_hash,
        status,
        last_error,
        last_synced_at,
        updated_at
      ) VALUES (?, ?, ?, ?, 'skipped', ?, ?, ?)
      ON CONFLICT(game_id, account_id) DO UPDATE SET
        material_id = excluded.material_id,
        synced_content_hash = excluded.synced_content_hash,
        status = 'skipped',
        last_error = excluded.last_error,
        last_synced_at = excluded.last_synced_at,
        updated_at = excluded.updated_at
    `);
    const resetMaterial = this.database.prepare(`
      UPDATE xianyu_account_material_sync
      SET material_id = NULL,
          synced_content_hash = NULL,
          status = 'pending',
          last_error = '闲鱼素材库未找到该素材，待重新导入',
          last_synced_at = NULL,
          updated_at = ?
      WHERE game_id = ? AND account_id = ?
    `);
    let materialConfirmedCount = 0;
    let materialResetCount = 0;
    let materialImportedCount = 0;
    const sourcePrefix = `${normalizedAccountId}:`;
    const reconciledGameIds = new Set();
    transaction(this.database, () => {
      for (const localMaterial of localMaterials) {
        const remote =
          remoteBySourceItemId.get(
            `${normalizedAccountId}:${localMaterial.game_id}`,
          ) ??
          remoteByMaterialId.get(Number(localMaterial.material_id));
        if (!remote) {
          resetMaterial.run(syncedAt, localMaterial.game_id, normalizedAccountId);
          materialResetCount += 1;
          continue;
        }
        reconciledGameIds.add(Number(localMaterial.game_id));
        if (
          remote.sourceType === "gamer520" &&
          remote.sourceItemId === `${normalizedAccountId}:${localMaterial.game_id}`
        ) {
          upsertSynced.run(
            localMaterial.game_id,
            normalizedAccountId,
            remote.materialId,
            remote.sourceContentHash ?? localMaterial.synced_content_hash,
            syncedAt,
            syncedAt,
          );
        } else if (localMaterial.status === "skipped") {
          upsertSkipped.run(
            localMaterial.game_id,
            normalizedAccountId,
            remote.materialId,
            localMaterial.synced_content_hash ?? remote.sourceContentHash,
            "闲鱼素材库仍存在同名素材",
            syncedAt,
            syncedAt,
          );
        } else {
          upsertSynced.run(
            localMaterial.game_id,
            normalizedAccountId,
            remote.materialId,
            remote.sourceContentHash ?? localMaterial.synced_content_hash,
            syncedAt,
            syncedAt,
          );
        }
        materialConfirmedCount += 1;
      }
      for (const [sourceItemId, remote] of remoteBySourceItemId) {
        if (!sourceItemId.startsWith(sourcePrefix)) continue;
        const gameId = Number(sourceItemId.slice(sourcePrefix.length));
        if (
          !Number.isSafeInteger(gameId) ||
          gameId <= 0 ||
          reconciledGameIds.has(gameId) ||
          !gameExists.get(gameId)
        ) {
          continue;
        }
        upsertSynced.run(
          gameId,
          normalizedAccountId,
          remote.materialId,
          remote.sourceContentHash,
          syncedAt,
          syncedAt,
        );
        materialImportedCount += 1;
      }
    });
    return {
      remoteMaterialCount: remoteByMaterialId.size,
      materialConfirmedCount,
      materialResetCount,
      materialImportedCount,
    };
  }

  reconcileAccountPublishedItems(
    accountId,
    items,
    syncedAt,
    { titleForGame = null } = {},
  ) {
    const settings = this.getXianyuSyncSettings(accountId);
    const accountItems = new Map();
    const accountItemsByTitle = new Map();
    for (const item of items ?? []) {
      const itemId = String(item?.item_id ?? item?.id ?? "").trim();
      if (!itemId || accountItems.has(itemId)) continue;
      accountItems.set(itemId, item);
      const title = normalizedXianyuTitle(item?.item_title ?? item?.title);
      if (!title) continue;
      const matched = accountItemsByTitle.get(title) ?? [];
      matched.push(item);
      accountItemsByTitle.set(title, matched);
    }
    if (accountItems.size === 0 && this.database.prepare(`
      SELECT 1 FROM xianyu_publications
      WHERE account_id = ?
        AND (trim(COALESCE(item_id, '')) != ''
          OR status IN ('publishing', 'unknown', 'success'))
      LIMIT 1
    `).get(accountId)) {
      const error = new Error(
        "当前账号商品列表为空，已保留发布状态和历史商品关联，请确认账号状态后重试",
      );
      error.statusCode = 409;
      throw error;
    }
    const localItems = this.database
      .prepare(`
        SELECT
          games.*,
          COALESCE(games.sale_price, ?, 1) AS effective_price,
          publication.status AS publication_status,
          publication.item_id AS publication_item_id,
          publication.item_url AS publication_item_url
        FROM games
        LEFT JOIN xianyu_publications AS publication
          ON publication.game_id = games.id
         AND publication.account_id = ?
        LEFT JOIN xianyu_account_material_sync AS material
          ON material.game_id = games.id
         AND material.account_id = ?
      `)
      .all(settings.default_price, accountId, accountId);
    const upsertPublication = this.database.prepare(`
      INSERT INTO xianyu_publications (
        game_id,
        account_id,
        status,
        item_id,
        item_url,
        published_at,
        updated_at
      ) VALUES (?, ?, 'success', ?, ?, ?, ?)
      ON CONFLICT(game_id, account_id) DO UPDATE SET
        status = 'success',
        item_id = excluded.item_id,
        item_url = COALESCE(excluded.item_url, xianyu_publications.item_url),
        last_error = NULL,
        published_at = COALESCE(
          xianyu_publications.published_at,
          excluded.published_at
        ),
        updated_at = excluded.updated_at
    `);
    const updateGame = this.database.prepare(`
      UPDATE games
      SET xianyu_item_id = ?,
          xianyu_item_url = COALESCE(?, xianyu_item_url),
          xianyu_account_id = ?,
          xianyu_published_at = COALESCE(xianyu_published_at, ?)
      WHERE id = ?
    `);
    const resetPublication = this.database.prepare(`
      UPDATE xianyu_publications
      SET status = 'pending',
          batch_id = NULL,
          item_id = NULL,
          item_url = NULL,
          last_error = ?,
          card_id = NULL,
          card_bind_status = 'pending',
          card_bind_error = NULL,
          card_bound_at = NULL,
          updated_at = ?
      WHERE game_id = ? AND account_id = ?
    `);
    const resetGame = this.database.prepare(`
      UPDATE games
      SET xianyu_item_id = NULL,
          xianyu_item_url = NULL,
          xianyu_account_id = NULL,
          xianyu_published_at = NULL
      WHERE id = ? AND xianyu_account_id = ?
    `);
    const downloadStatement = this.database.prepare(
      "SELECT * FROM downloads WHERE game_id = ? ORDER BY provider, url",
    );
    let confirmedCount = 0;
    let titleMatchedCount = 0;
    let materialFallbackCount = 0;
    const claimedItemIds = new Set();
    transaction(this.database, () => {
      for (const localItem of localItems) {
        const localItemIds = [
          localItem.publication_item_id,
        ]
          .map((value) => String(value ?? "").trim())
          .filter(Boolean);
        let accountItem = localItemIds
          .map((itemId) => accountItems.get(itemId))
          .find(Boolean);
        let matchedByTitle = false;
        if (!accountItem && typeof titleForGame === "function") {
          try {
            const expectedTitle = normalizedXianyuTitle(
              titleForGame({
                ...localItem,
                downloads: downloadStatement.all(localItem.id),
              }),
            );
            const titleMatches = (accountItemsByTitle.get(expectedTitle) ?? [])
              .filter((item) => {
                const itemId = String(item?.item_id ?? item?.id ?? "").trim();
                return itemId && !claimedItemIds.has(itemId);
              });
            if (titleMatches.length === 1) {
              accountItem = titleMatches[0];
              matchedByTitle = true;
            }
          } catch {
            // 标题模板或历史数据无效时保守地不按名称认领商品。
          }
        }
        if (!accountItem) {
          const hasTrackedPublication =
            localItemIds.length > 0 ||
            ["publishing", "unknown", "success"].includes(
              localItem.publication_status,
            );
          if (hasTrackedPublication) {
            resetPublication.run(
              "当前闲鱼账号未找到商品，已回退到素材库",
              syncedAt,
              localItem.id,
              accountId,
            );
            resetGame.run(localItem.id, accountId);
            materialFallbackCount += 1;
          }
          continue;
        }
        const itemId = String(
          accountItem.item_id ?? accountItem.id ?? "",
        ).trim();
        claimedItemIds.add(itemId);
        const itemUrl = String(
          accountItem.item_url ??
            accountItem.itemUrl ??
            localItem.publication_item_url ??
            localItem.xianyu_item_url ??
            `https://www.goofish.com/item?id=${encodeURIComponent(itemId)}`,
        ).trim();
        upsertPublication.run(
          localItem.id,
          accountId,
          itemId,
          itemUrl || null,
          syncedAt,
          syncedAt,
        );
        this.#recordXianyuItemHistory(
          localItem.id, accountId, itemId, syncedAt,
        );
        updateGame.run(
          itemId,
          itemUrl || null,
          accountId,
          syncedAt,
          localItem.id,
        );
        confirmedCount += 1;
        if (matchedByTitle) titleMatchedCount += 1;
      }
    });
    return {
      accountItemCount: accountItems.size,
      localItemCount: localItems.length,
      confirmedCount,
      titleMatchedCount,
      materialFallbackCount,
    };
  }

  markCardBindingResult({
    gameId,
    accountId,
    cardId,
    status,
    errorMessage = null,
    updatedAt,
  }) {
    this.database
      .prepare(`
        UPDATE xianyu_publications
        SET card_id = ?,
            card_bind_status = ?,
            card_bind_error = ?,
            card_bound_at = CASE
              WHEN ? = 'success' THEN ?
              ELSE card_bound_at
            END,
            updated_at = ?
        WHERE game_id = ? AND account_id = ?
      `)
      .run(
        cardId,
        status,
        errorMessage ? String(errorMessage).slice(0, 4_000) : null,
        status,
        updatedAt,
        updatedAt,
        gameId,
        accountId,
      );
  }

  getRecentSyncRuns(limit = 20) {
    return this.database
      .prepare(
        `SELECT *
         FROM xianyu_sync_runs
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(limit);
  }

  queryOne(sql, ...parameters) {
    return this.database.prepare(sql).get(...parameters);
  }

  queryAll(sql, ...parameters) {
    return this.database.prepare(sql).all(...parameters);
  }
}
