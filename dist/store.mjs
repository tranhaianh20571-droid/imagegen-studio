// Global asset persistence and chunked resource reader.
//
// Contract:
//   saveImages({ images, prompt, mode, model, ... }) -> { assets, index }
//   saveOneImage({ buffer|image, meta, ... , index, count }) -> Asset
//   registerAssets(records)                          -> Promise<Index>
//   listAssets({ kind, query, limit, offset })       -> { assets, total, ... }
//   getAssetById(id)                                 -> Asset|null
//   assetPathsForInput(options)                      -> Promise<string[]>
//   snapshotState()                                  -> state.json payload
//   readAssetResource(uri)                           -> { contents: [...] }
//   removeAssetRecords(ids, { deleteFile })           -> [{ id, removed, deleted_file, reason }]
//   removeAssetRecord(id, options)                    -> single-result wrapper
//   saveJobSnapshot(snapshot) / loadJobSnapshot(id) / primeRegistry()
//   assetUri(id) / assetChunkUri(id, index) / STATE_URI
//   workspaceRoot() / sessionIndexPath() / sessionDatabasePath() / globalDatabasePath()
//   resolveWorkspacePath()
//
// All sessions share ${ZCODE_PLUGIN_DATA}/assets.sqlite. Legacy session files are
// imported once and left untouched. Gallery views expose the latest 200 records.
// The database runs in WAL mode so readers never wait on a writer from another
// session, and a locked database backs off asynchronously instead of blocking
// this process's event loop for the whole busy timeout.

import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  readdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import { redactSecrets } from "./config.mjs";
import { EXTENSIONS, MIME_TYPES, validateAsset } from "./validator.mjs";

export const CHUNK_BYTES = 2 * 1024 * 1024;
export const MAX_INLINE_BYTES = Math.floor(5.5 * 1024 * 1024);
export const MAX_SESSION_RECORDS = 200;
export const MAX_RECORD_PROMPT_CHARS = 4000;
export const STATE_URI = "ui://imagegen-studio/state.json";
export const ASSET_URI_PREFIX = "ui://imagegen-studio/asset/";
export const INDEX_VERSION = 1;
const ASSET_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const JOB_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const SQLITE_SCHEMA_VERSION = 3;
// A short lock wait plus async retries keeps a contended database from freezing
// the event loop: the process stays responsive to JSON-RPC and gallery reads.
const SQLITE_BUSY_TIMEOUT_MS = 3_000;
const SQLITE_BUSY_RETRIES = 8;
export const JOB_SNAPSHOT_RETENTION_MS = 60 * 60 * 1000;
export const MAX_JOB_SNAPSHOTS = 200;

export class StoreError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "StoreError";
    this.code = options.code || "STORE_ERROR";
  }
}

export class AssetError extends StoreError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "AssetError";
    this.code = options.code || "ASSET_ERROR";
  }
}

/* -------------------------------------------------------------------------- */
/* Paths                                                                      */
/* -------------------------------------------------------------------------- */

export function workspaceRoot(env = process.env) {
  const value = (env && (env.ZCODE_WORKSPACE_ROOT || env.ZCODE_PROJECT_DIR)) || process.cwd();
  return resolve(String(value).trim());
}

export function pluginDataDir(env = process.env) {
  const value = env && typeof env.ZCODE_PLUGIN_DATA === "string" ? env.ZCODE_PLUGIN_DATA.trim() : "";
  return resolve(value || join(homedir(), ".zcode", "private", "imagegen"));
}

export function workspaceHash(root = workspaceRoot()) {
  const normalized = process.platform === "win32" ? String(root).toLowerCase() : String(root);
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/** Path to a legacy JSON index (read-only after migration). */
export function sessionIndexPath({ workspace = workspaceRoot(), env = process.env } = {}) {
  return join(pluginDataDir(env), "sessions", `${workspaceHash(workspace)}.json`);
}

export function sessionDatabasePath({ workspace = workspaceRoot(), env = process.env } = {}) {
  return join(pluginDataDir(env), "sessions", `${workspaceHash(workspace)}.sqlite`);
}

export function globalDatabasePath(env = process.env) {
  return join(pluginDataDir(env), "assets.sqlite");
}

export function scanRoot(env = process.env) {
  const value = env && typeof env.IMAGEGEN_SCAN_ROOT === "string" ? env.IMAGEGEN_SCAN_ROOT.trim() : "";
  return resolve(value || join(homedir(), ".zcode", "workspace"));
}

export function resolveWorkspacePath(value, { workspace = workspaceRoot() } = {}) {
  let input = String(value ?? "").trim();
  if (!input) throw new StoreError("A path is required.", { code: "EMPTY_PATH" });
  if (input.includes("\u0000")) throw new StoreError("Path contains a NUL byte.", { code: "BAD_PATH" });
  if (input === "~" || input.startsWith("~/") || input.startsWith("~\\")) {
    input = join(homedir(), input.slice(1));
  }
  return isAbsolute(input) ? resolve(input) : resolve(workspace, input);
}

export function assetUri(id) {
  return `${ASSET_URI_PREFIX}${encodeURIComponent(String(id))}`;
}

export function assetChunkUri(id, index) {
  return `${assetUri(id)}/chunk/${encodeURIComponent(String(index))}`;
}

/** Local timestamp used in default filenames: YYYYMMDD-HHMMSS. */
export function timestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Human-readable, filesystem-safe slug. Falls back to "image". */
export function slugify(prompt) {
  const text = String(prompt || "").normalize("NFKD").toLowerCase();
  const parts = text.match(/[\p{L}\p{N}]+/gu) || [];
  let slug = parts.join("-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  slug = Array.from(slug).slice(0, 40).join("").replace(/-+$/g, "");
  if (!slug) slug = "image";
  if (WINDOWS_RESERVED.test(slug)) slug = `img-${slug}`;
  return slug;
}

export function extensionFor(format) {
  return EXTENSIONS[format] || "bin";
}

export function mimeFor(format) {
  return MIME_TYPES[format] || "application/octet-stream";
}

/* -------------------------------------------------------------------------- */
/* Schema and one-time migration                                               */
/* -------------------------------------------------------------------------- */

async function readLegacyIndex(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new StoreError(`Cannot read session index ${path}: ${error.message}`, { code: "INDEX_READ", cause: error });
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (!Array.isArray(parsed?.assets) || parsed.assets.some((record) => typeof record?.id !== "string" || !record.id)) {
      throw new Error("Expected an assets array with record IDs.");
    }
    return parsed;
  } catch {
    log(`Legacy session index ${path} is malformed; leaving it unchanged and skipping import.`);
    return null;
  }
}

function withTransaction(db, write, task) {
  db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = task();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve the original error */ }
    throw error;
  }
}

function schemaVersion(db) {
  const { user_version: version } = db.prepare("PRAGMA user_version").get();
  if (!Number.isInteger(version) || version < 0 || version > SQLITE_SCHEMA_VERSION) {
    throw new StoreError(`Unsupported asset database schema version ${version}.`, { code: "INDEX_VERSION" });
  }
  return version;
}

function tableColumns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
}

// Job snapshots survive a plugin restart so wait_images can still answer with
// the saved paths, or explain that a running job was interrupted. They are
// diagnostic only: a snapshot is never replayed into a new upstream request.
const JOBS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY NOT NULL,
      created_ms INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS jobs_recency ON jobs (updated_ms DESC);
`;

function initializeSchema(db) {
  db.exec(`
    CREATE TABLE registry_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      updated_at TEXT NOT NULL,
      legacy_imported INTEGER NOT NULL DEFAULT 0,
      migrated INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE assets (
      id TEXT PRIMARY KEY NOT NULL,
      position INTEGER NOT NULL UNIQUE,
      created_ms INTEGER NOT NULL,
      path TEXT,
      payload TEXT NOT NULL,
      workspace TEXT,
      source TEXT NOT NULL DEFAULT 'generated'
    );
    CREATE INDEX assets_recency ON assets (created_ms DESC, position DESC);
    CREATE UNIQUE INDEX assets_path ON assets(path) WHERE path IS NOT NULL;
    CREATE TABLE removed_before_import (id TEXT PRIMARY KEY NOT NULL);
    ${JOBS_SCHEMA}
    PRAGMA user_version = ${SQLITE_SCHEMA_VERSION};
  `);
  db.prepare("INSERT INTO registry_state (singleton, updated_at) VALUES (1, ?)").run(new Date().toISOString());
}

function upgradeSchema(db) {
  const registryColumns = tableColumns(db, "registry_state");
  if (!registryColumns.has("legacy_imported")) {
    db.exec("ALTER TABLE registry_state ADD COLUMN legacy_imported INTEGER NOT NULL DEFAULT 0");
  }
  if (!registryColumns.has("migrated")) {
    db.exec("ALTER TABLE registry_state ADD COLUMN migrated INTEGER NOT NULL DEFAULT 0");
  }
  const assetColumns = tableColumns(db, "assets");
  if (!assetColumns.has("workspace")) db.exec("ALTER TABLE assets ADD COLUMN workspace TEXT");
  if (!assetColumns.has("source")) db.exec("ALTER TABLE assets ADD COLUMN source TEXT NOT NULL DEFAULT 'generated'");
  db.exec("CREATE INDEX IF NOT EXISTS assets_recency ON assets (created_ms DESC, position DESC)");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS assets_path ON assets(path) WHERE path IS NOT NULL");
  db.exec(JOBS_SCHEMA);
  db.exec(`PRAGMA user_version = ${SQLITE_SCHEMA_VERSION}`);
}

function migrationComplete(db) {
  return db.prepare("SELECT migrated FROM registry_state WHERE singleton = 1").get().migrated === 1;
}

function normalizeMeta(meta) {
  if (!meta || typeof meta !== "object" || typeof meta.format !== "string") return meta;
  const format = meta.format.toLowerCase();
  return {
    ...meta,
    format,
    mimeType: meta.mimeType || mimeFor(format),
  };
}

function normalizeRecord(input, { workspace, source = "generated", maxPromptChars = MAX_RECORD_PROMPT_CHARS }) {
  const buffer = input && input.buffer;
  let meta = input && input.meta;
  if (!meta && buffer) {
    try {
      meta = validateAsset(buffer);
    } catch (error) {
      throw new StoreError(`Asset record failed integrity verification: ${error.message}`, {
        code: "IMAGE_INTEGRITY",
        cause: error,
      });
    }
  }
  if (!meta && input && input.format) {
    const format = String(input.format).toLowerCase();
    meta = {
      format,
      mimeType: input.mimeType || mimeFor(format),
      width: input.width,
      height: input.height,
      bytes: input.bytes,
      frameCount: input.frameCount,
    };
  }
  meta = normalizeMeta(meta);
  if (!meta || !meta.format) {
    throw new StoreError("Asset record needs a sniffed format.", { code: "BAD_RECORD" });
  }
  if (!input || typeof input.path !== "string" || !input.path.trim()) {
    throw new StoreError("Asset record needs an absolute path.", { code: "BAD_RECORD" });
  }
  if (!isAbsolute(input.path)) throw new StoreError("Asset path must be absolute.", { code: "BAD_RECORD" });
  const path = resolve(input.path);
  const bytes = Number.isFinite(input.bytes) ? input.bytes : meta.bytes;
  return {
    id: ASSET_ID_RE.test(String(input.id || "")) ? String(input.id) : makeAssetId(),
    createdAt: typeof input.createdAt === "string" ? input.createdAt : new Date().toISOString(),
    mode: typeof input.mode === "string" ? input.mode : "generate",
    model: typeof input.model === "string" ? input.model : "",
    requestedModel: typeof input.requestedModel === "string" ? input.requestedModel : undefined,
    prompt: typeof input.prompt === "string"
      ? (maxPromptChars === Infinity ? input.prompt : input.prompt.slice(0, maxPromptChars))
      : "",
    path,
    format: meta.format,
    mimeType: meta.mimeType || mimeFor(meta.format),
    width: Number.isFinite(meta.width) ? meta.width : null,
    height: Number.isFinite(meta.height) ? meta.height : null,
    bytes: Number.isFinite(bytes) ? bytes : 0,
    frameCount: Number.isFinite(meta.frameCount) ? meta.frameCount : null,
    elapsedS: Number.isFinite(input.elapsedS) ? Math.round(input.elapsedS * 10) / 10 : null,
    fallbackNote: typeof input.fallbackNote === "string" && input.fallbackNote ? input.fallbackNote : null,
    workspace: typeof input.workspace === "string" && input.workspace ? input.workspace : workspace,
    source,
  };
}

function recordValues(record, position) {
  const createdMs = typeof record.createdAt === "string" ? Date.parse(record.createdAt) || 0 : 0;
  const path = typeof record.path === "string" && record.path ? record.path : null;
  return [record.id, position, createdMs, path, JSON.stringify(record), record.workspace || null, record.source || "generated"];
}

async function readLegacyDatabase(path, { DatabaseSync }) {
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    const rows = db.prepare("SELECT payload FROM assets ORDER BY position ASC").all();
    return {
      assets: rows.map(({ payload }) => JSON.parse(payload)),
      updatedAt: null,
    };
  } catch (error) {
    log(`Legacy session database ${path} could not be read; skipping it: ${redactSecrets(error.message)}`);
    return null;
  } finally {
    db?.close();
  }
}

async function pathIsFile(path) {
  if (typeof path !== "string" || !isAbsolute(path)) return false;
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function gatherMigration(options) {
  const { DatabaseSync } = await sqliteModule();
  const records = [];
  let skipped = 0;
  const sessionsDir = join(pluginDataDir(options.env), "sessions");
  let entries = [];
  try {
    entries = await readdir(sessionsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const entry of entries.filter((item) => item.isFile()).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(sessionsDir, entry.name);
    let legacy = null;
    if (entry.name.endsWith(".json")) legacy = await readLegacyIndex(path);
    else if (entry.name.endsWith(".sqlite")) legacy = await readLegacyDatabase(path, { DatabaseSync });
    if (!legacy) {
      if (entry.name.endsWith(".json") || entry.name.endsWith(".sqlite")) skipped += 1;
      continue;
    }
    for (const record of legacy.assets) {
      if (!ASSET_ID_RE.test(String(record?.id || "")) || !(await pathIsFile(record?.path))) {
        skipped += 1;
        continue;
      }
      try {
        const normalized = normalizeRecord(record, {
          workspace: record.workspace || legacy.workspace || options.workspace,
          source: "imported",
        });
        records.push({ ...record, ...normalized });
      } catch (error) {
        skipped += 1;
        log(`Skipping legacy asset ${record?.id || "(unknown)"}: ${redactSecrets(error.message)}`);
      }
    }
  }

  const root = scanRoot(options.env);
  let workspaces = [];
  try {
    workspaces = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const workspaceEntry of workspaces.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const workspace = join(root, workspaceEntry.name);
    const generatedDir = join(workspace, "generated-images");
    let files = [];
    try {
      files = await readdir(generatedDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const fileEntry of files.filter((item) => item.isFile()).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(generatedDir, fileEntry.name);
      try {
        const buffer = await readFile(path);
        const meta = validateAsset(buffer);
        const info = await stat(path);
        records.push({
          id: makeAssetId(),
          createdAt: info.mtime.toISOString(),
          mode: "generate",
          model: "",
          prompt: "",
          path,
          ...meta,
          workspace,
          source: "scanned",
        });
      } catch (error) {
        skipped += 1;
      }
    }
  }
  return { records, skipped };
}

function insertMigrationRecords(db, migration) {
  const insert = db.prepare(`
    INSERT INTO assets (id, position, created_ms, path, payload, workspace, source)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `);
  let imported = 0;
  let scanned = 0;
  for (const [index, record] of migration.records.entries()) {
    const result = insert.run(...recordValues(record, -index - 1));
    if (Number(result.changes || 0) > 0) {
      if (record.source === "scanned") scanned += 1;
      else imported += 1;
    }
  }
  db.prepare("UPDATE registry_state SET migrated = 1, updated_at = ? WHERE singleton = 1").run(new Date().toISOString());
  return { imported, scanned, skipped: migration.skipped };
}

async function ensureRegistry(db, options) {
  const version = schemaVersion(db);
  if (version === 0) {
    withTransaction(db, true, () => {
      if (schemaVersion(db) === 0) initializeSchema(db);
    });
  } else {
    const registryColumns = tableColumns(db, "registry_state");
    const assetColumns = tableColumns(db, "assets");
    const needsColumns = !registryColumns.has("migrated") || !assetColumns.has("workspace") || !assetColumns.has("source");
    if (version < SQLITE_SCHEMA_VERSION || needsColumns) {
      withTransaction(db, true, () => upgradeSchema(db));
    }
  }
  if (migrationComplete(db)) return;
  const migration = await gatherMigration(options);
  const counts = withTransaction(db, true, () => {
    if (migrationComplete(db)) return null;
    return insertMigrationRecords(db, migration);
  });
  if (counts) log(`migration complete: imported=${counts.imported} scanned=${counts.scanned} skipped=${counts.skipped}`);
}

async function sqliteModule() {
  try {
    return await import("node:sqlite");
  } catch (error) {
    throw new StoreError("Asset registry requires Node.js with the built-in node:sqlite module enabled.", {
      code: "SQLITE_UNAVAILABLE",
      cause: error,
    });
  }
}

function isBusyError(error) {
  if (!error) return false;
  const code = error.errcode ?? error.code;
  if (code === 5 || code === 6 || code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  return /database is locked|database table is locked|locking protocol|SQLITE_BUSY|SQLITE_LOCKED/i
    .test(String(error.message || ""));
}

let writeQueue = Promise.resolve();

/** Serialize writes inside this process so they never contend on the same lock. */
function enqueueWrite(operation) {
  const result = writeQueue.then(operation, operation);
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
}

/** Retry a locked database asynchronously; the event loop stays free while waiting. */
async function withBusyRetry(operation) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isBusyError(error) || attempt >= SQLITE_BUSY_RETRIES) throw error;
      await sleep(20 * (attempt + 1) + Math.floor(Math.random() * 20));
    }
  }
}

function openRegistryDatabase(DatabaseSync, path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  try {
    // WAL lets gallery readers run while another session writes. synchronous=NORMAL
    // keeps fsyncs off the hot path; a crash can lose the last transaction, which is
    // acceptable for a regenerable asset index.
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
  } catch (error) {
    log(`WAL mode unavailable for ${path}: ${redactSecrets(error.message)}`);
  }
  return db;
}

async function withRegistry(options, write, task) {
  const operation = () => withBusyRetry(async () => {
    const { DatabaseSync } = await sqliteModule();
    const path = globalDatabasePath(options.env);
    let db;
    try {
      await mkdir(dirname(path), { recursive: true });
      db = openRegistryDatabase(DatabaseSync, path);
      await ensureRegistry(db, options);
      return withTransaction(db, write, () => task(db));
    } catch (error) {
      if (error instanceof StoreError) throw error;
      const kind = write ? "write" : "read";
      throw new StoreError(`Cannot ${kind} asset database ${path}: ${error.message}`, {
        code: write ? "INDEX_WRITE" : "INDEX_READ",
        cause: error,
      });
    } finally {
      db?.close();
    }
  });
  return write ? enqueueWrite(operation) : operation();
}

function readRecentIndex(db, workspace, chronological = false) {
  const order = chronological ? "created_ms DESC, position DESC" : "position DESC";
  const rows = db.prepare(`SELECT payload FROM assets ORDER BY ${order} LIMIT ?`).all(MAX_SESSION_RECORDS);
  return {
    version: INDEX_VERSION,
    workspace,
    workspaceHash: workspaceHash(workspace),
    updatedAt: db.prepare("SELECT updated_at FROM registry_state WHERE singleton = 1").get().updated_at,
    assets: rows.map(({ payload }) => JSON.parse(payload)),
  };
}

function updateIndexTime(db) {
  db.prepare("UPDATE registry_state SET updated_at = ? WHERE singleton = 1").run(new Date().toISOString());
}

/** Compatibility snapshot in registration order (not an authorization list). */
export async function loadSessionIndex({ workspace = workspaceRoot(), env = process.env } = {}) {
  return withRegistry({ workspace, env }, false, (db) => readRecentIndex(db, workspace));
}

/** Full global registry paths for the edit client's canonical-path check. */
export async function assetPathsForInput({ workspace = workspaceRoot(), env = process.env } = {}) {
  return withRegistry({ workspace, env }, false, (db) => db.prepare(
    "SELECT path FROM assets WHERE path IS NOT NULL ORDER BY position DESC",
  ).all().map(({ path }) => path));
}

/** Persist all records; return the compatibility snapshot (newest 200 registrations). */
export async function registerAssets(records, {
  workspace = workspaceRoot(),
  env = process.env,
  maxPromptChars = MAX_RECORD_PROMPT_CHARS,
} = {}) {
  if (!Array.isArray(records) || records.length === 0) {
    return loadSessionIndex({ workspace, env });
  }
  const normalized = records.map((record) => normalizeRecord(record, { workspace, maxPromptChars }));
  return withRegistry({ workspace, env }, true, (db) => {
    const { position } = db.prepare("SELECT MAX(position) AS position FROM assets").get();
    const newest = Math.max(0, position ?? 0) + normalized.length;
    const upsert = db.prepare(`
      INSERT INTO assets (id, position, created_ms, path, payload, workspace, source)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET position = excluded.position,
        created_ms = excluded.created_ms, path = excluded.path, payload = excluded.payload,
        workspace = excluded.workspace, source = excluded.source
    `);
    const seen = new Set();
    for (const [index, record] of normalized.entries()) {
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      const pathOwner = db.prepare("SELECT id FROM assets WHERE path = ?").get(record.path);
      if (pathOwner && pathOwner.id !== record.id) db.prepare("DELETE FROM assets WHERE id = ?").run(pathOwner.id);
      upsert.run(...recordValues(record, newest - index));
    }
    updateIndexTime(db);
    return readRecentIndex(db, workspace);
  });
}

/* -------------------------------------------------------------------------- */
/* Writing generated images                                                   */
/* -------------------------------------------------------------------------- */

function makeAssetId() {
  return `img_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;
}

function normalizeImageItems(images) {
  if (!Array.isArray(images) || images.length === 0) {
    throw new StoreError("No images to save.", { code: "NO_IMAGES" });
  }
  return images.map((item, index) => {
    const buffer = Buffer.isBuffer(item) ? item : item && item.buffer;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new StoreError(`Image ${index + 1} has no bytes.`, { code: "EMPTY_IMAGE" });
    }
    let meta = item && item.meta;
    if (!meta || !meta.format) {
      try {
        meta = validateAsset(buffer);
      } catch (error) {
        throw new StoreError(`Image ${index + 1} failed integrity verification: ${error.message}`, {
          code: "IMAGE_INTEGRITY",
          cause: error,
        });
      }
    }
    const itemModel = item && typeof item.model === "string" && item.model.trim() ? item.model.trim() : null;
    return { buffer, meta: normalizeMeta(meta), ...(itemModel ? { model: itemModel } : {}) };
  });
}

function replaceExtension(path, format) {
  const ext = extensionFor(format);
  const lower = extname(path).toLowerCase();
  if (lower === `.${ext.toLowerCase()}`) return path;
  const dir = dirname(path);
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return join(dir, `${stem}.${ext}`);
}

function addIndexSuffix(path, index) {
  const dir = dirname(path);
  const ext = extname(path);
  const stem = basename(path, ext);
  return join(dir, `${stem}-${index}${ext}`);
}

async function writeWithVersioning(path, buffer, force) {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  if (force) {
    try {
      await writeFile(path, buffer);
      return path;
    } catch (error) {
      throw new StoreError(`Cannot overwrite ${path}: ${error.message}`, { code: "WRITE_FAILED", cause: error });
    }
  }
  const ext = extname(path);
  const stem = basename(path, ext);
  let lastError = null;
  for (let n = 1; n <= 999; n += 1) {
    const candidate = n === 1 ? path : join(dir, `${stem}-v${n}${ext}`);
    try {
      await writeFile(candidate, buffer, { flag: "wx" });
      return candidate;
    } catch (error) {
      if (error.code === "EEXIST") {
        lastError = error;
        continue;
      }
      throw new StoreError(`Cannot write ${candidate}: ${error.message}`, { code: "WRITE_FAILED", cause: error });
    }
  }
  throw new StoreError(`No free filename near ${path}: ${lastError ? lastError.message : "too many versions"}`, {
    code: "NO_FREE_NAME",
  });
}

async function resolveOutputBase(outputPath, { workspace, defaultStem }) {
  if (!outputPath) return join(workspace, "generated-images", defaultStem);
  const raw = String(outputPath);
  const resolved = resolveWorkspacePath(raw, { workspace });
  if (/[\\/]$/.test(raw)) return join(resolved, defaultStem);
  try {
    const info = await stat(resolved);
    if (info.isDirectory()) return join(resolved, defaultStem);
  } catch {
    /* non-existent path is fine */
  }
  return resolved;
}

/** Save and register one completed variant immediately. */
export async function saveOneImage({
  image,
  buffer,
  meta,
  model,
  prompt = "",
  mode = "generate",
  requestedModel,
  elapsedS,
  fallbackNote,
  outputPath,
  force = false,
  workspace = workspaceRoot(),
  env = process.env,
  index = 0,
  count = 1,
  defaultStem,
  preservePrompt = false,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const source = image === undefined ? { buffer, meta, ...(model ? { model } : {}) } : image;
  const [item] = normalizeImageItems([source]);
  await sqliteModule();
  signal?.throwIfAborted();
  const stem = defaultStem || `${slugify(prompt)}-${timestamp()}`;
  const base = await resolveOutputBase(outputPath, { workspace, defaultStem: stem });
  signal?.throwIfAborted();
  let candidate = base;
  if (count > 1 && (force || outputPath)) candidate = addIndexSuffix(candidate, index + 1);
  candidate = replaceExtension(candidate, item.meta.format);
  const path = await writeWithVersioning(candidate, item.buffer, Boolean(force));
  try {
    signal?.throwIfAborted();
  } catch (error) {
    await unlink(path).catch(() => {});
    throw error;
  }
  const record = normalizeRecord({
    id: makeAssetId(),
    createdAt: new Date().toISOString(),
    mode,
    model: item.model || model,
    requestedModel,
    prompt: preservePrompt ? String(prompt || "") : String(prompt || "").slice(0, MAX_RECORD_PROMPT_CHARS),
    path,
    format: item.meta.format,
    mimeType: item.meta.mimeType || mimeFor(item.meta.format),
    width: item.meta.width,
    height: item.meta.height,
    bytes: item.buffer.length,
    frameCount: item.meta.frameCount,
    elapsedS,
    fallbackNote,
    workspace,
    source: "generated",
  }, { workspace, source: "generated", maxPromptChars: preservePrompt ? Infinity : MAX_RECORD_PROMPT_CHARS });
  await registerAssets([record], {
    workspace,
    env,
    maxPromptChars: preservePrompt ? Infinity : MAX_RECORD_PROMPT_CHARS,
  });
  if (signal?.aborted) {
    await removeAssetRecords([record.id], { deleteFile: true, workspace, env }).catch(() => {});
    signal.throwIfAborted();
  }
  return decorateAsset(record);
}

/** Save generated buffers to disk and register them in the global index. */
export async function saveImages({
  images,
  prompt = "",
  mode = "generate",
  model = "",
  requestedModel,
  elapsedS,
  fallbackNote,
  outputPath,
  force = false,
  workspace = workspaceRoot(),
  env = process.env,
} = {}) {
  const items = normalizeImageItems(images);
  await sqliteModule();
  const defaultStem = `${slugify(prompt)}-${timestamp()}`;
  const assets = [];
  for (let index = 0; index < items.length; index += 1) {
    assets.push(await saveOneImage({
      image: items[index],
      prompt,
      mode,
      model,
      requestedModel,
      elapsedS,
      fallbackNote,
      outputPath,
      force,
      workspace,
      env,
      index,
      count: items.length,
      defaultStem,
    }));
  }
  const index = await loadSessionIndex({ workspace, env });
  return { assets, files: assets, index };
}

/* -------------------------------------------------------------------------- */
/* Reading assets / MCP resources                                             */
/* -------------------------------------------------------------------------- */

function decorateAsset(record) {
  const chunked = Number(record.bytes) > MAX_INLINE_BYTES;
  return {
    ...record,
    uri: assetUri(record.id),
    chunked,
    chunkCount: chunked ? Math.ceil(Number(record.bytes) / CHUNK_BYTES) : 0,
    inlineBytes: chunked ? null : Number(record.bytes),
    frame_count_actual: Number.isFinite(record.frameCount) ? record.frameCount : null,
  };
}

export async function listAssets({
  kind = "all",
  query = "",
  limit = MAX_SESSION_RECORDS,
  offset = 0,
  workspace = workspaceRoot(),
  env = process.env,
} = {}) {
  const normalizedKind = ["all", "image", "gif", "svg"].includes(String(kind)) ? String(kind) : "all";
  const needle = String(query || "").trim().toLowerCase();
  const result = await withRegistry({ workspace, env }, false, (db) => {
    const rows = db.prepare("SELECT payload FROM assets ORDER BY created_ms DESC, position DESC").all();
    let assets = rows.map(({ payload }) => JSON.parse(payload));
    if (normalizedKind === "image") assets = assets.filter((asset) => ["png", "jpeg", "webp"].includes(asset.format));
    else if (normalizedKind === "gif") assets = assets.filter((asset) => asset.format === "gif");
    else if (normalizedKind === "svg") assets = assets.filter((asset) => asset.format === "svg");
    if (needle) {
      assets = assets.filter((asset) => String(asset.prompt || "").toLowerCase().includes(needle)
        || String(asset.path || "").toLowerCase().includes(needle));
    }
    const start = Math.max(0, Number.parseInt(offset, 10) || 0);
    const capped = Math.min(MAX_SESSION_RECORDS, Math.max(1, Number.parseInt(limit, 10) || MAX_SESSION_RECORDS));
    return {
      workspace,
      indexPath: globalDatabasePath(env),
      updatedAt: db.prepare("SELECT updated_at FROM registry_state WHERE singleton = 1").get().updated_at,
      total: assets.length,
      assets: assets.slice(start, start + capped).map(decorateAsset),
    };
  });
  return result;
}

function lookupRecord(id, options) {
  return withRegistry(options, false, (db) => {
    const row = db.prepare("SELECT payload FROM assets WHERE id = ?").get(id);
    return row ? JSON.parse(row.payload) : null;
  });
}

export async function getAssetById(id, { workspace = workspaceRoot(), env = process.env } = {}) {
  if (typeof id !== "string" || !ASSET_ID_RE.test(id)) return null;
  const record = await lookupRecord(id, { workspace, env });
  return record ? decorateAsset(record) : null;
}

/** Payload served for ui://imagegen-studio/state.json. */
export async function snapshotState({ workspace = workspaceRoot(), env = process.env } = {}) {
  return withRegistry({ workspace, env }, false, (db) => {
    const rows = db.prepare("SELECT payload FROM assets ORDER BY created_ms DESC, position DESC LIMIT ?").all(MAX_SESSION_RECORDS);
    const total = db.prepare("SELECT COUNT(*) AS count FROM assets").get().count;
    const assets = rows.map(({ payload }) => decorateAsset(JSON.parse(payload)));
    return {
      version: INDEX_VERSION,
      workspace,
      workspaceHash: workspaceHash(workspace),
      updatedAt: db.prepare("SELECT updated_at FROM registry_state WHERE singleton = 1").get().updated_at,
      count: assets.length,
      total,
      assets,
    };
  });
}

function parseAssetUri(uri) {
  if (typeof uri !== "string") return null;
  if (uri === STATE_URI) return { kind: "state" };
  if (!uri.startsWith(ASSET_URI_PREFIX)) return null;
  const rest = uri.slice(ASSET_URI_PREFIX.length);
  const segments = rest.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.includes("\\"))) {
    return null;
  }
  const decode = (value) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  };
  if (segments.length === 1) {
    const id = decode(segments[0]);
    return id && ASSET_ID_RE.test(id) ? { kind: "asset", id } : null;
  }
  if (segments.length === 3 && segments[1] === "chunk") {
    const id = decode(segments[0]);
    const indexText = decode(segments[2]);
    if (!id || !ASSET_ID_RE.test(id) || !/^\d{1,9}$/.test(indexText || "")) return null;
    return { kind: "chunk", id, index: Number.parseInt(indexText, 10) };
  }
  return null;
}

async function findRecord(id, options) {
  const record = await lookupRecord(id, options);
  if (!record) throw new AssetError(`Unknown asset id: ${id}`, { code: "ASSET_NOT_FOUND" });
  return record;
}

async function verifyRecordFile(record) {
  if (typeof record.path !== "string" || !record.path || record.path.includes("\u0000")) {
    throw new AssetError("Asset record has no usable path.", { code: "ASSET_BAD_PATH" });
  }
  if (!isAbsolute(record.path)) throw new AssetError("Asset path is not absolute.", { code: "ASSET_BAD_PATH" });
  const path = resolve(record.path);
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    throw new AssetError(`Asset file is missing: ${path}`, { code: "ASSET_MISSING", cause: error });
  }
  if (!info.isFile()) throw new AssetError(`Asset path is not a file: ${path}`, { code: "ASSET_NOT_FILE" });
  return { path, size: info.size };
}

function resourceMeta(record, extra = {}) {
  return {
    id: record.id,
    format: record.format,
    mimeType: record.mimeType || mimeFor(record.format),
    width: record.width ?? null,
    height: record.height ?? null,
    frameCount: record.frameCount ?? null,
    ...extra,
  };
}

async function readChunk(path, index) {
  const start = index * CHUNK_BYTES;
  const length = CHUNK_BYTES;
  const buffer = Buffer.alloc(length);
  const handle = await open(path, "r");
  try {
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return bytesRead === 0 ? Buffer.alloc(0) : buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Resolve a ui:// resource URI into an MCP resources/read result. */
export async function readAssetResource(uri, { workspace = workspaceRoot(), env = process.env } = {}) {
  const parsed = parseAssetUri(uri);
  if (!parsed) {
    throw new AssetError(`Unsupported resource URI: ${uri}`, { code: "UNKNOWN_RESOURCE" });
  }

  if (parsed.kind === "state") {
    const state = await snapshotState({ workspace, env });
    return {
      contents: [{
        uri: STATE_URI,
        mimeType: "application/json",
        text: JSON.stringify(state),
      }],
    };
  }

  const record = await findRecord(parsed.id, { workspace, env });
  const { path, size } = await verifyRecordFile(record);
  const mimeType = record.mimeType || mimeFor(record.format);
  const chunkCount = size > MAX_INLINE_BYTES ? Math.ceil(size / CHUNK_BYTES) : 0;

  if (parsed.kind === "asset") {
    if (size <= MAX_INLINE_BYTES) {
      const buffer = await readFile(path);
      return {
        contents: [{
          uri: assetUri(record.id),
          mimeType,
          blob: buffer.toString("base64"),
          _meta: { imagegen: resourceMeta(record, { bytes: buffer.length }) },
        }],
      };
    }
    const manifest = {
      chunked: true,
      id: record.id,
      uri: assetUri(record.id),
      mimeType,
      format: record.format,
      width: record.width ?? null,
      height: record.height ?? null,
      frameCount: record.frameCount ?? null,
      bytes: size,
      chunkSize: CHUNK_BYTES,
      chunkCount,
      chunkUriTemplate: `${assetUri(record.id)}/chunk/{index}`,
    };
    return {
      contents: [{
        uri: assetUri(record.id),
        mimeType: "application/json",
        text: JSON.stringify(manifest),
        _meta: { imagegen: { chunked: true, chunkCount, bytes: size } },
      }],
    };
  }

  if (chunkCount === 0) {
    throw new AssetError(`Asset ${record.id} is small enough to read without chunks.`, { code: "NOT_CHUNKED" });
  }
  if (!Number.isInteger(parsed.index) || parsed.index < 0 || parsed.index >= chunkCount) {
    throw new AssetError(
      `Chunk index ${parsed.index} is out of range 0..${chunkCount - 1} for asset ${record.id}.`,
      { code: "CHUNK_OUT_OF_RANGE" },
    );
  }
  const chunk = await readChunk(path, parsed.index);
  return {
    contents: [{
      uri: assetChunkUri(record.id, parsed.index),
      mimeType: "application/octet-stream",
      blob: chunk.toString("base64"),
      _meta: {
        imagegen: resourceMeta(record, {
          chunkIndex: parsed.index,
          chunkCount,
          chunkBytes: chunk.length,
          totalBytes: size,
        }),
      },
    }],
  };
}

/* -------------------------------------------------------------------------- */
/* Removal                                                                    */
/* -------------------------------------------------------------------------- */

export async function removeAssetRecords(ids, {
  deleteFile = true,
  workspace = workspaceRoot(),
  env = process.env,
  unlinkFile = unlink,
} = {}) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200) {
    throw new AssetError("ids must contain between 1 and 200 asset ids.", { code: "BAD_ASSET_IDS" });
  }
  const results = [];
  for (const id of ids) {
    if (typeof id !== "string" || !ASSET_ID_RE.test(id)) {
      results.push({ id: String(id ?? ""), removed: false, deleted_file: false, reason: "not_found" });
      continue;
    }
    const record = await lookupRecord(id, { workspace, env });
    if (!record) {
      results.push({ id, removed: false, deleted_file: false, reason: "not_found" });
      continue;
    }
    let deletedFile = false;
    let reason = null;
    if (deleteFile) {
      const recordPath = typeof record.path === "string" && isAbsolute(record.path) ? resolve(record.path) : "";
      if (!recordPath) {
        reason = "not_a_file";
      } else {
        try {
          const info = await stat(recordPath);
          if (info.isFile()) {
            await unlinkFile(recordPath);
            deletedFile = true;
          } else {
            reason = "not_a_file";
          }
        } catch (error) {
          reason = error.code === "ENOENT" ? "missing" : "delete_failed";
        }
      }
    }
    // A failed unlink must keep the registry entry so the gallery can show the
    // residual file and let the user retry. Missing/non-file paths have no
    // deletable file left, so their records can still be removed.
    if (reason === "delete_failed") {
      results.push({ id, removed: false, deleted_file: false, reason });
      continue;
    }
    await withRegistry({ workspace, env }, true, (db) => {
      db.prepare("DELETE FROM assets WHERE id = ?").run(id);
      updateIndexTime(db);
    });
    results.push({ id, removed: true, deleted_file: deletedFile, reason });
  }
  return results;
}

/** Backward-compatible single-id wrapper. */
export async function removeAssetRecord(id, options = {}) {
  const [result] = await removeAssetRecords([id], options);
  return result;
}

/* -------------------------------------------------------------------------- */
/* Job snapshots                                                              */
/* -------------------------------------------------------------------------- */

function pruneJobs(db, now = Date.now()) {
  db.prepare("DELETE FROM jobs WHERE updated_ms < ?").run(now - JOB_SNAPSHOT_RETENTION_MS);
  db.prepare(
    "DELETE FROM jobs WHERE id NOT IN (SELECT id FROM jobs ORDER BY updated_ms DESC LIMIT ?)",
  ).run(MAX_JOB_SNAPSHOTS);
}

/** Upsert one job snapshot. Returns false for ids that are not job ids. */
export async function saveJobSnapshot(snapshot, { workspace = workspaceRoot(), env = process.env } = {}) {
  if (!snapshot || typeof snapshot.id !== "string" || !JOB_ID_RE.test(snapshot.id)) return false;
  const now = Date.now();
  const createdMs = Number.isFinite(snapshot.created_ms) ? snapshot.created_ms : now;
  const payload = JSON.stringify(snapshot);
  await withRegistry({ workspace, env }, true, (db) => {
    db.prepare(`
      INSERT INTO jobs (id, created_ms, updated_ms, status, payload)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET updated_ms = excluded.updated_ms,
        status = excluded.status, payload = excluded.payload
    `).run(snapshot.id, createdMs, now, String(snapshot.status || "running"), payload);
    pruneJobs(db, now);
  });
  return true;
}

/** Last persisted snapshot for a job id, or null. */
export async function loadJobSnapshot(id, { workspace = workspaceRoot(), env = process.env } = {}) {
  if (typeof id !== "string" || !JOB_ID_RE.test(id)) return null;
  return withRegistry({ workspace, env }, false, (db) => {
    const row = db.prepare("SELECT payload FROM jobs WHERE id = ?").get(id);
    if (!row) return null;
    try {
      return JSON.parse(row.payload);
    } catch {
      return null;
    }
  });
}

/** Open the registry, finish any pending migration and drop stale job snapshots. */
export async function primeRegistry({ workspace = workspaceRoot(), env = process.env } = {}) {
  await withRegistry({ workspace, env }, true, (db) => {
    pruneJobs(db);
  });
}

/* -------------------------------------------------------------------------- */
/* Diagnostics                                                                */
/* -------------------------------------------------------------------------- */

export function describeStore({ workspace = workspaceRoot(), env = process.env } = {}) {
  return {
    workspace,
    plugin_data: pluginDataDir(env),
    global_database: globalDatabasePath(env),
    session_index: sessionIndexPath({ workspace, env }),
    session_database: sessionDatabasePath({ workspace, env }),
    scan_root: scanRoot(env),
    chunk_bytes: CHUNK_BYTES,
    max_inline_bytes: MAX_INLINE_BYTES,
    max_records: MAX_SESSION_RECORDS,
  };
}

function log(message) {
  process.stderr.write(`[imagegen-studio:store] ${redactSecrets(message)}\n`);
}
