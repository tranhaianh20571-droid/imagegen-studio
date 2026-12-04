// Three-level model catalog with deterministic routing and silent self-healing.
//
//   L1  in-process memory            (0 ms, always used for routing)
//   L2  ${ZCODE_PLUGIN_DATA}/catalog-cache.json (24 h TTL)
//   L3  seed from provider.json; GET /models is explicit-only
//
// Contract:
//   getCatalog({ autoRefresh })              -> Promise<CatalogView>
//   refreshCatalog({ force, reason })        -> Promise<RefreshResult>  (never throws on network errors)
//   warmupCatalogBackground()                -> Promise<RefreshResult>|undefined
//   resolveModel(options)                    -> Promise<ModelRoute>     (loads catalog if needed)
//   routeModel(catalog, options)             -> ModelRoute              (pure, deterministic)
//   isModelUnavailableError(error)           -> boolean
//   catalogCachePath(env?)                   -> string
//   parseModelsPayload(payload)              -> [{ id, endpoints? }]
//   resetCatalogForTests()                   -> void
//
// Options for routeModel/resolveModel:
//   { intent: "image"|"edit"|"gif", mode: "fast"|"quality", resolution: "1k"|"2k"|"4k",
//     explicitModel?: string, excludeModels?: string[], catalog?: CatalogView }
//
// ModelRoute:
//   { model, intent, mode, resolution, outputFormat: "gif"|null, isFallback,
//     notes: string[], catalogSource, catalogFetchedAt, catalogStale }

import { readFile, writeFile, mkdir, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getProviderConfig, redactSecrets, SERVER_USER_AGENT } from "./config.mjs";

export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
export const REFRESH_COOLDOWN_MS = 60_000;
export const CATALOG_CACHE_VERSION = 1;
const MAX_CATALOG_RESPONSE_BYTES = 4 * 1024 * 1024;
const RESOLUTION_VALUES = new Set(["1k", "2k", "4k"]);
const MODEL_VERSION_RE = /^gpt-image-(\d+(?:\.\d+)?)(?:-(.+))?$/i;
const RESOLUTION_RE = /^([124])k$/i;

export class CatalogError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "CatalogError";
    this.code = options.code || "CATALOG_ERROR";
  }
}

/* -------------------------------------------------------------------------- */
/* Cache location                                                             */
/* -------------------------------------------------------------------------- */

export function catalogCachePath(env = process.env) {
  const dataDir = env && typeof env.ZCODE_PLUGIN_DATA === "string" && env.ZCODE_PLUGIN_DATA.trim()
    ? env.ZCODE_PLUGIN_DATA.trim()
    : join(homedir(), ".zcode", "private", "imagegen");
  return join(resolve(dataDir), "catalog-cache.json");
}

/* -------------------------------------------------------------------------- */
/* Model list parsing                                                         */
/* -------------------------------------------------------------------------- */

function normalizeEntry(item) {
  if (typeof item === "string") {
    const id = item.trim();
    return id ? { id } : null;
  }
  if (!item || typeof item !== "object") return null;
  const id = typeof item.id === "string" ? item.id.trim() : typeof item.name === "string" ? item.name.trim() : "";
  if (!id) return null;
  const entry = { id };
  const endpoints = item.endpoints || item.endpoint || item.capabilities;
  if (Array.isArray(endpoints)) {
    const values = endpoints.map((value) => (typeof value === "string" ? value : value && value.type)).filter(Boolean);
    if (values.length) entry.endpoints = values;
  } else if (typeof endpoints === "string" && endpoints.trim()) {
    entry.endpoints = [endpoints.trim()];
  }
  return entry;
}

/** Accept every /v1/models shape seen from OpenAI-compatible relays. */
export function parseModelsPayload(payload) {
  let items = [];
  if (Array.isArray(payload)) items = payload;
  else if (payload && typeof payload === "object") {
    const candidate = payload.data || payload.models || payload.result || payload.items;
    if (Array.isArray(candidate)) items = candidate;
    else if (candidate && typeof candidate === "object") items = [candidate];
    else if (payload.id || payload.name) items = [payload];
  }
  const seen = new Set();
  const models = [];
  for (const item of items) {
    const entry = normalizeEntry(item);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    models.push(entry);
  }
  return models;
}

function isImageModel(entry) {
  if (/image|dall-?e|flux|seedream|imagen/i.test(entry.id)) return true;
  return Array.isArray(entry.endpoints)
    && entry.endpoints.some((value) => /image/i.test(String(value)));
}

/** Keep generation-capable image models; if a relay exposes no hints, keep all. */
export function filterImageModels(models) {
  const filtered = models.filter(isImageModel);
  return filtered.length > 0 ? filtered : models;
}

/* -------------------------------------------------------------------------- */
/* Catalog state                                                              */
/* -------------------------------------------------------------------------- */

let memoryCatalog = null;
let inflightRefresh = null;
let lastRefreshAt = 0;
let lastRefreshResult = null;

function isFresh(catalog) {
  return Boolean(
    catalog
    && catalog.models
    && catalog.models.length > 0
    && typeof catalog.fetchedAt === "number"
    && catalog.fetchedAt > 0
    && Date.now() - catalog.fetchedAt < CATALOG_TTL_MS,
  );
}

function normalizeCatalog(raw, fallbackBaseUrl = "") {
  if (!raw || typeof raw !== "object") return null;
  const models = Array.isArray(raw.models) ? raw.models.map(normalizeEntry).filter(Boolean) : [];
  if (!models.length) return null;
  return {
    baseUrl: typeof raw.baseUrl === "string" && raw.baseUrl ? raw.baseUrl : fallbackBaseUrl,
    fetchedAt: Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : 0,
    models,
    source: typeof raw.source === "string" ? raw.source : "disk",
    error: null,
  };
}

function seedCatalog(config) {
  return {
    baseUrl: config.baseUrl,
    fetchedAt: 0,
    models: (config.models || []).map((id) => ({ id })),
    source: "config",
    error: null,
  };
}

function catalogView(catalog) {
  const view = {
    baseUrl: catalog.baseUrl,
    fetchedAt: catalog.fetchedAt,
    models: catalog.models.map((entry) => ({ ...entry, endpoints: entry.endpoints ? entry.endpoints.slice() : undefined })),
    source: catalog.source,
    error: catalog.error || null,
    stale: !isFresh(catalog),
  };
  view.ageMs = catalog.fetchedAt > 0 ? Date.now() - catalog.fetchedAt : null;
  return view;
}

async function readDiskCatalog(config) {
  const path = catalogCachePath();
  try {
    const text = await readFile(path, "utf8");
    const parsed = JSON.parse(text);
    const catalog = normalizeCatalog(parsed, config.baseUrl);
    if (!catalog) return null;
    if (catalog.baseUrl !== config.baseUrl) return null;
    catalog.source = "disk";
    return catalog;
  } catch (error) {
    if (error.code !== "ENOENT") {
      log(`catalog cache could not be read: ${redactSecrets(error.message.split(/\r?\n/)[0])}`);
    }
    return null;
  }
}

async function writeDiskCatalog(catalog) {
  const path = catalogCachePath();
  const payload = {
    version: CATALOG_CACHE_VERSION,
    baseUrl: catalog.baseUrl,
    fetchedAt: catalog.fetchedAt,
    models: catalog.models,
    source: catalog.source,
  };
  let tempPath = null;
  try {
    await mkdir(dirname(path), { recursive: true });
    tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tempPath, path);
    tempPath = null;
  } catch (error) {
    log(`catalog cache could not be written: ${redactSecrets(error.message.split(/\r?\n/)[0])}`);
  } finally {
    if (tempPath) {
      try {
        await unlink(tempPath);
      } catch {
        /* best effort */
      }
    }
  }
}

/**
 * A usable catalog (even if stale) is returned without a network wait.
 * autoRefresh must be explicitly enabled by a settings/test entry point.
 */
export async function getCatalog({ autoRefresh = false } = {}) {
  const config = await getProviderConfig();
  if (memoryCatalog?.baseUrl === config.baseUrl) {
    return catalogForRouting(autoRefresh);
  }
  if (memoryCatalog) memoryCatalog = null;
  const disk = await readDiskCatalog(config);
  // Another caller may have populated L1 while this one was reading L2.
  if (memoryCatalog?.baseUrl !== config.baseUrl) {
    const seed = seedCatalog(config);
    memoryCatalog = disk?.models.length ? disk : (seed.models.length ? seed : disk || seed);
  }
  return catalogForRouting(autoRefresh);
}

async function catalogForRouting(autoRefresh) {
  if (autoRefresh && !memoryCatalog.models.length) {
    const refreshed = await refreshCatalog({ reason: "cold-start" });
    if (!refreshed.ok && refreshed.error && memoryCatalog && !memoryCatalog.models.length) {
      memoryCatalog.error = redactSecrets(refreshed.error);
    }
  } else if (autoRefresh && !isFresh(memoryCatalog)) {
    warmupCatalogBackground();
  }
  return catalogView(memoryCatalog);
}

async function readResponseText(response, maxBytes) {
  const contentLength = Number(response.headers.get("content-length") || 0);
  if (contentLength > maxBytes) {
    throw new CatalogError(`Catalog response is too large (${contentLength} bytes).`, { code: "RESPONSE_TOO_LARGE" });
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* best effort */
      }
      throw new CatalogError(`Catalog response exceeded ${maxBytes} bytes.`, { code: "RESPONSE_TOO_LARGE" });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function summarizeHttpError(text) {
  const trimmed = String(text || "").trim();
  try {
    const payload = JSON.parse(trimmed);
    const err = payload && payload.error;
    if (err && typeof err === "object" && err.message) return String(err.message);
    if (typeof err === "string") return err;
    if (payload && payload.message) return String(payload.message);
  } catch {
    /* fall through */
  }
  return trimmed.replace(/\s+/g, " ").slice(0, 300) || "(empty response body)";
}

/**
 * Refresh GET /models. Returns a result object instead of throwing so callers
 * (background warmup, 503 self-heal, provider_status) can all use it safely.
 */
export async function refreshCatalog({ force = false, reason = "manual" } = {}) {
  if (inflightRefresh) return inflightRefresh;
  const now = Date.now();
  if (!force && now - lastRefreshAt < REFRESH_COOLDOWN_MS) {
    return {
      ok: false,
      skipped: true,
      code: "COOLDOWN",
      reason,
      retry_after_ms: REFRESH_COOLDOWN_MS - (now - lastRefreshAt),
      catalog: memoryCatalog ? catalogView(memoryCatalog) : null,
    };
  }

  lastRefreshAt = now;
  const started = now;
  inflightRefresh = (async () => {
    let config;
    try {
      config = await getProviderConfig();
    } catch (error) {
      return { ok: false, code: "CONFIG", reason, error: redactSecrets(error.message), catalog: null };
    }
    if (!config.baseUrl) {
      return { ok: false, code: "NO_BASE_URL", reason, error: "No provider base_url configured.", catalog: null };
    }
    if (!config.apiKey) {
      return { ok: false, code: "NO_API_KEY", reason, error: "No API key configured.", catalog: null };
    }

    const url = `${config.baseUrl}/models`;
    let response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          Accept: "application/json",
          "User-Agent": SERVER_USER_AGENT,
        },
        signal: AbortSignal.timeout(config.catalogTimeoutMs),
      });
    } catch (error) {
      const message = error && error.name === "TimeoutError"
        ? `Catalog request timed out after ${config.catalogTimeoutMs} ms.`
        : `Cannot reach ${safeHost(url)}: ${error.message}`;
      const result = {
        ok: false,
        code: "NETWORK",
        reason,
        error: redactSecrets(message),
        catalog: memoryCatalog ? catalogView(memoryCatalog) : null,
      };
      lastRefreshResult = result;
      log(`catalog refresh failed: ${result.error}`);
      return result;
    }

    let bodyText = "";
    try {
      bodyText = await readResponseText(response, MAX_CATALOG_RESPONSE_BYTES);
    } catch (error) {
      return {
        ok: false,
        code: error.code || "BODY_READ",
        reason,
        status: response.status,
        error: redactSecrets(error.message),
        catalog: memoryCatalog ? catalogView(memoryCatalog) : null,
      };
    }

    if (!response.ok) {
      const result = {
        ok: false,
        code: response.status === 401 || response.status === 403 ? "AUTH" : "HTTP",
        status: response.status,
        reason,
        error: redactSecrets(`HTTP ${response.status} from ${safeHost(url)}: ${summarizeHttpError(bodyText)}`),
        catalog: memoryCatalog ? catalogView(memoryCatalog) : null,
      };
      lastRefreshResult = result;
      log(`catalog refresh failed: ${result.error}`);
      return result;
    }

    let payload;
    try {
      payload = JSON.parse(bodyText || "{}");
    } catch {
      return {
        ok: false,
        code: "NON_JSON",
        status: response.status,
        reason,
        error: "Provider returned non-JSON from /models.",
        catalog: memoryCatalog ? catalogView(memoryCatalog) : null,
      };
    }

    const parsed = parseModelsPayload(payload);
    const models = filterImageModels(parsed);
    if (models.length === 0) {
      return {
        ok: false,
        code: "EMPTY",
        status: response.status,
        reason,
        error: "Provider /models returned no usable image models; keeping the previous catalog.",
        catalog: memoryCatalog ? catalogView(memoryCatalog) : null,
      };
    }

    memoryCatalog = {
      baseUrl: config.baseUrl,
      fetchedAt: Date.now(),
      models,
      source: "network",
      error: null,
    };
    await writeDiskCatalog(memoryCatalog);
    const result = {
      ok: true,
      code: "OK",
      reason,
      count: models.length,
      models: models.map((entry) => entry.id),
      elapsed_ms: Date.now() - started,
      catalog: catalogView(memoryCatalog),
    };
    lastRefreshResult = result;
    log(`catalog refreshed: ${models.length} image models from ${safeHost(url)}`);
    return result;
  })();

  try {
    return await inflightRefresh;
  } finally {
    inflightRefresh = null;
  }
}

/** Fire-and-forget refresh used on startup and stale-while-revalidate reads. */
export function warmupCatalogBackground() {
  if (inflightRefresh) return inflightRefresh;
  refreshCatalog({ reason: "warmup" }).catch((error) => {
    log(`catalog warmup failed: ${redactSecrets(error && error.message)}`);
  });
  return inflightRefresh || undefined;
}

/* -------------------------------------------------------------------------- */
/* Deterministic routing                                                      */
/* -------------------------------------------------------------------------- */

function parseModelId(id) {
  const lower = String(id || "").toLowerCase();
  const match = MODEL_VERSION_RE.exec(lower);
  if (!match) return { id, lower, version: 0, variants: [] };
  return {
    id,
    lower,
    version: Number(match[1]),
    variants: match[2] ? match[2].split("-").filter(Boolean) : [],
  };
}

function modelResolution(variants) {
  for (const variant of variants) {
    const match = RESOLUTION_RE.exec(variant);
    if (match) return `${match[1]}k`;
  }
  return null;
}

function hasSeries(variants, series) {
  return variants.includes(series);
}

function scoreStaticModel(parsed, { series, otherSeries, resolution, requireResolution }) {
  if (parsed.variants.includes("count")) return { score: -Infinity, reason: "count variant" };
  if (parsed.variants.includes("gif")) return { score: -Infinity, reason: "gif model" };
  if (parsed.version === 0) {
    // Unknown family: usable only when no gpt-image model exists. Slight
    // preference for names that mention the requested series/resolution.
    let score = 0;
    if (parsed.variants.includes(series)) score += 100;
    if (requireResolution && parsed.variants.includes(resolution)) score += 50;
    return { score, reason: null };
  }
  let score = parsed.version * 100_000;
  const res = modelResolution(parsed.variants);
  if (hasSeries(parsed.variants, series)) score += 1_000;
  else if (hasSeries(parsed.variants, otherSeries)) score -= 50;
  if (requireResolution) {
    if (res === resolution) score += 1_000_000;
    else if (res) score -= 1_000;
  } else if (res === null || res === "1k") {
    score += 100;
  } else {
    score -= 500;
  }
  return { score, reason: null };
}

function normalizeMode(mode, fallback = "fast") {
  return String(mode || fallback).toLowerCase() === "quality" ? "quality" : "fast";
}

function normalizeResolution(resolution) {
  const value = String(resolution || "1k").toLowerCase();
  return RESOLUTION_VALUES.has(value) ? value : "1k";
}

function pickBest(candidates, scoreFn) {
  let best = null;
  for (const entry of candidates) {
    const parsed = parseModelId(entry.id);
    const scored = scoreFn(parsed);
    if (!Number.isFinite(scored.score)) continue;
    if (!best || scored.score > best.score || (scored.score === best.score && parsed.lower < best.parsed.lower)) {
      best = { entry, parsed, score: scored.score };
    }
  }
  return best;
}

function baseRoute(catalog, options) {
  return {
    model: null,
    intent: options.intent || "image",
    mode: normalizeMode(options.mode),
    resolution: normalizeResolution(options.resolution),
    outputFormat: null,
    output_format: null,
    isFallback: false,
    notes: [],
    catalogSource: catalog && !Array.isArray(catalog) ? catalog.source : null,
    catalogFetchedAt: catalog && !Array.isArray(catalog) ? catalog.fetchedAt : null,
    catalogStale: catalog && !Array.isArray(catalog) ? !isFresh(catalog) : true,
  };
}

/**
 * Pure routing over a catalog snapshot. Deterministic for a given catalog and
 * option set, so tests and the UI can predict the selected model.
 */
export function routeModel(catalog, options = {}) {
  const route = baseRoute(catalog, options);
  const intent = route.intent;
  const excluded = new Set((options.excludeModels || []).filter(Boolean).map(String));
  const sourceModels = Array.isArray(catalog)
    ? catalog
    : catalog && Array.isArray(catalog.models)
      ? catalog.models
      : [];
  const models = sourceModels
    .map(normalizeEntry)
    .filter((entry) => entry && !excluded.has(entry.id));

  if (models.length === 0) {
    throw new CatalogError("No image models are available to route to.", { code: "NO_MODELS" });
  }

  const explicit = typeof options.explicitModel === "string" ? options.explicitModel.trim() : "";
  if (explicit && !excluded.has(explicit)) {
    route.model = explicit;
    const known = models.some((entry) => entry.id === explicit);
    if (!known) {
      route.notes.push(`Explicit model "${explicit}" is not in the current catalog; attempting it anyway.`);
    }
    if (intent === "gif" && !/gif/i.test(explicit)) {
      route.outputFormat = "gif";
      route.output_format = "gif";
      route.isFallback = true;
      route.notes.push("Explicit model does not look like a GIF model; output_format=gif was added.");
    }
    route.isFallback = route.isFallback || !known;
    return route;
  }
  if (explicit && excluded.has(explicit)) {
    route.notes.push(`Model "${explicit}" was marked unavailable for this request; auto-routing instead.`);
    route.isFallback = true;
  }

  const series = route.mode === "quality" ? "sunburst" : "flare";
  const otherSeries = series === "flare" ? "sunburst" : "flare";

  if (intent === "gif") {
    const gifCandidates = models.filter((entry) => {
      const parsed = parseModelId(entry.id);
      return parsed.variants.includes("gif") || /(^|-)gif$/i.test(entry.id);
    });
    if (gifCandidates.length > 0) {
      const bestGif = pickBest(gifCandidates, (parsed) => ({ score: parsed.version * 100_000 }));
      if (bestGif) {
        route.model = bestGif.entry.id;
        // Some relays validate frame_count against an explicit output_format;
        // a gif model name alone is not enough. Always send it.
        route.outputFormat = "gif";
        route.output_format = "gif";
        if (!/^gpt-image-2\.6-gif$/i.test(bestGif.entry.id)) {
          route.notes.push(`Routed to GIF model "${bestGif.entry.id}".`);
        }
        return route;
      }
    }
    // No dedicated GIF model: newest model in the requested series (sunburst by default) plus output_format=gif.
    const best = pickBest(models, (parsed) => scoreStaticModel(parsed, {
      series,
      otherSeries,
      resolution: route.resolution,
      requireResolution: route.resolution !== "1k",
    }));
    if (!best) throw new CatalogError("No usable GIF fallback model found.", { code: "NO_GIF_MODEL" });
    route.model = best.entry.id;
    route.outputFormat = "gif";
    route.output_format = "gif";
    route.isFallback = true;
    route.notes.push(`No dedicated GIF model in the catalog; using "${best.entry.id}" with output_format=gif.`);
    return route;
  }

  const requireResolution = route.resolution !== "1k";
  const best = pickBest(models, (parsed) => scoreStaticModel(parsed, {
    series,
    otherSeries,
    resolution: route.resolution,
    requireResolution,
  }));
  if (!best) throw new CatalogError("No usable image model found in the catalog.", { code: "NO_IMAGE_MODEL" });
  route.model = best.entry.id;

  const selectedRes = modelResolution(best.parsed.variants);
  if (requireResolution && selectedRes !== route.resolution) {
    route.isFallback = true;
    // 2K is the plugin's default output preset. When the provider only exposes the
    // base model, keep the fallback flag but do not alarm users with a misleading
    // resolution warning: the requested 1536px/2304px output size is still honored.
    if (route.resolution !== "2k") {
      route.notes.push(
        `Requested resolution ${route.resolution} is not available; routed to "${best.entry.id}" instead.`,
      );
    }
  }
  if (!requireResolution && selectedRes && selectedRes !== "1k") {
    route.isFallback = true;
    route.notes.push(`A ${selectedRes} variant was the best available match for a 1k request: "${best.entry.id}".`);
  }
  if (!hasSeries(best.parsed.variants, series) && best.parsed.version > 0) {
    route.isFallback = true;
    route.notes.push(`No ${series} model matched; routed to "${best.entry.id}".`);
  }
  return route;
}

/** Async convenience wrapper that loads the L1/L2 catalog first. */
export async function resolveModel(options = {}) {
  const catalog = options.catalog || await getCatalog();
  return routeModel(catalog, options);
}

/**
 * Model-specific provider errors; a generic HTTP status is not enough. Used by client.mjs to decide
 * whether a silent catalog refresh + one downgrade retry is warranted.
 */
export function isModelUnavailableError(error) {
  if (!error) return false;
  if (typeof error === "string") {
    return /model[_\s-]*(not[_\s-]*found|unavailable|does[_\s-]*not[_\s-]*exist)|model.*not.*(supported|available|exist)|no available channel|无可用渠道|模型.{0,12}(不存在|不可用|不支持)|invalid model|unknown model/i.test(error);
  }
  if (error.code === "MODEL_UNAVAILABLE") return true;
  const status = Number(error.status ?? error.statusCode ?? 0);
  if ([401, 402, 403, 429].includes(status)) return false;
  return isModelUnavailableError(`${error.message || ""} ${error.body || ""} ${error.providerMessage || ""}`);
}

/* -------------------------------------------------------------------------- */
/* Diagnostics                                                                */
/* -------------------------------------------------------------------------- */

function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return "provider";
  }
}

function log(message) {
  process.stderr.write(`[imagegen-studio:catalog] ${redactSecrets(message)}\n`);
}

export function lastCatalogRefresh() {
  return lastRefreshResult;
}

/** Drop only the in-memory catalog after the effective provider URL changes. */
export function clearCatalogCache() {
  memoryCatalog = null;
}

/** Test helper: drop L1 state and the refresh cooldown (disk cache untouched). */
export function resetCatalogForTests() {
  memoryCatalog = null;
  inflightRefresh = null;
  lastRefreshAt = 0;
  lastRefreshResult = null;
}
