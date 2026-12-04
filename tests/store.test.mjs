import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  MAX_JOB_SNAPSHOTS, MAX_SESSION_RECORDS, STATE_URI, assetPathsForInput, assetUri, describeStore,
  getAssetById, globalDatabasePath, listAssets, loadJobSnapshot, loadSessionIndex, primeRegistry,
  readAssetResource, registerAssets, removeAssetRecord, removeAssetRecords, saveJobSnapshot,
  sessionDatabasePath, sessionIndexPath, snapshotState,
} from "../src/store.mjs";

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="3"><rect width="2" height="3"/></svg>');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "imagegen-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "project");
  const scanRoot = join(root, "scan");
  const env = { ZCODE_PLUGIN_DATA: join(root, "data"), IMAGEGEN_SCAN_ROOT: scanRoot };
  await mkdir(workspace, { recursive: true });
  await mkdir(scanRoot, { recursive: true });
  return { root, workspace, scanRoot, env };
}

function record(id, path, { time = 0, ...overrides } = {}) {
  return {
    id, path, createdAt: new Date(1_700_000_000_000 + time).toISOString(),
    format: "png", width: 1, height: 1, bytes: 4, ...overrides,
  };
}

async function writeLegacy(options, assets) {
  const path = sessionIndexPath(options);
  const text = JSON.stringify({ version: 1, workspace: options.workspace, updatedAt: "2020-01-01T00:00:00.000Z", assets });
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return text;
}

async function writeLegacyDatabase(options, name, assets) {
  const path = join(options.env.ZCODE_PLUGIN_DATA, "sessions", name);
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE registry_state (singleton INTEGER PRIMARY KEY, updated_at TEXT NOT NULL, legacy_imported INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE assets (id TEXT PRIMARY KEY, position INTEGER UNIQUE, created_ms INTEGER NOT NULL, path TEXT, payload TEXT NOT NULL);
      INSERT INTO registry_state VALUES (1, '2020-01-01T00:00:00.000Z', 1);
      PRAGMA user_version = 1;
    `);
    const insert = db.prepare("INSERT INTO assets (id, position, created_ms, path, payload) VALUES (?, ?, ?, ?, ?)");
    assets.forEach((asset, index) => insert.run(asset.id, index, Date.parse(asset.createdAt), asset.path, JSON.stringify(asset)));
  } finally {
    db.close();
  }
  return path;
}

const ids = (rows) => rows.map(({ id }) => id);

test("legacy records retain IDs, metadata and resources past the 200-item global gallery window", async (t) => {
  const options = await fixture(t);
  const oldPath = join(options.root, "old-external.txt");
  await writeFile(oldPath, "test");
  const old = record("old_asset", oldPath, { extraLegacyMetadata: "untouched" });
  const legacyOnly = record("other_legacy", join(options.root, "other-external.txt"), { time: 1 });
  await writeFile(legacyOnly.path, "other");
  const original = await writeLegacy(options, [legacyOnly, old]);
  assert.match(sessionIndexPath(options), /\.json$/);
  assert.match(sessionDatabasePath(options), /\.sqlite$/);
  assert.equal(describeStore(options).global_database, globalDatabasePath(options.env));
  assert.equal(describeStore(options).session_index, sessionIndexPath(options));
  assert.equal(describeStore(options).session_database, sessionDatabasePath(options));

  const imported = await loadSessionIndex(options);
  assert.deepEqual(ids(imported.assets), [legacyOnly.id, old.id]);
  const additions = Array.from({ length: 205 }, (_, i) => record(
    `recent_${i}`, join(options.workspace, `file-${i}.txt`),
    { time: i + 2, format: i % 2 ? "gif" : "png", prompt: i === 204 ? "Index Needle" : "" },
  ));
  const registered = await registerAssets(additions, options);
  assert.equal(registered.assets.length, MAX_SESSION_RECORDS);
  const result = await listAssets({ ...options, limit: 800 });
  assert.equal(result.indexPath, globalDatabasePath(options.env));
  assert.equal(result.total, 207);
  assert.deepEqual(ids(result.assets), additions.slice(-200).reverse().map(({ id }) => id));
  const filtered = await listAssets({ ...options, kind: "image", query: "needle", limit: 1 });
  assert.deepEqual(ids(filtered.assets), ["recent_204"]);
  assert.equal(filtered.total, 1);
  const state = await snapshotState(options);
  assert.equal(state.count, MAX_SESSION_RECORDS);
  assert.equal(state.total, 207);
  assert.deepEqual(ids(state.assets), ids(result.assets));
  assert.deepEqual(JSON.parse((await readAssetResource(STATE_URI, options)).contents[0].text), state);

  const lookup = await getAssetById(old.id, options);
  assert.equal(lookup.uri, assetUri(old.id));
  assert.equal(lookup.path, oldPath);
  assert.equal(lookup.extraLegacyMetadata, old.extraLegacyMetadata);
  assert.equal(lookup.source, "imported");
  assert.equal((await getAssetById("recent_0", options)).id, "recent_0");
  const [resource] = (await readAssetResource(assetUri(old.id), options)).contents;
  assert.equal(resource.uri, assetUri(old.id));
  assert.equal(Buffer.from(resource.blob, "base64").toString(), "test");
  const paths = await assetPathsForInput(options);
  assert.equal(paths.length, 207);
  assert.ok(paths.includes(oldPath));
  const other = { ...options, workspace: join(options.root, "other-project") };
  assert.equal((await getAssetById(old.id, other)).id, old.id, "the registry is global across workspaces");
  assert.equal((await assetPathsForInput(other)).length, 207);
  if (process.platform === "win32") {
    assert.equal((await getAssetById(old.id, { ...options, workspace: options.workspace.toUpperCase() })).path, oldPath);
  }
  assert.equal(await readFile(sessionIndexPath(options), "utf8"), original);

  assert.deepEqual(await removeAssetRecord(old.id, { ...options, deleteFile: true }), {
    removed: true, id: old.id, deleted_file: true, reason: null,
  });
  assert.equal(await getAssetById(old.id, options), null);
  assert.ok(!(await assetPathsForInput(options)).includes(oldPath));
  await assert.rejects(readAssetResource(assetUri(old.id), options), { code: "ASSET_NOT_FOUND" });
  await assert.rejects(readFile(oldPath), { code: "ENOENT" });
  assert.equal(await readFile(sessionIndexPath(options), "utf8"), original);
  assert.equal(await getAssetById(old.id, options), null, "completed migrations never resurrect removed rows");
});

test("two legacy SQLite files and one JSON file merge with path and id deduplication", async (t) => {
  const options = await fixture(t);
  const shared = join(options.root, "shared.txt");
  const sqliteOnly = join(options.root, "sqlite-only.txt");
  const jsonOnly = join(options.root, "json-only.txt");
  for (const path of [shared, sqliteOnly, jsonOnly]) await writeFile(path, "fixture");
  const sqliteA = await writeLegacyDatabase(options, "a.sqlite", [
    record("sqlite_shared", shared, { prompt: "from sqlite" }),
    record("sqlite_missing", join(options.root, "missing.txt")),
  ]);
  const sqliteB = await writeLegacyDatabase(options, "b.sqlite", [
    record("sqlite_duplicate", shared),
    record("sqlite_only", sqliteOnly, { time: 2 }),
  ]);
  await writeLegacy(options, [
    record("json_duplicate", shared),
    record("json_only", jsonOnly, { time: 3 }),
  ]);

  const all = await listAssets({ ...options, limit: 200 });
  assert.equal(all.total, 3);
  const sharedOwner = await getAssetById("sqlite_shared", options) ? "sqlite_shared" : "json_duplicate";
  assert.deepEqual(new Set(ids(all.assets)), new Set([sharedOwner, "sqlite_only", "json_only"]));
  assert.equal((await getAssetById(sharedOwner, options)).path, shared);
  assert.equal(await getAssetById("sqlite_duplicate", options), null);
  assert.equal(await getAssetById(sharedOwner === "sqlite_shared" ? "json_duplicate" : "sqlite_shared", options), null);
  assert.equal(await getAssetById("sqlite_missing", options), null);
  assert.ok(all.assets.every((asset) => asset.source === "imported"));
  for (const path of [sqliteA, sqliteB, sessionIndexPath(options)]) assert.ok((await stat(path)).isFile());
});

test("first migration scans only direct generated-images files and validates image bytes", async (t) => {
  const options = await fixture(t);
  const generatedA = join(options.scanRoot, "workspace-a", "generated-images");
  const generatedB = join(options.scanRoot, "workspace-b", "generated-images");
  await mkdir(generatedA, { recursive: true });
  await mkdir(generatedB, { recursive: true });
  await mkdir(join(generatedA, "nested"), { recursive: true });
  await writeFile(join(generatedA, "image.svg"), SVG);
  await writeFile(join(generatedA, "notes.txt"), "not an image");
  await writeFile(join(generatedA, "nested", "ignored.svg"), SVG);
  await writeFile(join(generatedB, "second.svg"), SVG);
  await writeFile(join(options.scanRoot, "root.svg"), SVG);

  const first = await listAssets(options);
  assert.equal(first.total, 2);
  assert.ok(first.assets.every((asset) => asset.source === "scanned" && asset.prompt === ""));
  assert.ok(first.assets.every((asset) => asset.format === "svg" && asset.width === 2 && asset.height === 3));
  assert.deepEqual(new Set(first.assets.map((asset) => asset.workspace)), new Set([
    join(options.scanRoot, "workspace-a"), join(options.scanRoot, "workspace-b"),
  ]));

  await writeFile(join(generatedA, "late.svg"), SVG);
  const second = await listAssets(options);
  assert.equal(second.total, 2, "the migrated marker prevents later rescanning");
});

test("a failed migration rolls back every inserted row and leaves migrated=0", async (t) => {
  const options = await fixture(t);
  const prior = record("prior_write", join(options.workspace, "prior.txt"));
  await registerAssets([prior], options);
  // Reset to a pre-migration global database with an injection trigger.
  await rm(globalDatabasePath(options.env), { force: true });
  const first = record("legacy_first", join(options.workspace, "first.txt"));
  const second = record("legacy_second", join(options.workspace, "second.txt"));
  for (const item of [prior, first, second]) await writeFile(item.path, "fixture");
  await writeLegacy(options, [first, second]);
  await mkdir(dirname(globalDatabasePath(options.env)), { recursive: true });
  const db = new DatabaseSync(globalDatabasePath(options.env));
  try {
    db.exec(`
      CREATE TABLE registry_state (singleton INTEGER PRIMARY KEY, updated_at TEXT NOT NULL, legacy_imported INTEGER NOT NULL DEFAULT 0, migrated INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE assets (id TEXT PRIMARY KEY, position INTEGER UNIQUE, created_ms INTEGER NOT NULL, path TEXT, payload TEXT NOT NULL, workspace TEXT, source TEXT NOT NULL DEFAULT 'generated');
      CREATE UNIQUE INDEX assets_path ON assets(path) WHERE path IS NOT NULL;
      INSERT INTO registry_state VALUES (1, '2020-01-01T00:00:00.000Z', 0, 0);
      PRAGMA user_version = 2;
      CREATE TRIGGER fail_import BEFORE INSERT ON assets WHEN NEW.id = 'legacy_second'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END;
    `);
    db.prepare("INSERT INTO assets (id, position, created_ms, path, payload, workspace, source) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(prior.id, 1, Date.parse(prior.createdAt), prior.path, JSON.stringify(prior), options.workspace, "generated");
    await assert.rejects(loadSessionIndex(options), { code: "INDEX_READ" });
    assert.deepEqual(ids(db.prepare("SELECT id FROM assets").all()), [prior.id]);
    assert.equal(db.prepare("SELECT migrated FROM registry_state").get().migrated, 0);
    db.exec("DROP TRIGGER fail_import");
    assert.deepEqual(new Set(ids((await loadSessionIndex(options)).assets)), new Set([prior.id, first.id, second.id]));
    assert.equal(db.prepare("SELECT migrated FROM registry_state").get().migrated, 1);
  } finally {
    db.close();
  }
});

test("removeAssetRecords deletes registered files outside the workspace and classifies failures", async (t) => {
  const options = await fixture(t);
  const external = join(options.root, "outside.txt");
  const missing = join(options.root, "missing.txt");
  const directory = join(options.root, "directory");
  await writeFile(external, "delete me");
  await mkdir(directory);
  await registerAssets([
    record("external_file", external),
    record("missing_file", missing),
    record("directory_path", directory),
  ], options);

  const results = await removeAssetRecords(["external_file", "missing_file", "directory_path", "unknown_id"], options);
  assert.deepEqual(results, [
    { id: "external_file", removed: true, deleted_file: true, reason: null },
    { id: "missing_file", removed: true, deleted_file: false, reason: "missing" },
    { id: "directory_path", removed: true, deleted_file: false, reason: "not_a_file" },
    { id: "unknown_id", removed: false, deleted_file: false, reason: "not_found" },
  ]);
  await assert.rejects(readFile(external), { code: "ENOENT" });
  assert.equal(await getAssetById("external_file", options), null);
  assert.equal(await getAssetById("missing_file", options), null);
  assert.equal(await getAssetById("directory_path", options), null);
});

test("a failed disk unlink keeps the registry record for a later retry", async (t) => {
  const options = await fixture(t);
  const path = join(options.root, "locked.txt");
  await writeFile(path, "keep until unlocked");
  await registerAssets([record("locked_file", path)], options);
  const [result] = await removeAssetRecords(["locked_file"], {
    ...options,
    unlinkFile: async () => { throw Object.assign(new Error("fixture lock"), { code: "EPERM" }); },
  });
  assert.deepEqual(result, { id: "locked_file", removed: false, deleted_file: false, reason: "delete_failed" });
  assert.equal((await getAssetById("locked_file", options)).id, "locked_file");
  assert.equal(await readFile(path, "utf8"), "keep until unlocked");
  const [retried] = await removeAssetRecords(["locked_file"], options);
  assert.deepEqual(retried, { id: "locked_file", removed: true, deleted_file: true, reason: null });
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("listAssets applies offset pagination after global recency ordering", async (t) => {
  const options = await fixture(t);
  await registerAssets(Array.from({ length: 5 }, (_, index) => record(
    `page_${index}`, join(options.workspace, `page-${index}.txt`), { time: index },
  )), options);
  const pages = [];
  for (const offset of [0, 2, 4]) pages.push(await listAssets({ ...options, limit: 2, offset }));
  assert.deepEqual(pages.map((page) => page.total), [5, 5, 5]);
  assert.deepEqual(pages.map((page) => ids(page.assets)), [["page_4", "page_3"], ["page_2", "page_1"], ["page_0"]]);
});

const workerCode = `
  import { join } from "node:path";
  import { registerAssets } from ${JSON.stringify(new URL("../src/store.mjs", import.meta.url).href)};
  const [options, worker] = process.argv.slice(1).map(JSON.parse);
  await new Promise((resolve) => { process.once("message", resolve); process.send("ready"); });
  for (let batch = 0; batch < 6; batch += 1) {
    await registerAssets(Array.from({ length: 12 }, (_, i) => {
      const id = \`worker_\${worker}_\${batch}_\${i}\`;
      return { id, path: join(options.workspace, id + ".txt"), format: "png" };
    }), options);
  }
  process.disconnect();
`;

function startWorker(t, options, worker) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode, JSON.stringify(options), String(worker)], {
    stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  let signalReady;
  const ready = new Promise((resolve) => { signalReady = resolve; });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Worker ${worker} failed (${code ?? signal}): ${stderr}`));
    });
  });
  child.once("message", (message) => { if (message === "ready") signalReady(); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done.catch(() => {});
  });
  return { child, ready: Promise.race([ready, done]), done };
}

test("independent processes migrate once and write to the same global database without lost records", { timeout: 30_000 }, async (t) => {
  const options = await fixture(t);
  const old = record("legacy_shared", join(options.workspace, "shared.txt"));
  await writeFile(old.path, "fixture");
  const original = await writeLegacy(options, [old]);
  const workers = Array.from({ length: 5 }, (_, worker) => startWorker(t, options, worker));
  const writes = Promise.all(workers.map(({ done }) => done));
  await Promise.race([Promise.all(workers.map(({ ready }) => ready)), writes]);
  for (const { child } of workers) child.send("start");
  await writes;

  const expected = new Set([old.path]);
  for (let worker = 0; worker < workers.length; worker += 1) {
    for (let batch = 0; batch < 6; batch += 1) {
      for (let i = 0; i < 12; i += 1) expected.add(join(options.workspace, `worker_${worker}_${batch}_${i}.txt`));
    }
  }
  const paths = await assetPathsForInput(options);
  assert.equal(paths.length, expected.size);
  assert.deepEqual(new Set(paths), expected);
  assert.equal((await snapshotState(options)).total, expected.size);
  assert.equal((await getAssetById(old.id, options)).path, old.path);
  assert.equal(await readFile(sessionIndexPath(options), "utf8"), original);
  const db = new DatabaseSync(globalDatabasePath(options.env));
  try {
    assert.equal(db.prepare("SELECT migrated FROM registry_state").get().migrated, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM assets WHERE id = ?").get(old.id).count, 1);
  } finally {
    db.close();
  }
});

/* -------------------------------------------------------------------------- */
/* Job snapshots + WAL                                                        */
/* -------------------------------------------------------------------------- */

test("job snapshots round-trip, reject bad ids and the database runs in WAL mode", async (t) => {
  const options = await fixture(t);
  const snapshot = {
    id: "job_abc123",
    status: "running",
    kind: "generate",
    count: 2,
    prompt: "persisted job",
    slots: [{ status: "done", asset: { id: "img_1" } }, { status: "pending" }],
    created_ms: 1_700_000_000_000,
    finished_ms: null,
  };
  assert.equal(await saveJobSnapshot(snapshot, options), true);
  assert.deepEqual(await loadJobSnapshot("job_abc123", options), snapshot);
  assert.equal(await loadJobSnapshot("job_missing", options), null);
  assert.equal(await saveJobSnapshot({ id: "not a job id" }, options), false);
  assert.equal(await loadJobSnapshot("not a job id", options), null);

  // A later state replaces the earlier one instead of duplicating the row.
  await saveJobSnapshot({ ...snapshot, status: "done", finished_ms: 1_700_000_000_500 }, options);
  assert.equal((await loadJobSnapshot("job_abc123", options)).status, "done");

  const db = new DatabaseSync(globalDatabasePath(options.env));
  try {
    assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM jobs").get().count, 1);
  } finally {
    db.close();
  }

  // primeRegistry is the startup warm-up path: it must be safe on a fresh store.
  const primed = await fixture(t);
  await primeRegistry(primed);
  assert.equal(await loadJobSnapshot("job_abc123", primed), null);
});

test("job snapshots are capped at the newest MAX_JOB_SNAPSHOTS rows", async (t) => {
  const options = await fixture(t);
  for (let index = 0; index < MAX_JOB_SNAPSHOTS + 5; index += 1) {
    await saveJobSnapshot({ id: `job_cap_${index}`, status: "done", slots: [] }, options);
  }
  const db = new DatabaseSync(globalDatabasePath(options.env));
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM jobs").get().count, MAX_JOB_SNAPSHOTS);
  } finally {
    db.close();
  }
  assert.equal(await loadJobSnapshot("job_cap_0", options), null, "the oldest snapshot is pruned first");
  assert.ok(await loadJobSnapshot(`job_cap_${MAX_JOB_SNAPSHOTS + 4}`, options));
});
