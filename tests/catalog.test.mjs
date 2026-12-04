// Catalog cache, deterministic routing and 503 self-healing tests.
//
// The provider is a fetch stub: no network, no real catalog file and no real
// API key ever leaves the temporary directory created per test.

import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  CATALOG_TTL_MS,
  REFRESH_COOLDOWN_MS,
  catalogCachePath,
  clearCatalogCache,
  filterImageModels,
  getCatalog,
  isModelUnavailableError,
  parseModelsPayload,
  refreshCatalog,
  resetCatalogForTests,
  resolveModel,
  routeModel,
} from "../src/catalog.mjs";
import { resetConfigForTests } from "../src/config.mjs";
import { generateStill } from "../src/client.mjs";

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const BASE_URL = "https://mock-provider.test/v1";
const API_KEY = "sk-test-0123456789abcdef";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const typeAndData = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function makePng({ width = 8, height = 6 } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < width * 4; x += 1) raw[y * stride + 1 + x] = (x * 13 + y * 29) & 0xff;
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const PNG = makePng();

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function modelsPayload(ids) {
  return { object: "list", data: ids.map((id) => ({ id, object: "model" })) };
}

function makeCatalog(ids, { fetchedAt = Date.now() } = {}) {
  return {
    baseUrl: BASE_URL,
    fetchedAt,
    models: ids.map((id) => ({ id })),
    source: "test",
    error: null,
  };
}

async function waitFor(predicate, { timeoutMs = 5000, label = "condition" } = {}) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
}

let fixture = null;
let originalFetch = globalThis.fetch;

beforeEach(async () => {
  originalFetch = globalThis.fetch;
  const root = await mkdtemp(join(tmpdir(), "imagegen-catalog-"));
  const pluginData = join(root, "plugin-data");
  const workspace = join(root, "workspace");
  await mkdir(pluginData, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const providerConfigPath = join(root, "provider.json");
  await writeFile(
    providerConfigPath,
    `${JSON.stringify({ base_url: BASE_URL, api_key: API_KEY, models: [] }, null, 2)}\n`,
    "utf8",
  );

  for (const key of [
    "IMAGEGEN_DEFAULT_MODE",
    "IMAGEGEN_MODE",
    "IMAGEGEN_DEFAULT_SIZE",
    "IMAGEGEN_DEFAULT_QUALITY",
    "IMAGEGEN_DEFAULT_OUTPUT_FORMAT",
    "IMAGEGEN_MAX_CONCURRENCY",
    "IMAGEGEN_OPERATION_TIMEOUT_MS",
    "NODE_USE_ENV_PROXY",
  ]) {
    delete process.env[key];
  }
  process.env.IMAGEGEN_PROVIDER_CONFIG = providerConfigPath;
  process.env.IMAGEGEN_STUDIO_BASE_URL = BASE_URL;
  process.env.IMAGEGEN_API_KEY = API_KEY;
  process.env.ZCODE_PLUGIN_DATA = pluginData;
  process.env.ZCODE_WORKSPACE_ROOT = workspace;

  resetConfigForTests();
  resetCatalogForTests();
  fixture = { root, pluginData, workspace, providerConfigPath };
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  resetConfigForTests();
  resetCatalogForTests();
  if (fixture) await rm(fixture.root, { recursive: true, force: true });
  fixture = null;
});

async function writeDiskCatalog(ids, fetchedAt) {
  await writeFile(
    join(fixture.pluginData, "catalog-cache.json"),
    `${JSON.stringify({ version: 1, baseUrl: BASE_URL, fetchedAt, models: ids.map((id) => ({ id })) }, null, 2)}\n`,
    "utf8",
  );
}

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const record = { url: String(url), method: options.method || "GET", body: options.body };
    calls.push(record);
    return handler(record, calls.length);
  };
  return calls;
}

/* -------------------------------------------------------------------------- */
/* Constants and cache location                                               */
/* -------------------------------------------------------------------------- */

test("catalog constants pin the 24 h TTL and the 60 s refresh cooldown", () => {
  assert.equal(CATALOG_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(CATALOG_TTL_MS, 86_400_000);
  assert.equal(REFRESH_COOLDOWN_MS, 60_000);
});

test("catalogCachePath honours ZCODE_PLUGIN_DATA and falls back to the user data dir", () => {
  const configured = join(tmpdir(), "imagegen-plugin-data");
  assert.equal(catalogCachePath({ ZCODE_PLUGIN_DATA: configured }), join(configured, "catalog-cache.json"));
  assert.equal(
    catalogCachePath({}),
    join(homedir(), ".zcode", "private", "imagegen", "catalog-cache.json"),
  );
});

/* -------------------------------------------------------------------------- */
/* Model payload parsing                                                      */
/* -------------------------------------------------------------------------- */

test("parseModelsPayload accepts every relay shape, dedupes ids and keeps endpoints", () => {
  const parsed = parseModelsPayload({
    data: [
      { id: "gpt-image-2.6-flare" },
      { id: "gpt-image-2.6-flare" },
      { name: "gpt-image-2.6-gif" },
      { id: "text-embedding-3-small" },
      { id: "vendor-image-model", endpoints: ["image-generation"] },
    ],
  });
  assert.deepEqual(parsed.map((entry) => entry.id), [
    "gpt-image-2.6-flare",
    "gpt-image-2.6-gif",
    "text-embedding-3-small",
    "vendor-image-model",
  ]);
  assert.deepEqual(parsed[3].endpoints, ["image-generation"]);
  assert.deepEqual(parseModelsPayload({ models: [{ id: "gpt-image-2.6-flare" }] }).map((entry) => entry.id), [
    "gpt-image-2.6-flare",
  ]);
  assert.deepEqual(parseModelsPayload(null), []);
  assert.deepEqual(parseModelsPayload({ data: [] }), []);
});

test("filterImageModels keeps image-capable ids and falls back to the full list", () => {
  const parsed = parseModelsPayload({ data: [{ id: "gpt-image-2.6-flare" }, { id: "text-embedding-3" }] });
  assert.deepEqual(filterImageModels(parsed).map((entry) => entry.id), ["gpt-image-2.6-flare"]);
  const noHints = [{ id: "alpha" }, { id: "beta" }];
  assert.deepEqual(filterImageModels(noHints), noHints);
  assert.deepEqual(filterImageModels([{ id: "vendor-model", endpoints: ["image-generation"] }]), [
    { id: "vendor-model", endpoints: ["image-generation"] },
  ]);
});

/* -------------------------------------------------------------------------- */
/* L2 disk cache and L1 memory cache                                          */
/* -------------------------------------------------------------------------- */

test("L2 disk cache within the 24 h TTL is served as fresh with zero network calls", async () => {
  const ids = ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.6-gif"];
  await writeDiskCatalog(ids, Date.now() - 1000);
  const calls = stubFetch(() => {
    throw new Error("network must not be used for a fresh L2 catalog");
  });

  const view = await getCatalog();
  assert.equal(view.source, "disk");
  assert.equal(view.stale, false);
  assert.equal(view.fetchedAt, JSON.parse(await readFile(join(fixture.pluginData, "catalog-cache.json"), "utf8")).fetchedAt);
  assert.deepEqual(view.models.map((entry) => entry.id), ids);
  assert.ok(view.ageMs >= 900 && view.ageMs < CATALOG_TTL_MS);
  assert.equal(calls.length, 0);

  const again = await getCatalog();
  assert.equal(again.source, "disk");
  assert.equal(again.fetchedAt, view.fetchedAt);
  assert.equal(calls.length, 0);
});

test("L1 memory cache absorbs repeated reads after a network refresh", async () => {
  const ids = ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"];
  const calls = stubFetch(() => jsonResponse(modelsPayload(ids)));

  const refreshed = await refreshCatalog({ force: true, reason: "test" });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.code, "OK");
  assert.equal(refreshed.count, 2);
  assert.equal(calls.length, 1);

  const first = await getCatalog();
  assert.equal(first.source, "network");
  assert.equal(first.stale, false);
  assert.deepEqual(first.models.map((entry) => entry.id), ids);

  for (let index = 0; index < 5; index += 1) {
    const repeated = await getCatalog();
    assert.equal(repeated.source, "network");
    assert.equal(repeated.fetchedAt, first.fetchedAt);
  }
  assert.equal(calls.length, 1, "L1 hits must never touch the network");

  // The successful refresh was persisted for the next process.
  const onDisk = JSON.parse(await readFile(catalogCachePath(), "utf8"));
  assert.equal(onDisk.baseUrl, BASE_URL);
  assert.deepEqual(onDisk.models.map((entry) => entry.id), ids);
  assert.equal(onDisk.version, 1);
});

test("clearCatalogCache drops L1 so the next read uses the persisted catalog without network", async () => {
  const ids = ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"];
  const calls = stubFetch(() => jsonResponse(modelsPayload(ids)));
  await refreshCatalog({ force: true, reason: "test" });
  assert.equal((await getCatalog()).source, "network");
  clearCatalogCache();
  const view = await getCatalog();
  assert.equal(view.source, "disk");
  assert.deepEqual(view.models.map((entry) => entry.id), ids);
  assert.equal(calls.length, 1);
});

test("stale L2 disk cache is returned without network by default; explicit autoRefresh still revalidates", async () => {
  const staleIds = ["gpt-image-2.6-flare"];
  const freshIds = ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare-2k"];
  const staleAge = CATALOG_TTL_MS + 5 * 60 * 1000;
  await writeDiskCatalog(staleIds, Date.now() - staleAge);

  let releaseFetch;
  const fetchStarted = new Promise((resolvePromise) => {
    releaseFetch = resolvePromise;
  });
  const calls = stubFetch(() => {
    releaseFetch();
    return jsonResponse(modelsPayload(freshIds));
  });

  const view = await getCatalog();
  assert.equal(view.source, "disk");
  assert.equal(view.stale, true, "a catalog older than 24 h must be flagged stale");
  assert.deepEqual(view.models.map((entry) => entry.id), staleIds);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 0, "default catalog reads must never probe the provider");

  await getCatalog({ autoRefresh: true });
  await fetchStarted;
  await waitFor(async () => {
    const latest = await getCatalog({ autoRefresh: false });
    return latest.source === "network" && latest.models.length === freshIds.length;
  }, { label: "explicit background refresh to replace the stale catalog" });

  const latest = await getCatalog({ autoRefresh: false });
  assert.equal(latest.stale, false);
  assert.deepEqual(latest.models.map((entry) => entry.id), freshIds);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/models"));

  await refreshCatalog({ reason: "test-await-background" });
  const onDisk = JSON.parse(await readFile(join(fixture.pluginData, "catalog-cache.json"), "utf8"));
  assert.ok(onDisk.fetchedAt > Date.now() - 60_000, "refresh must persist a new fetchedAt");
  assert.equal(onDisk.source, "network");
});

test("refreshCatalog is debounced for 60 s and force bypasses the cooldown", async () => {
  const calls = stubFetch(() => jsonResponse(modelsPayload(["gpt-image-2.6-flare"])));

  const first = await refreshCatalog({ force: true, reason: "manual" });
  assert.equal(first.ok, true);
  assert.equal(calls.length, 1);

  const second = await refreshCatalog({ reason: "model-unavailable" });
  assert.equal(second.ok, false);
  assert.equal(second.skipped, true);
  assert.equal(second.code, "COOLDOWN");
  assert.ok(second.retry_after_ms > 0, "a fresh refresh must still report a positive retry window");
  assert.ok(second.retry_after_ms <= REFRESH_COOLDOWN_MS);
  assert.equal(calls.length, 1, "a debounced refresh must not hit /models");

  const forced = await refreshCatalog({ force: true, reason: "forced" });
  assert.equal(forced.ok, true);
  assert.equal(calls.length, 2);
});

test("refreshCatalog reports network and auth failures without throwing", async () => {
  stubFetch(() => {
    throw new TypeError("fetch failed");
  });
  const network = await refreshCatalog({ force: true, reason: "test" });
  assert.equal(network.ok, false);
  assert.equal(network.code, "NETWORK");
  assert.match(network.error, /Cannot reach mock-provider\.test/);

  resetCatalogForTests();
  stubFetch(() => jsonResponse({ error: { message: "invalid api key" } }, 401));
  const auth = await refreshCatalog({ force: true, reason: "test" });
  assert.equal(auth.ok, false);
  assert.equal(auth.code, "AUTH");
  assert.equal(auth.status, 401);
});

/* -------------------------------------------------------------------------- */
/* Deterministic routing                                                      */
/* -------------------------------------------------------------------------- */

const FULL_CATALOG_IDS = [
  "gpt-image-2.6-flare",
  "gpt-image-2.6-sunburst",
  "gpt-image-2.6-flare-2k",
  "gpt-image-2.6-sunburst-2k",
  "gpt-image-2.6-flare-4k",
  "gpt-image-2.6-sunburst-4k",
  "gpt-image-2.6-gif",
  "gpt-image-2.6-flare-count",
  "gpt-image-2-count",
];

test("routeModel maps fast/quality/2k/4k to the expected model ids", () => {
  const catalog = makeCatalog(FULL_CATALOG_IDS);

  const fast = routeModel(catalog, { intent: "image", mode: "fast", resolution: "1k" });
  assert.equal(fast.model, "gpt-image-2.6-flare");
  assert.equal(fast.outputFormat, null);
  assert.equal(fast.isFallback, false);
  assert.equal(fast.catalogSource, "test");

  const quality = routeModel(catalog, { intent: "image", mode: "quality", resolution: "1k" });
  assert.equal(quality.model, "gpt-image-2.6-sunburst");
  assert.equal(quality.isFallback, false);

  const fast2k = routeModel(catalog, { intent: "image", mode: "fast", resolution: "2k" });
  assert.equal(fast2k.model, "gpt-image-2.6-flare-2k");
  assert.equal(fast2k.resolution, "2k");
  assert.equal(fast2k.isFallback, false);

  const quality4k = routeModel(catalog, { intent: "image", mode: "quality", resolution: "4k" });
  assert.equal(quality4k.model, "gpt-image-2.6-sunburst-4k");
  assert.equal(quality4k.isFallback, false);

  // Unknown/absent enum values normalise to the safe defaults.
  const defaulted = routeModel(catalog, {});
  assert.equal(defaulted.mode, "fast");
  assert.equal(defaulted.resolution, "1k");
  assert.equal(defaulted.model, "gpt-image-2.6-flare");
});

test("routeModel prefers higher versions and never routes to -count variants", () => {
  const catalog = makeCatalog([
    "gpt-image-2-flare",
    "gpt-image-2.5-flare",
    "gpt-image-2.6-flare",
    "gpt-image-2.6-flare-count",
  ]);
  const route = routeModel(catalog, { intent: "image", mode: "fast" });
  assert.equal(route.model, "gpt-image-2.6-flare");
  assert.ok(!route.model.includes("count"));
});

test("routeModel flags a missing resolution as a fallback with a human-readable note", () => {
  const catalog = makeCatalog(["gpt-image-2.6-flare", "gpt-image-2.6-flare-2k"]);
  const route = routeModel(catalog, { intent: "image", mode: "fast", resolution: "4k" });
  assert.equal(route.model, "gpt-image-2.6-flare");
  assert.equal(route.isFallback, true);
  assert.match(route.notes.join(" "), /Requested resolution 4k is not available/);
});

test("routeModel treats a base-model 2k fallback as normal without a warning note", () => {
  const catalog = makeCatalog(["gpt-image-2.6-sunburst"]);
  const route = routeModel(catalog, { intent: "image", mode: "quality", resolution: "2k" });
  assert.equal(route.model, "gpt-image-2.6-sunburst");
  assert.equal(route.isFallback, true);
  assert.doesNotMatch(route.notes.join(" "), /Requested resolution 2k is not available/);
});

test("routeModel routes GIF intent to a dedicated gif model with output_format=gif", () => {
  const catalog = makeCatalog(FULL_CATALOG_IDS);
  const route = routeModel(catalog, { intent: "gif" });
  assert.equal(route.model, "gpt-image-2.6-gif");
  assert.equal(route.outputFormat, "gif");
  assert.equal(route.output_format, "gif");
  assert.equal(route.isFallback, false);
});

test("routeModel degrades to flare + output_format=gif when no gif model exists", () => {
  const catalog = makeCatalog(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]);

  const fast = routeModel(catalog, { intent: "gif", mode: "fast" });
  assert.equal(fast.model, "gpt-image-2.6-flare");
  assert.equal(fast.outputFormat, "gif");
  assert.equal(fast.output_format, "gif");
  assert.equal(fast.isFallback, true);
  assert.match(fast.notes.join(" "), /No dedicated GIF model in the catalog/);
  assert.match(fast.notes.join(" "), /output_format=gif/);

  const quality = routeModel(catalog, { intent: "gif", mode: "quality" });
  assert.equal(quality.model, "gpt-image-2.6-sunburst");
  assert.equal(quality.outputFormat, "gif");
});

test("routeModel honours explicit models, unknown models and exclusions", () => {
  const catalog = makeCatalog(FULL_CATALOG_IDS);

  const explicit = routeModel(catalog, { intent: "image", explicitModel: "gpt-image-2.6-sunburst-4k" });
  assert.equal(explicit.model, "gpt-image-2.6-sunburst-4k");
  assert.deepEqual(explicit.notes, []);
  assert.equal(explicit.isFallback, false);

  const unknown = routeModel(catalog, { intent: "image", explicitModel: "vendor-image-v9" });
  assert.equal(unknown.model, "vendor-image-v9");
  assert.equal(unknown.isFallback, true);
  assert.match(unknown.notes.join(" "), /not in the current catalog/);

  const gifExplicit = routeModel(catalog, { intent: "gif", explicitModel: "gpt-image-2.6-flare" });
  assert.equal(gifExplicit.model, "gpt-image-2.6-flare");
  assert.equal(gifExplicit.outputFormat, "gif");
  assert.equal(gifExplicit.isFallback, true);

  const excluded = routeModel(catalog, {
    intent: "image",
    mode: "fast",
    excludeModels: ["gpt-image-2.6-flare"],
  });
  assert.notEqual(excluded.model, "gpt-image-2.6-flare");
  assert.equal(excluded.isFallback, true);

  assert.throws(
    () => routeModel([], { intent: "image" }),
    (error) => {
      assert.equal(error.code, "NO_MODELS");
      return true;
    },
  );
});

test("resolveModel accepts a preloaded catalog snapshot", async () => {
  const route = await resolveModel({
    catalog: makeCatalog(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]),
    intent: "image",
    mode: "quality",
    resolution: "1k",
  });
  assert.equal(route.model, "gpt-image-2.6-sunburst");
});

/* -------------------------------------------------------------------------- */
/* Model-unavailable classification                                           */
/* -------------------------------------------------------------------------- */

test("isModelUnavailableError requires model-specific evidence", () => {
  assert.equal(isModelUnavailableError({ status: 503 }), false);
  assert.equal(isModelUnavailableError({ status: 404 }), false);
  assert.equal(isModelUnavailableError({ status: 503, message: "no available channel" }), true);
  assert.equal(isModelUnavailableError({ status: 429, message: "no available channel" }), false);
  assert.equal(isModelUnavailableError({ code: "MODEL_UNAVAILABLE" }), true);
  assert.equal(isModelUnavailableError({ message: "model_not_found" }), true);
  assert.equal(isModelUnavailableError({ message: "The model does not exist" }), true);
  assert.equal(isModelUnavailableError({ providerMessage: "无可用渠道" }), true);
  assert.equal(isModelUnavailableError({ message: "模型 gpt-image 不存在" }), true);
  assert.equal(isModelUnavailableError("model not supported"), true);
  assert.equal(isModelUnavailableError({ status: 500, message: "internal error" }), false);
  assert.equal(isModelUnavailableError({ status: 401, message: "bad key" }), false);
  assert.equal(isModelUnavailableError(null), false);
});

/* -------------------------------------------------------------------------- */
/* 503 self-healing                                                           */
/* -------------------------------------------------------------------------- */

test("a 503 model_not_found downgrades once using only the cached catalog", async () => {
  await writeDiskCatalog(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"], Date.now() - 1000);

  let modelsCalls = 0;
  const generationBodies = [];
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.endsWith("/models")) {
      modelsCalls += 1;
      return jsonResponse(modelsPayload(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]));
    }
    if (href.endsWith("/images/generations")) {
      const body = JSON.parse(options.body);
      generationBodies.push(body);
      if (body.model === "gpt-image-2.6-flare") {
        return jsonResponse(
          { error: { message: "model_not_found", type: "invalid_request_error", code: "model_not_found" } },
          503,
        );
      }
      return jsonResponse({ data: [{ b64_json: PNG.toString("base64") }] });
    }
    throw new Error(`unexpected fetch: ${href}`);
  };

  const settlements = [];
  const result = await generateStill({
    prompt: "a red fox in snow",
    mode: "fast",
    onVariantSettled: (index, outcome) => { settlements.push({ index, outcome }); },
  });

  assert.equal(result.model, "gpt-image-2.6-sunburst");
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].meta.format, "png");
  assert.equal(result.images[0].meta.width, 8);
  assert.equal(result.images[0].meta.height, 6);
  assert.equal(modelsCalls, 0, "model-unavailable healing must not refresh /models");
  assert.deepEqual(generationBodies.map((body) => body.model), [
    "gpt-image-2.6-flare",
    "gpt-image-2.6-sunburst",
  ]);
  assert.match(result.fallbackNote, /"gpt-image-2.6-flare" was unavailable/);
  assert.match(result.fallbackNote, /from the cached catalog/);
  assert.match(result.fallbackNote, /retried once with "gpt-image-2\.6-sunburst"/);
  assert.equal(result.route.model, "gpt-image-2.6-sunburst");
  assert.equal(result.requestedModel, null);
  assert.ok(Array.isArray(result.notes));
  assert.equal(settlements.length, 1, "the initial model-unavailable outcome is deferred until the retry settles");
  assert.equal(settlements[0].index, 0);
  assert.equal(settlements[0].outcome.status, "fulfilled");
  assert.equal(settlements[0].outcome.value.model, "gpt-image-2.6-sunburst");
});

test("a hard 503 with no alternative model surfaces the provider error", async () => {
  await writeDiskCatalog(["gpt-image-2.6-flare"], Date.now() - 1000);
  let modelsCalls = 0;
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.endsWith("/models")) {
      modelsCalls += 1;
      return jsonResponse(modelsPayload(["gpt-image-2.6-flare"]));
    }
    return jsonResponse({ error: { message: "no available channel", code: "model_not_found" } }, 503);
  };

  await assert.rejects(
    () => generateStill({ prompt: "will fail", mode: "fast" }),
    (error) => {
      assert.equal(error.code, "MODEL_UNAVAILABLE");
      assert.equal(error.status, 503);
      assert.match(error.message, /unavailable/);
      assert.ok(Array.isArray(error.variantErrors) && error.variantErrors.length === 1);
      return true;
    },
  );
  assert.equal(modelsCalls, 0, "the cached-only single retry must not probe /models");
});


test("an empty cache and seed fail with NO_MODELS without any network request", async () => {
  const calls = stubFetch(() => { throw new Error("network must not be used"); });
  await assert.rejects(
    () => generateStill({ prompt: "no catalog" }),
    (error) => {
      assert.equal(error.code, "NO_MODELS");
      assert.equal(error.message, "模型列表为空，请在画廊设置中点击‘检测连接’");
      return true;
    },
  );
  assert.equal(calls.length, 0);
});

test("a hanging per-variant persistence callback is bounded by the operation deadline", async () => {
  await writeDiskCatalog(["gpt-image-2.6-flare"], Date.now());
  process.env.IMAGEGEN_OPERATION_TIMEOUT_MS = "1000";
  globalThis.fetch = async (url) => {
    assert.ok(String(url).endsWith("/images/generations"));
    return jsonResponse({ data: [{ b64_json: PNG.toString("base64") }] });
  };
  let callbacks = 0;
  await assert.rejects(
    () => generateStill({
      prompt: "bounded persistence",
      mode: "fast",
      onVariantSettled: () => {
        callbacks += 1;
        if (callbacks === 1) return new Promise(() => {});
        return undefined;
      },
    }),
    (error) => {
      assert.equal(error.code, "OPERATION_DEADLINE");
      assert.match(error.message, /saving generated image/);
      return true;
    },
  );
  assert.equal(callbacks, 2, "the timed-out save is followed by a failure report callback");
});

test("cold-start callers wait for the same catalog refresh", async () => {
  let startRefresh, releaseRefresh;
  const started = new Promise((resolve) => { startRefresh = resolve; });
  const gate = new Promise((resolve) => { releaseRefresh = resolve; });
  const calls = stubFetch(async ({ url }) => {
    assert.equal(url, BASE_URL + "/models");
    startRefresh();
    await gate;
    return jsonResponse(modelsPayload(["gpt-image-2.6-sunburst"]));
  });
  const first = getCatalog({ autoRefresh: true });
  await started;
  const second = getCatalog({ autoRefresh: true });
  await new Promise((resolve) => setImmediate(resolve));
  releaseRefresh();
  for (const catalog of await Promise.all([first, second])) {
    assert.equal(catalog.models[0].id, "gpt-image-2.6-sunburst");
  }
  assert.equal(calls.length, 1);
});

for (const scenario of ["artifact 404", "artifact disconnect", "POST disconnect", "generic 503", "corrupt result"]) {
  test(scenario + " never replays a generation POST", async () => {
    await writeDiskCatalog(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"], Date.now());
    let posts = 0, downloads = 0, models = 0;
    const artifact = "https://artifact.invalid/fixture.png";
    const disconnect = () => { throw Object.assign(new Error("fixture disconnect"), { code: "ECONNRESET" }); };
    globalThis.fetch = async (url, options = {}) => {
      if (url === artifact) {
        downloads += 1;
        return scenario === "artifact 404" ? jsonResponse({ error: { message: "not found" } }, 404) : disconnect();
      }
      if (options.method !== "POST") {
        models += 1;
        return jsonResponse(modelsPayload(["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"]));
      }
      posts += 1;
      if (scenario === "POST disconnect") return disconnect();
      if (scenario === "generic 503") return jsonResponse({ error: { message: "temporarily unavailable" } }, 503);
      if (scenario === "corrupt result") return jsonResponse({ data: [{ b64_json: "aGVsbG8=" }] });
      return jsonResponse({ data: [{ url: artifact }] });
    };
    const expected = { "artifact 404": "DOWNLOAD_HTTP", "artifact disconnect": "DOWNLOAD_TRANSPORT",
      "POST disconnect": "POST_RESULT_UNKNOWN", "generic 503": "HTTP" }[scenario];
    await assert.rejects(() => generateStill({ prompt: "offline fixture", mode: "fast" }), (error) => {
      if (expected) assert.equal(error.code, expected);
      else assert.equal(error.name, "ImageIntegrityError");
      assert.ok(error.timings.post_headers_ms >= 0);
      return true;
    });
    assert.equal(posts, 1);
    assert.equal(downloads, scenario === "artifact 404" ? 1 : scenario === "artifact disconnect" ? 3 : 0);
    assert.equal(models, 0);
  });
}
