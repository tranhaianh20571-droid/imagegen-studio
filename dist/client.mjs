// Upstream OpenAI-compatible Images API executor.
//
// Contract:
//   generateStill({ prompt, prompts?, n?, mode, resolution, model, size, quality, outputFormat, background, complexity })
//   generateGif({ prompt, frameCount, frameDurationMs, mode, resolution, model, size, quality, background })
//   editImages({ prompt, image, mask, markup, n, mode, resolution, model, size, quality, outputFormat, background })
//       -> { images: [{ buffer, meta }], model, requestedModel, route, fallbackNote,
//            notes, partial, errors, elapsedMs, endpoint, requestedN }
//   downloadImage(url, { timeoutMs, maxBytes }) -> Promise<Buffer>
//   extractImages(payload)                      -> Promise<Buffer[]>
//   decodeImageValue(value)                     -> Promise<Buffer>
//   mapWithConcurrency(items, limit, worker)    -> Promise<[{status,value|reason}]>
//   ProviderError / TransientTransportError / ModelUnavailableError / ClientArgumentError / MissingApiKeyError
//
// Guarantees:
//   * Independent variants share a process-wide POST pool (max 4).
//   * Uncertain POST results are not replayed; only artifact GETs retry transport errors.
//   * Model-unavailable errors trigger one cached-catalog downgrade retry.
//   * Downloads accept only https URLs, cap at 64 MiB and retry disconnects 3x.
//   * No binary payload is ever returned as text.

import { setTimeout as sleep } from "node:timers/promises";
import { readFile, stat, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import {
  getProviderConfig,
  MAX_CONCURRENCY_LIMIT,
  redactSecrets,
  SERVER_USER_AGENT,
  MAX_DOWNLOAD_BYTES,
} from "./config.mjs";
import {
  CatalogError,
  getCatalog,
  routeModel,
  isModelUnavailableError,
} from "./catalog.mjs";
import {
  ImageIntegrityError,
  MIME_TYPES,
  detectFormat,
  validateAsset,
} from "./validator.mjs";
import { assetPathsForInput, resolveWorkspacePath, workspaceRoot } from "./store.mjs";

export const MAX_CONCURRENCY = MAX_CONCURRENCY_LIMIT;
export const MAX_INPUT_IMAGES = 16;
export const MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 192 * 1024 * 1024;
export const MAX_MARKUP_BYTES = 1024 * 1024;
const MAX_IMAGES_PER_RESPONSE = 16;
const POST_ERROR_BODY_TIMEOUT_MS = 1000;
const MAX_POST_ERROR_BODY_BYTES = 16 * 1024;

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export class ClientError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = options.name || "ClientError";
    this.code = options.code || "CLIENT_ERROR";
  }
}

export class ClientArgumentError extends ClientError {
  constructor(message, options = {}) {
    super(message, { ...options, name: "ClientArgumentError", code: options.code || "INVALID_ARGUMENT" });
  }
}

export class MissingApiKeyError extends ClientError {
  constructor(message, options = {}) {
    super(message, { ...options, name: "MissingApiKeyError", code: "NO_API_KEY" });
  }
}

export class ProviderError extends ClientError {
  constructor(message, options = {}) {
    super(message, { ...options, name: "ProviderError", code: options.code || "PROVIDER_ERROR" });
    this.status = options.status ?? null;
    this.body = options.body ?? null;
    this.providerMessage = options.providerMessage ?? null;
  }
}

export class TransientTransportError extends ProviderError {
  constructor(message, options = {}) {
    super(message, { ...options, name: "TransientTransportError", code: "TRANSIENT_TRANSPORT" });
    this.retryable = true;
  }
}

export class ModelUnavailableError extends ProviderError {
  constructor(message, options = {}) {
    super(message, { ...options, name: "ModelUnavailableError", code: "MODEL_UNAVAILABLE" });
    this.model = options.model || null;
    this.retryable = false;
  }
}

/* -------------------------------------------------------------------------- */
/* Small utilities                                                            */
/* -------------------------------------------------------------------------- */

function round1(value) {
  return Math.round(value * 10) / 10;
}

function joinNotes(...parts) {
  const seen = new Set();
  const notes = [];
  for (const part of parts.flat()) {
    const text = String(part || "").trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    notes.push(text);
  }
  return notes.length ? notes.join(" ") : null;
}

function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return "provider";
  }
}

function log(message) {
  process.stderr.write(`[imagegen-studio:client] ${redactSecrets(message)}\n`);
}

function requirePrompt(prompt) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new ClientArgumentError("prompt is required and must be a non-empty string.");
  }
  return prompt.trim();
}

function normalizeN(value, fallback = 1) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1 || n > 4) {
    throw new ClientArgumentError("n must be an integer between 1 and 4.", { code: "BAD_N" });
  }
  return n;
}

function normalizePrompts(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 2 || value.length > 4) {
    throw new ClientArgumentError("prompts must be an array of 2 to 4 complete single-image descriptions.", { code: "BAD_PROMPTS" });
  }
  if (value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new ClientArgumentError("Every prompts entry must be a non-empty string.", { code: "BAD_PROMPTS" });
  }
  return value.slice();
}

function normalizeEnum(value, allowed, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const text = String(value).toLowerCase();
  if (!allowed.includes(text)) {
    throw new ClientArgumentError(`Unsupported value "${value}"; expected one of ${allowed.join(", ")}.`, {
      code: "BAD_OPTION",
    });
  }
  return text;
}

/* -------------------------------------------------------------------------- */
/* Concurrency pool                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Run worker(item, index) over items with at most `limit` in flight.
 * Always resolves; failures are reported per item as { status: "rejected" }.
 */
export async function mapWithConcurrency(items, limit, worker = (item) => item()) {
  const list = Array.from(items || []);
  const results = new Array(list.length);
  if (list.length === 0) return results;
  const width = Math.max(1, Math.min(Number.parseInt(limit, 10) || 1, list.length));
  let next = 0;
  const runners = Array.from({ length: width }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      try {
        results[index] = { status: "fulfilled", value: await worker(list[index], index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

/* -------------------------------------------------------------------------- */
/* HTTP helpers                                                               */
/* -------------------------------------------------------------------------- */

function isNetworkLikeError(error) {
  if (!error) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  const code = error.code || (error.cause && error.cause.code);
  return [
    "ECONNRESET",
    "ECONNREFUSED",
    "ECONNABORTED",
    "EPIPE",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "UND_ERR_SOCKET",
    "UND_ERR_CLOSED",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
  ].includes(code);
}

function asTransportError(error, url) {
  if (error instanceof ClientError) return error;
  if (isNetworkLikeError(error)) {
    const timedOut = error.name === "TimeoutError" || error.name === "AbortError";
    return new TransientTransportError(
      timedOut
        ? `Request to ${safeHost(url)} timed out.`
        : `Connection to ${safeHost(url)} dropped: ${error.message}`,
      { cause: error },
    );
  }
  return new ProviderError(`Cannot reach ${safeHost(url)}: ${error.message}`, {
    code: "NETWORK",
    cause: error,
  });
}

async function fetchWithTransportErrors(url, options) {
  try {
    return await fetch(url, options);
  } catch (error) {
    throw asTransportError(error, url);
  }
}

/** Read a response body while enforcing a hard byte cap. */
export async function readBodyLimited(response, maxBytes = MAX_RESPONSE_BYTES) {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderError(`Provider response is too large (${declared} bytes).`, { code: "RESPONSE_TOO_LARGE" });
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new ProviderError(`Provider response exceeded ${maxBytes} bytes.`, { code: "RESPONSE_TOO_LARGE" });
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof ClientError) {
      try {
        await reader.cancel();
      } catch {
        /* best effort */
      }
      throw error;
    }
    throw asTransportError(error, response.url || "provider");
  }
  return Buffer.concat(chunks);
}

/** Best-effort diagnostics after the POST status is already known. */
async function readPostErrorBody(response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const stop = () => { void reader.cancel().catch(() => {}); };
  const timer = setTimeout(stop, POST_ERROR_BODY_TIMEOUT_MS);
  const buffer = Buffer.alloc(MAX_POST_ERROR_BODY_BYTES);
  let size = 0;
  try {
    while (size < buffer.length) {
      const { done, value } = await reader.read();
      if (done) break;
      const prefix = value.subarray(0, buffer.length - size);
      buffer.set(prefix, size);
      size += prefix.byteLength;
    }
    if (size === buffer.length) stop();
  } catch {
    // A disconnect or the remaining operation deadline must not mask the
    // HTTP status or discard diagnostics that have already arrived.
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  return buffer.toString("utf8", 0, size);
}

function summarizeProviderBody(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return "(empty response body)";
  try {
    const payload = JSON.parse(trimmed);
    const error = payload && payload.error;
    if (error && typeof error === "object" && error.message) return String(error.message);
    if (typeof error === "string") return error;
    if (payload && payload.message) return String(payload.message);
  } catch {
    /* plain text */
  }
  return trimmed.replace(/\s+/g, " ").slice(0, 400);
}

function providerErrorFromResponse({ status, text, url, model, payload }) {
  const message = redactSecrets(summarizeProviderBody(text));
  const raw = payload && payload.error ? JSON.stringify(payload.error) : String(text || "");
  const base = new ProviderError(`Provider HTTP ${status} from ${safeHost(url)}: ${message}`, {
    status,
    body: redactSecrets(raw).slice(0, 4000),
    providerMessage: message,
    code: status === 401 || status === 403 ? "AUTH" : status === 429 ? "RATE_LIMIT" : "HTTP",
  });
  if (isModelUnavailableError(base)) {
    return new ModelUnavailableError(
      model
        ? `Model "${model}" is unavailable (HTTP ${status}): ${message}`
        : `Provider model is unavailable (HTTP ${status}): ${message}`,
      {
        status,
        body: base.body,
        providerMessage: message,
        model,
        cause: base,
      },
    );
  }
  return base;
}

/* -------------------------------------------------------------------------- */
/* Image value decoding / downloads                                           */
/* -------------------------------------------------------------------------- */

function assertNotTooLarge(buffer, label) {
  if (buffer.length > MAX_DOWNLOAD_BYTES) {
    throw new ProviderError(`${label} exceeds the 64 MiB limit (${buffer.length} bytes).`, {
      code: "IMAGE_TOO_LARGE",
    });
  }
  return buffer;
}

/**
 * Fetch an https image URL. Disconnects are retried up to 3 attempts; HTTP
 * errors and over-size responses are not retried.
 */
export async function downloadImage(url, { timeoutMs = 120_000, maxBytes = MAX_DOWNLOAD_BYTES, signal } = {}) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new ClientArgumentError(`Invalid image URL: ${url}`);
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new ClientArgumentError("Refusing to download a non-HTTPS image URL.");
  }

  const effectiveMax = Math.min(Number(maxBytes) || MAX_DOWNLOAD_BYTES, MAX_DOWNLOAD_BYTES);
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      signal?.throwIfAborted();
      const attemptSignal = AbortSignal.timeout(Math.min(Math.max(Number(timeoutMs) || 120_000, 1_000), 600_000));
      const response = await fetchWithTransportErrors(parsed.href, {
        method: "GET",
        headers: {
          Accept: "image/*,*/*;q=0.8",
          "User-Agent": SERVER_USER_AGENT,
        },
        redirect: "follow",
        signal: signal ? AbortSignal.any([signal, attemptSignal]) : attemptSignal,
      });
      if (!response.ok) {
        const text = await readBodyLimited(response, 256 * 1024);
        const message = redactSecrets(summarizeProviderBody(text.toString("utf8")));
        throw new ProviderError(
          `Image download failed (HTTP ${response.status}) from ${safeHost(parsed.href)}: ${message}`,
          {
            status: response.status,
            body: redactSecrets(text.toString("utf8")).slice(0, 2000),
            providerMessage: message,
            code: "DOWNLOAD_HTTP",
          },
        );
      }
      if (response.url) {
        let finalUrl;
        try {
          finalUrl = new URL(response.url);
        } catch {
          finalUrl = null;
        }
        if (finalUrl && finalUrl.protocol !== "https:") {
          await response.body?.cancel().catch(() => {});
          throw new ProviderError("Image download redirected to a non-HTTPS URL; refusing it.", {
            code: "INSECURE_REDIRECT",
          });
        }
      }
      const buffer = await readBodyLimited(response, effectiveMax);
      if (buffer.length === 0) {
        throw new ProviderError("Image download returned zero bytes.", { code: "EMPTY_IMAGE" });
      }
      return assertNotTooLarge(buffer, "Downloaded image");
    } catch (error) {
      signal?.throwIfAborted();
      const transient = error instanceof TransientTransportError
        || (error instanceof ProviderError && error.code === "NETWORK");
      if (!transient || attempt === 3) {
        if (transient) {
          throw new TransientTransportError(
            `Cannot download generated image after 3 attempts: ${error.message}`,
            { cause: error },
          );
        }
        throw error;
      }
      lastError = error;
      await sleep(250 * attempt, undefined, { signal });
    }
  }
  throw new TransientTransportError(`Cannot download generated image: ${lastError ? lastError.message : "unknown error"}`);
}

/** Decode any provider image value: base64, b64/data URI, SVG text, https URL. */
export async function decodeImageValue(value, options = {}) {
  const { signal, time } = options;
  signal?.throwIfAborted();
  const text = String(value ?? "").trim();
  if (!text) throw new ProviderError("Empty image value in provider response.", { code: "EMPTY_IMAGE" });

  if (/^data:/i.test(text)) {
    const comma = text.indexOf(",");
    if (comma < 0) throw new ProviderError("Malformed data URI in provider response.", { code: "BAD_IMAGE_VALUE" });
    const head = text.slice(5, comma);
    const body = text.slice(comma + 1);
    if (/;base64/i.test(head)) {
      if (body.length > Math.ceil(MAX_DOWNLOAD_BYTES * 4 / 3) + 8) {
        throw new ProviderError("Base64 image exceeds the 64 MiB limit.", { code: "IMAGE_TOO_LARGE" });
      }
      return assertNotTooLarge(Buffer.from(body.replace(/\s+/g, ""), "base64"), "data URI image");
    }
    if (body.length > MAX_DOWNLOAD_BYTES * 3) {
      throw new ProviderError("Data URI image exceeds the 64 MiB limit.", { code: "IMAGE_TOO_LARGE" });
    }
    let decoded;
    try {
      decoded = decodeURIComponent(body);
    } catch {
      throw new ProviderError("Malformed percent-encoded data URI.", { code: "BAD_IMAGE_VALUE" });
    }
    return assertNotTooLarge(Buffer.from(decoded, "utf8"), "data URI image");
  }

  if (text.toLowerCase().startsWith("https://")) {
    try {
      return await (time ? time("download_ms", () => downloadImage(text, options)) : downloadImage(text, options));
    } catch (error) {
      const failure = signal?.aborted ? deadlineError("image download", error)
        : error instanceof TransientTransportError || error.code === "NETWORK"
          ? new ProviderError(error.message, { code: "DOWNLOAD_TRANSPORT", cause: error })
          : error;
      throw markGeneratedResult(failure);
    }
  }
  if (/^http:\/\//i.test(text)) {
    throw markGeneratedResult(new ClientArgumentError("Refusing to download a non-HTTPS image URL."));
  }

  // Pure SVG / XML text.
  if (text.startsWith("<")) {
    if (Buffer.byteLength(text, "utf8") > MAX_DOWNLOAD_BYTES) {
      throw new ProviderError("SVG image exceeds the 64 MiB limit.", { code: "IMAGE_TOO_LARGE" });
    }
    const buffer = Buffer.from(text, "utf8");
    return assertNotTooLarge(buffer, "SVG image");
  }

  const clean = text.replace(/\s+/g, "");
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new ProviderError(
      "Provider returned an image value that is neither base64, SVG text, nor an https URL.",
      { code: "BAD_IMAGE_VALUE" },
    );
  }
  if (clean.length > Math.ceil(MAX_DOWNLOAD_BYTES * 4 / 3) + 8) {
    throw new ProviderError("Base64 image exceeds the 64 MiB limit.", { code: "IMAGE_TOO_LARGE" });
  }
  const buffer = Buffer.from(clean, "base64");
  if (buffer.toString("base64").replace(/=+$/, "") !== clean.replace(/=+$/, "")) {
    throw new ProviderError("Provider returned invalid base64 image data.", { code: "BAD_IMAGE_VALUE" });
  }
  return assertNotTooLarge(buffer, "Base64 image");
}

function collectImageItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  for (const key of ["data", "images", "output", "results", "result"]) {
    const candidate = payload[key];
    if (candidate === undefined || candidate === null) continue;
    if (Array.isArray(candidate)) return candidate;
    if (typeof candidate === "string" || typeof candidate === "object") return [candidate];
  }
  if (payload.b64_json || payload.b64 || payload.image_base64 || payload.url || payload.image_url || payload.image) {
    return [payload];
  }
  return [];
}

/** Extract every image buffer from an OpenAI Images response shape. */
export async function extractImages(payload, options = {}) {
  const items = collectImageItems(payload).slice(0, MAX_IMAGES_PER_RESPONSE);
  const buffers = [];
  for (const item of items) {
    if (typeof item === "string") {
      buffers.push(await decodeImageValue(item, options));
      continue;
    }
    if (!item || typeof item !== "object") continue;
    let handled = false;
    for (const field of ["b64_json", "b64", "image_base64", "image"]) {
      const value = item[field];
      if (typeof value === "string" && value.trim()) {
        buffers.push(await decodeImageValue(value, options));
        handled = true;
        break;
      }
    }
    if (handled) continue;
    let url = item.url || item.image_url || (item.image && typeof item.image === "object" ? item.image.url : null);
    if (url && typeof url === "object") url = url.url || url.href || null;
    if (typeof url === "string" && url.trim()) {
      buffers.push(await decodeImageValue(url, options));
    }
  }
  if (buffers.length === 0) {
    throw new ProviderError("Provider response contained no image data.", { code: "NO_IMAGE_DATA" });
  }
  return buffers;
}

function validateBuffers(buffers, model = null) {
  return buffers.map((buffer, index) => {
    try {
      return { buffer, meta: validateAsset(buffer), ...(model ? { model } : {}) };
    } catch (error) {
      if (error instanceof ImageIntegrityError) {
        throw new ImageIntegrityError(`image ${index + 1}/${buffers.length}: ${error.message}`, { cause: error });
      }
      throw error;
    }
  });
}

/* -------------------------------------------------------------------------- */
/* Input files for /images/edits                                              */
/* -------------------------------------------------------------------------- */

function isPathInside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function allowExternalInputs(env = process.env) {
  const raw = String(env.IMAGEGEN_ALLOW_EXTERNAL_INPUTS || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

async function canonicalPath(filePath) {
  try {
    return await realpath(filePath);
  } catch {
    return resolve(filePath);
  }
}

async function assertAllowedInputPath(targetPath, { workspace, env = process.env, label = "Input image" } = {}) {
  if (allowExternalInputs(env)) return;
  const root = await canonicalPath(workspace || workspaceRoot(env));
  const resolvedTarget = await canonicalPath(targetPath);
  if (isPathInside(root, resolvedTarget)) return;
  try {
    const paths = await assetPathsForInput({ workspace: workspace || workspaceRoot(env), env });
    const comparable = (path) => process.platform === "win32" ? path.toLowerCase() : path;
    const target = comparable(resolvedTarget);
    if (paths.some((path) => comparable(resolve(path)) === target)) return;
    for (const path of paths) {
      if (comparable(await canonicalPath(path)) === target) return;
    }
  } catch {
    /* ignore index load errors and fall through to rejection */
  }
  throw new ClientArgumentError(
    `${label} path must be inside the current workspace or registered in the global gallery: ${targetPath}`,
    { code: "INPUT_OUTSIDE_WORKSPACE" },
  );
}

async function readInputImage(value, { workspace, index = 0, label = "Input image", signal } = {}) {
  const path = resolveWorkspacePath(value, { workspace });
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    throw new ClientArgumentError(`${label} not found: ${path}`, { code: "INPUT_NOT_FOUND", cause: error });
  }
  if (!info.isFile()) throw new ClientArgumentError(`${label} is not a file: ${path}`, { code: "INPUT_NOT_FILE" });
  await assertAllowedInputPath(path, { workspace, label });
  if (info.size <= 0) throw new ClientArgumentError(`${label} is empty: ${path}`, { code: "INPUT_EMPTY" });
  if (info.size > MAX_INPUT_BYTES) {
    throw new ClientArgumentError(`${label} exceeds 64 MiB: ${path}`, { code: "INPUT_TOO_LARGE" });
  }
  const buffer = await readFile(path, { signal });
  const format = detectFormat(buffer);
  if (!format) {
    throw new ClientArgumentError(`Unsupported ${label.toLowerCase()} format: ${path}`, { code: "INPUT_FORMAT" });
  }
  return {
    path,
    buffer,
    format,
    mimeType: MIME_TYPES[format],
    filename: basename(path) || `image-${index + 1}.png`,
  };
}

async function resolveMarkup(markup, { workspace, signal } = {}) {
  if (markup === undefined || markup === null) return null;
  if (typeof markup === "object") {
    const value = JSON.stringify(markup);
    if (Buffer.byteLength(value) > MAX_MARKUP_BYTES) {
      throw new ClientArgumentError("markup JSON exceeds 1 MiB.", { code: "MARKUP_TOO_LARGE" });
    }
    return { kind: "text", value };
  }
  const text = String(markup);
  if (!text.trim()) return null;
  if (text.trim().startsWith("<")) {
    if (Buffer.byteLength(text) > MAX_MARKUP_BYTES) {
      throw new ClientArgumentError("markup markup exceeds 1 MiB.", { code: "MARKUP_TOO_LARGE" });
    }
    return { kind: "text", value: text };
  }
  let maybePath;
  try {
    maybePath = resolveWorkspacePath(text, { workspace });
  } catch {
    maybePath = null;
  }
  if (maybePath) {
    try {
      const info = await stat(maybePath);
      if (info.isFile()) {
        await assertAllowedInputPath(maybePath, { workspace, label: "Markup file" });
        if (info.size > MAX_INPUT_BYTES) {
          throw new ClientArgumentError("markup file exceeds 64 MiB.", { code: "MARKUP_TOO_LARGE" });
        }
        const buffer = await readFile(maybePath, { signal });
        const format = detectFormat(buffer);
        if (format) {
          return {
            kind: "file",
            file: {
              path: maybePath,
              buffer,
              format,
              mimeType: MIME_TYPES[format],
              filename: basename(maybePath) || "markup.png",
            },
          };
        }
        if (buffer.length > MAX_MARKUP_BYTES) {
          throw new ClientArgumentError("markup text file exceeds 1 MiB.", { code: "MARKUP_TOO_LARGE" });
        }
        if (buffer.includes(0)) {
          throw new ClientArgumentError(
            `markup file is neither an image nor UTF-8 text: ${maybePath}`,
            { code: "MARKUP_FORMAT" },
          );
        }
        return { kind: "text", value: buffer.toString("utf8") };
      }
      if (info.isDirectory()) {
        throw new ClientArgumentError(`markup path is a directory: ${maybePath}`, { code: "MARKUP_IS_DIRECTORY" });
      }
    } catch (error) {
      if (error instanceof ClientArgumentError) throw error;
      if (error.code !== "ENOENT") {
        throw new ClientArgumentError(`Cannot read markup file ${maybePath}: ${error.message}`, {
          code: "MARKUP_READ",
          cause: error,
        });
      }
    }
  }
  if (Buffer.byteLength(text) > MAX_MARKUP_BYTES) {
    throw new ClientArgumentError("markup text exceeds 1 MiB.", { code: "MARKUP_TOO_LARGE" });
  }
  return { kind: "text", value: text };
}

/* -------------------------------------------------------------------------- */
/* Payload building                                                           */
/* -------------------------------------------------------------------------- */

const SEPARATE_IMAGES_RE = /(?:\b\d+\s*(?:张|幅|个|款)|\b(?:two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:separate\s+)?(?:images|pictures|photos|photographs|portraits|variants)\b|\bseparate\s+(?:images|pictures|photos|photographs|portraits)\b|分别|每张|独立(?:的)?(?:图片|图像|照片)|多张|多个版本|一组(?:图片|照片)|\bset\s+of\s+(?:\d+\s+)?(?:images|pictures|photos|photographs|portraits)\b)/i;
const COLLAGE_RE = /(?:拼图|对比图|九宫格|多格|分格|拼贴|\bcollage\b|\bcontact\s+sheet\b|\bdiptych\b|\btriptych\b|\bgrid\b|\bcomparison\s+(?:image|board|sheet)\b|\bside[- ]by[- ]side\b|\bmontage\b)/i;
const FORBID_COLLAGE_RE = /(?:不要拼图|禁止拼图|不支持拼图|不能拼图|\bno\s+collage\b|\bnot\s+a\s+collage\b|\bwithout\s+(?:a\s+)?collage\b)/i;

function standaloneVariantPrompt(prompt, variantIndex, variantCount) {
  return `${prompt}\n\nCRITICAL OUTPUT CONSTRAINT: This request is variant ${variantIndex} of ${variantCount}. Generate exactly one standalone image only. Treat any wording in the prompt such as "three images", "3张", "a set of", or "separate portraits" as referring to the overall batch, not to this single output. Do not combine variants or scenes into one image.`;
}

function promptForVariant(prompt, variantIndex, variantCount) {
  if (variantCount <= 1 || !SEPARATE_IMAGES_RE.test(prompt)) return prompt;
  const asksForCollage = COLLAGE_RE.test(prompt) && !FORBID_COLLAGE_RE.test(prompt);
  return asksForCollage ? prompt : standaloneVariantPrompt(prompt, variantIndex, variantCount);
}

function buildGenerationPayload({ model, route, params, intent }) {
  const payload = {
    model,
    prompt: params.prompt,
    n: 1,
    size: params.size,
    quality: params.quality,
  };
  if (params.complexity !== undefined && params.complexity !== null && params.complexity !== "") {
    payload.complexity = params.complexity;
  }
  if (params.background) payload.background = params.background;
  if (intent === "gif") {
    payload.output_format = route.outputFormat || params.outputFormat || "gif";
    if (params.frameCount !== undefined) payload.frame_count = params.frameCount;
    if (params.frameDurationMs !== undefined) payload.frame_duration_ms = params.frameDurationMs;
  } else if (params.outputFormat) {
    payload.output_format = params.outputFormat;
  }
  for (const key of Object.keys(payload)) {
    if (payload[key] === undefined || payload[key] === null || payload[key] === "") delete payload[key];
  }
  return payload;
}

function buildEditForm({ model, route, params, intent }) {
  const form = new FormData();
  const fields = {
    model,
    prompt: params.prompt,
    n: "1",
    size: params.size,
    quality: params.quality,
    output_format: intent === "gif"
      ? (route.outputFormat || (params.outputFormat === "gif" ? "gif" : undefined))
      : params.outputFormat,
    background: params.background,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === "") continue;
    form.append(key, String(value));
  }
  for (const file of params.inputFiles) {
    form.append("image", new Blob([file.buffer], { type: file.mimeType }), file.filename);
  }
  if (params.maskFile) {
    form.append("mask", new Blob([params.maskFile.buffer], { type: params.maskFile.mimeType }), params.maskFile.filename);
  }
  if (params.markupValue) {
    if (params.markupValue.kind === "file") {
      const file = params.markupValue.file;
      form.append("markup", new Blob([file.buffer], { type: file.mimeType }), file.filename);
    } else {
      form.append("markup", params.markupValue.value);
    }
  }
  return form;
}

/* -------------------------------------------------------------------------- */
/* Single requests                                                            */
/* -------------------------------------------------------------------------- */

// All image POSTs share this FIFO within one MCP process. Downloads are separate.
let activePosts = 0;
const postQueue = [];

function pumpPosts() {
  while (postQueue.length && activePosts < postQueue[0].limit) {
    const job = postQueue.shift();
    job.signal.removeEventListener("abort", job.cancel);
    activePosts += 1;
    void Promise.resolve().then(() => {
      job.signal.throwIfAborted();
      return job.task();
    }).then(job.resolve, job.reject).finally(() => {
      activePosts -= 1;
      pumpPosts();
    });
  }
}

function queuePost(limit, signal, task) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const job = { limit, signal, task, resolve, reject, cancel: () => {
      const index = postQueue.indexOf(job);
      if (index !== -1) postQueue.splice(index, 1);
      reject(signal.reason);
      pumpPosts();
    }};
    postQueue.push(job);
    signal.addEventListener("abort", job.cancel, { once: true });
    pumpPosts();
  });
}

function withAbort(signal, task) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return task();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

function makeOperation(timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  const totals = {};
  const add = (stage, start) => {
    totals[stage] = (totals[stage] || 0) + (performance.now() - start);
  };
  const time = async (stage, task) => {
    const start = performance.now();
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      add(stage, start);
    }
  };
  return { signal, totals, add, time };
}

function deadlineError(stage, cause) {
  return new ClientError("Operation time limit reached during " + stage + ".", {
    code: "OPERATION_DEADLINE", cause,
  });
}

// Keep the client error code and cause; the job boundary uses this stage to
// distinguish a failed artifact operation from a failed generation request.
function markGeneratedResult(error, stage = "download") {
  const failure = error instanceof Error ? error : new Error(String(error));
  failure.generatedResultStage = stage;
  return failure;
}

async function performOnce({ cfg, model, route, params, intent, operation }) {
  const edit = intent === "edit";
  const url = cfg.baseUrl + (edit ? "/images/edits" : "/images/generations");
  const { signal, time, add } = operation;
  const queued = performance.now();
  let dequeued = false;
  let dispatched = false;
  let response;
  let body;
  try {
    ({ response, body } = await queuePost(cfg.maxConcurrency, signal, async () => {
      dequeued = true;
      add("queue_ms", queued);
      const requestBody = edit
        ? buildEditForm({ model, route, params, intent })
        : JSON.stringify(buildGenerationPayload({ model, route, params, intent }));
      const postSignal = AbortSignal.any([signal, AbortSignal.timeout(cfg.timeoutMs)]);
      const response = await time("post_headers_ms", () => {
        dispatched = true;
        return fetchWithTransportErrors(url, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + cfg.apiKey,
            ...(!edit ? { "Content-Type": "application/json" } : {}),
            Accept: "application/json",
            "User-Agent": SERVER_USER_AGENT,
          },
          body: requestBody,
          signal: postSignal,
        });
      });
      if (!response.ok) {
        const started = performance.now();
        const text = await readPostErrorBody(response);
        add("post_body_ms", started);
        throw providerErrorFromResponse({ status: response.status, text, url, model, payload: safeJson(text) });
      }
      try {
        return { response, body: await time("post_body_ms", () => readBodyLimited(response)) };
      } catch (error) {
        if (signal.aborted) await response.body?.cancel().catch(() => {});
        throw error;
      }
    }));
  } catch (error) {
    if (!dequeued) add("queue_ms", queued);
    if (dispatched && (error instanceof TransientTransportError || error.code === "NETWORK" || error.name === "TimeoutError")) {
      throw new ProviderError("Generation POST did not complete (outcome unknown; not retried): " + error.message, {
        code: "POST_RESULT_UNKNOWN", cause: error,
      });
    }
    if (signal.aborted && !dispatched) throw deadlineError("the generation queue", error);
    throw error;
  }

  if (signal.aborted) throw deadlineError("reading the generated result", signal.reason);
  // Skip UTF-8 conversion and JSON parsing for recognizable raw images.
  let buffers;
  if (body.length && detectFormat(body)) {
    buffers = [body];
  } else {
    const text = body.toString("utf8");
    const data = safeJson(text);
    if (data?.error) {
      throw providerErrorFromResponse({ status: response.status, text, url, model, payload: data });
    }
    if (data) {
      buffers = await extractImages(data, { timeoutMs: cfg.downloadTimeoutMs, signal, time });
    } else if (body.length && (response.headers.get("content-type") || "").toLowerCase().startsWith("image/")) {
      buffers = [body];
    } else {
      throw new ProviderError("Provider returned non-JSON (HTTP " + response.status + ") from " + safeHost(url) + ".", {
        status: response.status, code: "NON_JSON", body: redactSecrets(text).slice(0, 2000),
      });
    }
  }
  if (signal.aborted) throw deadlineError("validating the generated result", signal.reason);
  const images = await time("validation_ms", () => validateBuffers(buffers.map((value) => assertNotTooLarge(value, "Image")), model));
  return { images, model };
}

function safeJson(text) {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Batch + self-healing executor                                              */
/* -------------------------------------------------------------------------- */

async function runVariantBatch({
  cfg,
  model,
  route,
  params,
  intent,
  indexes,
  count,
  operation,
  onVariantSettled,
  deferModelUnavailable = false,
  fallbackNote = null,
}) {
  const targets = indexes || Array.from({ length: count }, (_, index) => index);
  const settled = new Array(count).fill(null);
  const notify = async (index, outcome, bounded = true) => {
    if (!onVariantSettled) return;
    if (!bounded) {
      await onVariantSettled(index, outcome, operation.signal);
      return;
    }
    try {
      await operation.time("persistence_ms", () => withAbort(
        operation.signal,
        () => onVariantSettled(index, outcome, operation.signal),
      ));
    } catch (error) {
      if (operation.signal.aborted) throw deadlineError("saving generated image", error);
      throw error;
    }
  };
  await Promise.all(targets.map(async (variantIndex) => {
    const started = performance.now();
    try {
      const variantParams = Array.isArray(params.prompts)
        ? { ...params, prompt: params.prompts[variantIndex] }
        : params.retryPrompt !== undefined
          ? { ...params, prompt: params.retryPrompt }
          : count > 1
            ? { ...params, prompt: promptForVariant(params.prompt, variantIndex + 1, count) }
            : params;
      const value = await performOnce({ cfg, model, route, params: variantParams, intent, operation });
      const outcome = {
        status: "fulfilled",
        value: {
          ...value,
          elapsedS: round1((performance.now() - started) / 1000),
          ...(fallbackNote ? { fallbackNote } : {}),
        },
      };
      settled[variantIndex] = outcome;
      try {
        await notify(variantIndex, outcome);
      } catch (error) {
        throw markGeneratedResult(error, "save");
      }
    } catch (reason) {
      const outcome = { status: "rejected", reason };
      settled[variantIndex] = outcome;
      if (!deferModelUnavailable || !(reason instanceof ModelUnavailableError)) await notify(variantIndex, outcome, false);
    }
  }));
  return settled;
}

/**
 * Resolve a model, run all variants, and translate a model-unavailable error
 * into one downgrade retry from the cached catalog (never more than once).
 */
async function executeWithHealing({ intent, params, routeOptions, endpoint, prepare, onVariantSettled }) {
  const started = performance.now();
  const cfg = await getProviderConfig();
  if (!cfg.baseUrl) {
    throw new ClientArgumentError(
      "No provider base_url configured. Save one in the gallery settings or set IMAGEGEN_BASE_URL.",
      { code: "NO_BASE_URL" },
    );
  }
  if (!cfg.apiKey) {
    throw new MissingApiKeyError(
      "No API key configured. Save one in the gallery settings or set IMAGEGEN_API_KEY.",
    );
  }

  const operation = makeOperation(cfg.operationTimeoutMs);
  const waitFor = async (stage, task) => {
    try {
      return await operation.time(stage, () => withAbort(operation.signal, task));
    } catch (error) {
      const failure = operation.signal.aborted ? deadlineError(stage, error) : error;
      failure.timings = summarizeTimings(operation, started);
      throw failure;
    }
  };
  const prepared = prepare ? await waitFor("input_ms", () => prepare(operation.signal)) : {};
  const effectiveParams = {
    ...params,
    ...prepared,
    prompt: requirePrompt(params.prompt),
    size: params.size || (intent === "gif" ? cfg.defaults.gif_size || "512x768" : cfg.defaults.size || "1536x1536"),
    quality: params.quality || cfg.defaults.quality || "auto",
    background: params.background || cfg.defaults.background,
    outputFormat: params.outputFormat || (intent === "gif" ? undefined : cfg.defaults.output_format),
  };

  const mode = routeOptions.mode || cfg.defaultMode;
  const configuredDefault = intent === "gif"
    ? ""
    : mode === "quality" ? cfg.defaultModelQuality : cfg.defaultModelFast;
  const explicitModel = typeof routeOptions.explicitModel === "string" && routeOptions.explicitModel.trim()
    ? routeOptions.explicitModel.trim()
    : configuredDefault;
  const options = {
    ...routeOptions,
    intent,
    mode,
    resolution: routeOptions.resolution || (intent === "gif" ? "1k" : "2k"),
    explicitModel,
  };

  const catalog = await waitFor("catalog_ms", () => getCatalog({ autoRefresh: false }));
  if (!catalog.models.length) {
    throw new CatalogError("模型列表为空，请在画廊设置中点击‘检测连接’", { code: "NO_MODELS" });
  }
  const route = routeModel(catalog, options);
  let model = route.model;
  const notes = [...route.notes];
  let fallbackNote = joinNotes(route.notes);
  let usedRoute = route;

  const count = Math.max(1, Number(effectiveParams.n) || 1);
  let settled = await runVariantBatch({
    cfg,
    model,
    route,
    params: effectiveParams,
    intent,
    count,
    operation,
    onVariantSettled,
    deferModelUnavailable: true,
    fallbackNote,
  });

  const firstUnavailable = settled
    .map((entry, index) => (entry && entry.status === "rejected" && entry.reason instanceof ModelUnavailableError
      ? { index, reason: entry.reason }
      : null))
    .filter(Boolean)[0];

  const retriedIndexes = new Set();
  if (firstUnavailable && !operation.signal.aborted) {
    let fallbackRoute = null;
    try {
      fallbackRoute = routeModel(catalog, {
        ...options,
        explicitModel: undefined,
        excludeModels: [...(options.excludeModels || []), model],
      });
    } catch (error) {
      log(`model fallback routing failed: ${error.message}`);
    }
    if (fallbackRoute && fallbackRoute.model && fallbackRoute.model !== model) {
      log(`model ${model} unavailable; retrying with ${fallbackRoute.model} from the cached catalog`);
      const retryIndexes = settled
        .map((entry, index) => (entry && entry.status === "rejected" && entry.reason instanceof ModelUnavailableError ? index : null))
        .filter((index) => index !== null);
      const retryNote = `Model "${model}" was unavailable; retried once with "${fallbackRoute.model}" from the cached catalog.`;
      const retried = await runVariantBatch({
        cfg,
        model: fallbackRoute.model,
        route: fallbackRoute,
        params: effectiveParams,
        intent,
        indexes: retryIndexes,
        count,
        operation,
        onVariantSettled,
        fallbackNote: joinNotes(fallbackNote, retryNote),
      });
      for (const index of retryIndexes) {
        settled[index] = retried[index];
        retriedIndexes.add(index);
      }
      fallbackNote = joinNotes(fallbackNote, retryNote);
      notes.push(...fallbackRoute.notes);
      usedRoute = fallbackRoute;
    } else {
      notes.push(`Model "${model}" is unavailable and no alternative model was found.`);
    }
  }

  for (const [index, entry] of settled.entries()) {
    if (!entry || entry.status !== "rejected" || !(entry.reason instanceof ModelUnavailableError) || retriedIndexes.has(index)) continue;
    if (onVariantSettled) await onVariantSettled(index, entry, operation.signal);
  }

  const images = [];
  const errors = [];
  let firstReason = null;
  settled.forEach((entry, index) => {
    if (entry && entry.status === "fulfilled") {
      const entryModel = entry.value.model || model;
      for (const item of entry.value.images) {
        images.push({ ...item, model: item.model || entryModel });
      }
    } else if (entry && entry.status === "rejected") {
      if (!firstReason) firstReason = entry.reason;
      errors.push({
        variant: index + 1,
        code: entry.reason && entry.reason.code ? entry.reason.code : "ERROR",
        message: redactSecrets(entry.reason && entry.reason.message ? entry.reason.message : String(entry.reason)).slice(0, 500),
      });
    }
  });

  if (images.length === 0) {
    if (firstReason) {
      firstReason.variantErrors = errors;
      firstReason.timings = summarizeTimings(operation, started);
      throw firstReason;
    }
    throw new ProviderError("Provider returned no complete images.", { code: "NO_IMAGES" });
  }

  const modelsUsed = [...new Set(images.map((item) => item.model).filter(Boolean))];
  const summaryModel = modelsUsed.length === 1 ? modelsUsed[0] : (images[0].model || model);

  if (errors.length > 0) {
    fallbackNote = joinNotes(fallbackNote, `${errors.length} of ${count} variant(s) failed.`);
  }

  const timings = summarizeTimings(operation, started);
  return {
    images,
    model: summaryModel,
    modelsUsed,
    requestedModel: options.explicitModel || null,
    route: usedRoute,
    fallbackNote,
    notes,
    partial: errors.length > 0,
    errors,
    timings,
    elapsedMs: timings.client_ms,
    elapsedS: round1(timings.client_ms / 1000),
    endpoint,
    requestedN: count,
  };
}

// Parallel variants can overlap; totals are not necessarily wall-clock times.
function summarizeTimings(operation, started) {
  return { ...Object.fromEntries(Object.entries(operation.totals).map(([key, value]) => [key, Math.round(value)])),
    client_ms: Math.round(performance.now() - started) };
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

/** Generate one or more still images (PNG/JPEG/WebP/SVG as requested). */
export async function generateStill({
  prompt,
  prompts,
  retryPrompt,
  n,
  mode,
  resolution,
  model,
  size,
  quality,
  outputFormat,
  background,
  complexity,
  excludeModels,
  onVariantSettled,
} = {}) {
  const normalizedPrompts = normalizePrompts(prompts);
  const count = normalizeN(n, normalizedPrompts?.length ?? 1);
  if (normalizedPrompts && n !== undefined && n !== null && n !== "" && count !== normalizedPrompts.length) {
    throw new ClientArgumentError("n must match the number of prompts entries.", { code: "BAD_N" });
  }
  return executeWithHealing({
    intent: "image",
    onVariantSettled,
    params: {
      prompt: requirePrompt(prompt),
      prompts: normalizedPrompts,
      retryPrompt,
      n: count,
      size,
      quality,
      outputFormat: normalizeEnum(outputFormat, ["png", "jpeg", "webp", "svg"], undefined),
      background: normalizeEnum(background, ["transparent", "opaque", "auto"], undefined),
      complexity,
    },
    routeOptions: { mode, resolution, explicitModel: model, excludeModels },
    endpoint: "/images/generations",
  });
}

/** Generate a looping GIF; routes to a dedicated GIF model when available. */
export async function generateGif({
  prompt,
  frameCount = 8,
  frameDurationMs = 200,
  mode,
  resolution,
  model,
  size,
  quality,
  background,
  excludeModels,
  onVariantSettled,
} = {}) {
  const frames = Number.parseInt(frameCount, 10);
  if (!Number.isFinite(frames) || frames < 2 || frames > 64) {
    throw new ClientArgumentError("frame_count must be an integer between 2 and 64.", { code: "BAD_FRAME_COUNT" });
  }
  const duration = Number.parseInt(frameDurationMs, 10);
  if (!Number.isFinite(duration) || duration < 20 || duration > 2000) {
    throw new ClientArgumentError("frame_duration_ms must be an integer between 20 and 2000.", {
      code: "BAD_FRAME_DURATION",
    });
  }
  return executeWithHealing({
    intent: "gif",
    onVariantSettled,
    params: {
      prompt: requirePrompt(prompt),
      n: 1,
      size,
      quality,
      background: normalizeEnum(background, ["transparent", "opaque", "auto"], undefined),
      frameCount: frames,
      frameDurationMs: duration,
    },
    routeOptions: { mode, resolution, explicitModel: model, excludeModels },
    endpoint: "/images/generations",
  });
}

/** Edit / fuse one or more reference images (mask XOR markup). */
export async function editImages({
  prompt,
  image,
  mask,
  markup,
  n = 1,
  mode,
  resolution,
  model,
  size,
  quality,
  outputFormat,
  background,
  excludeModels,
  onVariantSettled,
} = {}) {
  const text = requirePrompt(prompt);
  const paths = Array.isArray(image) ? image : image ? [image] : [];
  if (paths.length === 0) throw new ClientArgumentError("image is required (one path or an array of paths).");
  if (paths.length > MAX_INPUT_IMAGES) {
    throw new ClientArgumentError(`At most ${MAX_INPUT_IMAGES} input images are supported.`, { code: "TOO_MANY_IMAGES" });
  }
  for (const path of paths) {
    if (typeof path !== "string" || !path.trim()) {
      throw new ClientArgumentError("Every image entry must be a non-empty path string.");
    }
  }
  const hasMask = typeof mask === "string" ? mask.trim() !== "" : mask !== undefined && mask !== null;
  const hasMarkup = markup !== undefined && markup !== null && !(typeof markup === "string" && markup.trim() === "");
  if (hasMask && hasMarkup) {
    throw new ClientArgumentError("mask and markup are mutually exclusive; provide only one of them.", {
      code: "MASK_MARKUP_CONFLICT",
    });
  }

  return executeWithHealing({
    intent: "edit",
    onVariantSettled,
    async prepare(signal) {
      const inputFiles = [];
      for (let index = 0; index < paths.length; index += 1) {
        signal.throwIfAborted();
        inputFiles.push(await readInputImage(paths[index], { index, signal }));
      }
      const maskFile = hasMask ? await readInputImage(mask, { label: "Mask image", signal }) : null;
      const markupValue = hasMarkup ? await resolveMarkup(markup, { signal }) : null;
      return { inputFiles, maskFile, markupValue };
    },
    params: {
      prompt: text,
      n: normalizeN(n),
      size,
      quality,
      outputFormat: normalizeEnum(outputFormat, ["png", "jpeg", "webp", "svg"], undefined),
      background: normalizeEnum(background, ["transparent", "opaque", "auto"], undefined),
    },
    routeOptions: { mode, resolution, explicitModel: model, excludeModels },
    endpoint: "/images/edits",
  });
}

export { ImageIntegrityError, isModelUnavailableError };

// Intuitive aliases for callers that mirror tool names.
export const generateImage = generateStill;
export const editImage = editImages;
