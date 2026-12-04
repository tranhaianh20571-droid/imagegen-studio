#!/usr/bin/env node
// imagegen-studio MCP server (stdio JSON-RPC 2.0, zero runtime dependencies).
//
// Registers 7 model-facing tools, 6 app-only tools, the inline result card and
// the sidebar gallery resources, and the chunked asset resource template.
//
// Protocol compatibility: 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05,
// 2024-10-07 (the requested version is echoed when supported).
//
// Hard rule: image/GIF/SVG bytes never appear in a model tool result. The card
// and gallery fetch them through resources/read (single blob or 2 MiB chunks).

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  describeProviderConfig,
  getProviderConfig,
  maskKeySource,
  primeProviderConfig,
  redactSecrets,
  saveProviderSettings,
} from "./config.mjs";
import {
  clearCatalogCache,
  getCatalog,
  refreshCatalog,
} from "./catalog.mjs";
import { editImages, generateGif, generateStill } from "./client.mjs";
import {
  createJob,
  getJob,
  jobSnapshot,
  loadPersistedJob,
  retrySlot,
  setJobPersistence,
  waitForJob,
} from "./jobs.mjs";
import {
  AssetError,
  STATE_URI,
  getAssetById,
  listAssets,
  loadJobSnapshot,
  primeRegistry,
  readAssetResource,
  removeAssetRecord,
  removeAssetRecords,
  saveJobSnapshot,
  saveOneImage,
  snapshotState,
  slugify,
  timestamp,
  workspaceRoot,
} from "./store.mjs";

export const SERVER_NAME = "imagegen-studio";
export const SERVER_VERSION = "0.2.8";
export const CARD_URI = "ui://imagegen-studio/card.html";
export const GALLERY_URI = "ui://imagegen-studio/gallery.html";
export const HTML_MIME = "text/html;profile=mcp-app";
export const LATEST_PROTOCOL_VERSION = "2025-11-25";
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
]);
export const MAX_TOOL_TEXT_BYTES = 2048;

const INSTRUCTIONS = [
  "ImageGen Studio: use generate_image for still images/SVG, generate_gif for looping GIFs, and edit_image for edits (mask XOR markup).",
  "For N>=2 requested images, call generate_image exactly once: use prompt+n when every image has the same description, or prompts (2-4 complete single-image descriptions) with prompt as the overall title when each image should differ. Never split one multi-image request across multiple calls. For a collage/comparison image/grid, use n=1 and describe the complete composition in prompt.",
  "These three tools submit a job and return immediately with job_id. You must then call wait_images(job_id) before replying or starting an edit; if it returns status=running, call wait_images again with the same job_id.",
  "Pass await_s (0-120, default 0) to skip that second call: when the job finishes inside the budget the submit call already returns the final assets, otherwise it returns job_id as usual. Use await_s only when the user does not need to watch progress, because the result card appears only after the call returns.",
  "Do not poll job resources yourself and do not submit the same request again while waiting. Only wait_images returns the saved absolute paths, actual pixel size, model and elapsed time.",
  "Defaults: mode=quality (gpt-image-2.6-sunburst) for generation, GIF and edits; still resolution=2k, still size=1536x1536, GIF resolution=1k, GIF size=512x768, quality=auto. Pass mode=fast explicitly for flare, and keep the same mode across an edit chain.",
  "The inline card and gallery render binaries, so never read image files back or request base64. Never write Python/Pillow/ffmpeg scripts to fake images, and pass only exact returned paths to edit_image.",
].join(" ");

/* -------------------------------------------------------------------------- */
/* Tool schemas                                                               */
/* -------------------------------------------------------------------------- */

const PROMPT_PROP = {
  type: "string",
  minLength: 1,
  description: "What to draw or change. Be concrete: subject, style, composition, lighting, palette, and any verbatim text.",
};

const MODE_PROP = {
  type: "string",
  enum: ["fast", "quality"],
  default: "quality",
  description: "quality routes to the sunburst series (default); fast routes to the flare series for quicker drafts. Explicit mode always wins.",
};

const RESOLUTION_PROP = {
  type: "string",
  enum: ["1k", "2k", "4k"],
  default: "2k",
  description: "Requested still-image resolution tier. Defaults to 2k; routes to -2k/-4k model variants when the catalog has them, otherwise to the best available variant with a note. The actual pixel size is reported.",
};

const RESOLUTION_PROP_GIF = {
  type: "string",
  enum: ["1k", "2k", "4k"],
  default: "1k",
  description: "Requested GIF resolution tier. Defaults to 1k because GIF providers commonly support only small presets; actual dimensions and frame count are provider-controlled.",
};

const QUALITY_PROP = {
  type: "string",
  enum: ["low", "medium", "high", "auto"],
  description: "Provider quality knob. Defaults to auto; high can take several minutes on 2.6 models.",
};

const OUTPUT_FORMAT_PROP = {
  type: "string",
  enum: ["png", "jpeg", "webp", "svg"],
  description: "Requested container. The real format is sniffed from the bytes and used for the file extension.",
};

const BACKGROUND_PROP = {
  type: "string",
  enum: ["transparent", "opaque", "auto"],
  description: "Background handling; only sent when set.",
};

// Optional fast path: wait inside the submit call instead of spending another
// model round trip on wait_images. Default 0 keeps the immediate progress card.
const AWAIT_PROP = {
  type: "integer",
  minimum: 0,
  maximum: 120,
  default: 0,
  description: "Seconds to wait for completion before returning job_id. Default 0 returns job_id immediately so the progress card appears at once; a value such as 45 returns the final assets directly when the job finishes in time, at the cost of the card appearing later.",
};

const SIZE_PROP = {
  type: "string",
  description: "Requested still-image WxH, e.g. 1536x1536, 2304x1536 or 1536x2304. Defaults to 1536x1536 (2K square). The provider may ignore it; the result reports actual width/height.",
};

const SIZE_PROP_GIF = {
  type: "string",
  description: "Requested GIF WxH. Defaults to 512x768, a conservative size for broad provider compatibility. Larger sizes may be rejected; actual dimensions and frame count are provider-controlled.",
};

const MODEL_PROP = {
  type: "string",
  description: "Explicit provider model id. Omit to use deterministic routing (quality=sunburst by default, fast=flare, gif=dedicated gif model or sunburst fallback).",
};

const OUTPUT_PATH_PROP = {
  type: "string",
  description: "Absolute path, or path relative to the workspace. Extension is optional and is replaced by the real format. Defaults to generated-images/<slug>-<stamp>.<ext>.",
};

const FORCE_PROP = {
  type: "boolean",
  default: false,
  description: "Overwrite an existing file instead of creating -v2/-v3 versions.",
};

const N_PROP = {
  type: "integer",
  minimum: 1,
  maximum: 4,
  default: 1,
  description: "Number of variants. All generation, GIF and edit calls share up to 4 upstream requests per server process.",
};

const N_PROP_GENERATE = {
  type: N_PROP.type,
  minimum: N_PROP.minimum,
  maximum: N_PROP.maximum,
  description: "Number of variants. Defaults to 1, or prompts.length when prompts is supplied; an explicit value must match prompts.length. All generation calls share up to 4 upstream requests per server process.",
};

const PROMPTS_PROP = {
  type: "array",
  items: { type: "string", minLength: 1 },
  minItems: 2,
  maxItems: 4,
  description: "Optional complete single-image descriptions for one multi-image job. Each entry is sent verbatim as its own upstream prompt without prompt concatenation or added constraints. prompt remains required and becomes the job/card title and default filename prefix. n defaults to prompts.length and must match when supplied. Supported with other generation options, including output_format=svg.",
};

const COMPLEXITY_PROP = {
  anyOf: [{ type: "integer" }, { type: "string" }],
  description: "Optional provider-specific complexity hint; only sent when provided.",
};

const CARD_VISIBILITY = Object.freeze({ ui: { resourceUri: CARD_URI, visibility: ["model", "app"] } });
const APP_ONLY_VISIBILITY = Object.freeze({ ui: { visibility: ["app"] } });
const MODEL_ONLY_VISIBILITY = Object.freeze({ ui: { visibility: ["model"] } });
const NORMAL_VISIBILITY = Object.freeze({ ui: { visibility: ["model", "app"] } });
const GALLERY_META = Object.freeze({
  ui: { resourceUri: GALLERY_URI, surface: SERVER_NAME, visibility: ["model", "app"] },
  "openai/ui": { preferredModelDisplayMode: "fullscreen" },
});

export const TOOLS = Object.freeze([
  {
    name: "generate_image",
    description:
      "Submit a still image (PNG/JPEG/WebP) or SVG generation job and return job_id immediately. Then call wait_images(job_id) for saved absolute paths, actual pixel size, model and elapsed time. For N>=2 images, call once only: use prompt+n for identical descriptions, or prompts (2-4 distinct complete single-image descriptions) with prompt as the overall title for different images. Each prompt is sent verbatim and all images share one result card. For a collage/comparison/grid, use n=1 and describe the complete composition in prompt. Defaults: mode=quality (sunburst), resolution=2k, size=1536x1536, quality=auto.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: PROMPT_PROP,
        prompts: PROMPTS_PROP,
        n: N_PROP_GENERATE,
        mode: MODE_PROP,
        resolution: RESOLUTION_PROP,
        quality: QUALITY_PROP,
        output_format: OUTPUT_FORMAT_PROP,
        background: BACKGROUND_PROP,
        size: SIZE_PROP,
        model: MODEL_PROP,
        output_path: OUTPUT_PATH_PROP,
        force: FORCE_PROP,
        complexity: COMPLEXITY_PROP,
        await_s: AWAIT_PROP,
      },
      required: ["prompt"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: CARD_VISIBILITY,
  },
  {
    name: "generate_gif",
    description:
      "Submit a native looping GIF job and return job_id immediately; then call wait_images(job_id). Never write ffmpeg/Pillow scripts. frame_count 2-64 (default 8), frame_duration_ms 20-2000 (default 200), mode defaults to quality (sunburst), resolution defaults to 1k and size defaults to 512x768. Routes to a dedicated gif model when available, otherwise uses the requested series with output_format=gif.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: PROMPT_PROP,
        frame_count: { type: "integer", minimum: 2, maximum: 64, default: 8, description: "Requested GIF frame count." },
        frame_duration_ms: { type: "integer", minimum: 20, maximum: 2000, default: 200, description: "Delay per frame in milliseconds." },
        mode: MODE_PROP,
        resolution: RESOLUTION_PROP_GIF,
        quality: QUALITY_PROP,
        background: BACKGROUND_PROP,
        size: SIZE_PROP_GIF,
        model: MODEL_PROP,
        output_path: OUTPUT_PATH_PROP,
        force: FORCE_PROP,
        await_s: AWAIT_PROP,
      },
      required: ["prompt"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: CARD_VISIBILITY,
  },
  {
    name: "edit_image",
    description:
      "Submit an edit/restyle/fusion job and return job_id immediately; then call wait_images(job_id). image accepts one path or an array (max 16) from the current workspace or the global gallery. Provide mask OR markup, never both. Saves a new file and never mutates the input. Defaults to mode=quality (sunburst), resolution=2k, size=1536x1536.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: PROMPT_PROP,
        image: {
          anyOf: [
            { type: "string" },
            { type: "array", items: { type: "string" }, minItems: 1, maxItems: 16 },
          ],
          description: "Input image path(s) inside the current workspace or registered in the session gallery (absolute or workspace-relative).",
        },
        mask: { type: "string", description: "Optional PNG mask path. Mutually exclusive with markup." },
        markup: {
          anyOf: [{ type: "string" }, { type: "object" }],
          description: "Optional annotation layer (JSON object, text, or annotation file path). Mutually exclusive with mask.",
        },
        n: N_PROP,
        mode: MODE_PROP,
        resolution: RESOLUTION_PROP,
        quality: QUALITY_PROP,
        output_format: OUTPUT_FORMAT_PROP,
        background: BACKGROUND_PROP,
        size: SIZE_PROP,
        model: MODEL_PROP,
        output_path: OUTPUT_PATH_PROP,
        force: FORCE_PROP,
        await_s: AWAIT_PROP,
      },
      required: ["prompt", "image"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: CARD_VISIBILITY,
  },
  {
    name: "wait_images",
    description:
      "Wait for a submitted generate_image/generate_gif/edit_image job and return its saved absolute paths and metadata. If status=running, call again with the same job_id. Do not submit the generation request again.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", pattern: "^[A-Za-z0-9_-]{4,64}$", description: "Job id returned by the submission tool." },
        timeout_s: { type: "integer", minimum: 0, maximum: 570, default: 570, description: "Maximum seconds to wait before returning a running snapshot." },
      },
      required: ["job_id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: MODEL_ONLY_VISIBILITY,
  },
  {
    name: "open_gallery",
    description:
      "Request the persistent ImageGen gallery surface in the right sidebar. The global gallery lists assets from all sessions, plays GIFs, filters/searches, manages provider settings and injects exact paths for multi-turn edits.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: GALLERY_META,
  },
  {
    name: "list_models",
    description:
      "List the image model ids the configured provider advertises, the current default model, and the catalog source/freshness. Set refresh=true to force a fresh GET /models (otherwise the 24 h L1/L2 cache is used with zero probe latency).",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", default: false, description: "Force a live catalog refresh." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    _meta: NORMAL_VISIBILITY,
  },
  {
    name: "provider_status",
    description:
      "Show the active provider configuration (base URL, default model, key source, catalog state) without exposing the API key. Set test=true to verify auth and refresh /models over the network; this does not generate an image and consumes no image quota.",
    inputSchema: {
      type: "object",
      properties: {
        test: { type: "boolean", default: false, description: "Verify auth + catalog over the network (free)." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    _meta: NORMAL_VISIBILITY,
  },
  {
    name: "list_assets",
    description:
      "UI-only: list assets from the global gallery registry. Not for model use; the gallery normally reads ui://imagegen-studio/state.json instead.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["all", "image", "gif", "svg"], default: "all" },
        query: { type: "string", description: "Case-insensitive prompt/path search." },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 200 },
        offset: { type: "integer", minimum: 0, default: 0, description: "Number of matching records to skip." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_VISIBILITY,
  },
  {
    name: "remove_asset_record",
    description:
      "UI-only: remove one or more global gallery records and, by default, their registered disk files. Deletion cannot be undone.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string", pattern: "^[A-Za-z0-9_-]{4,64}$" }, minItems: 1, maxItems: 200 },
        id: { type: "string", pattern: "^[A-Za-z0-9_-]{4,64}$", description: "Legacy single-id form." },
        delete_file: { type: "boolean", default: true, description: "Also delete each registered file." },
      },
      anyOf: [{ required: ["ids"] }, { required: ["id"] }],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    _meta: APP_ONLY_VISIBILITY,
  },
  {
    name: "retry_job_slot",
    description: "UI-only: retry one failed image slot in an in-memory generation job.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", pattern: "^[A-Za-z0-9_-]{4,64}$" },
        index: { type: "integer", minimum: 0, maximum: 3 },
      },
      required: ["job_id", "index"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: APP_ONLY_VISIBILITY,
  },
  {
    name: "get_provider_settings",
    description: "UI-only: return redacted provider settings and the cached model list without making a network request.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_VISIBILITY,
  },
  {
    name: "save_provider_settings",
    description: "UI-only: save provider URL, DPAPI-encrypted key, per-mode default models and default mode.",
    inputSchema: {
      type: "object",
      properties: {
        base_url: { type: "string" },
        api_key: { type: "string", description: "Non-empty replaces the stored key; empty leaves it unchanged." },
        clear_api_key: { type: "boolean", default: false },
        default_model_quality: { type: "string", description: "Empty clears the quality default." },
        default_model_fast: { type: "string", description: "Empty clears the fast default." },
        default_mode: { type: "string", enum: ["fast", "quality"] },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY_VISIBILITY,
  },
  {
    name: "test_provider",
    description: "UI-only: force a live provider catalog refresh and report availability, model count and latency.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    _meta: APP_ONLY_VISIBILITY,
  },
]);

/* -------------------------------------------------------------------------- */
/* Tool input helpers                                                         */
/* -------------------------------------------------------------------------- */

class ToolInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "ToolInputError";
    this.code = "INVALID_ARGUMENT";
  }
}

function requirePrompt(value) {
  if (typeof value !== "string" || !value.trim()) throw new ToolInputError("prompt is required and must be a non-empty string.");
  return value.trim();
}

function optionalPrompts(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new ToolInputError("prompts 必须是字符串数组，且包含 2 到 4 条完整的单图描述。");
  if (value.length < 2 || value.length > 4) {
    throw new ToolInputError("prompts 必须包含 2 到 4 条完整的单图描述。");
  }
  if (value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new ToolInputError("prompts 的每一条都必须是非空字符串。");
  }
  return value.slice();
}

function optionalString(value, name) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ToolInputError(`${name} must be a string.`);
  return value.trim() || undefined;
}

function optionalEnum(value, name, allowed) {
  const text = optionalString(value, name);
  if (text === undefined) return undefined;
  if (!allowed.includes(text)) throw new ToolInputError(`${name} must be one of ${allowed.join(", ")}.`);
  return text;
}

function optionalInt(value, name, { min, max } = {}) {
  if (value === undefined || value === null || value === "") return undefined;
  const number = typeof value === "number" ? value : Number.parseInt(value, 10);
  if (!Number.isFinite(number) || !Number.isInteger(number)) throw new ToolInputError(`${name} must be an integer.`);
  if (min !== undefined && number < min) throw new ToolInputError(`${name} must be >= ${min}.`);
  if (max !== undefined && number > max) throw new ToolInputError(`${name} must be <= ${max}.`);
  return number;
}

function optionalBool(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const text = String(value).toLowerCase();
  if (["true", "1", "yes", "on"].includes(text)) return true;
  if (["false", "0", "no", "off"].includes(text)) return false;
  return fallback;
}

function imagePaths(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  if (list.length === 0) throw new ToolInputError("image is required (one path or an array of paths).");
  if (list.length > 16) throw new ToolInputError("At most 16 input images are supported.");
  return list.map((item) => {
    if (typeof item !== "string" || !item.trim()) throw new ToolInputError("Every image entry must be a non-empty path string.");
    return item.trim();
  });
}

function truncate(text, max) {
  const value = String(text ?? "");
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function truncateBytes(text, maxBytes) {
  const value = String(text ?? "");
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let output = "";
  for (const char of value) {
    if (Buffer.byteLength(output + char) > Math.max(0, maxBytes - 3)) break;
    output += char;
  }
  return `${output}…`;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "(invalid base_url)";
  }
}

/* -------------------------------------------------------------------------- */
/* Tool result shaping                                                        */
/* -------------------------------------------------------------------------- */

function fits(value, budget) {
  return Buffer.byteLength(JSON.stringify(value)) <= budget;
}

/**
 * Keep model-facing tool results under 2 KB. Assets keep their exact absolute
 * path (never truncate a path); optional metadata is dropped first.
 */
function toolResult(payload, { budget = MAX_TOOL_TEXT_BYTES } = {}) {
  let value = payload;
  if (!fits(value, budget)) {
    value = { ...payload };
    for (const key of ["notes", "warnings", "catalog", "errors", "refresh_error"]) delete value[key];
    if (value.fallback_note) value.fallback_note = truncate(value.fallback_note, 240);
    if (value.error_preview) value.error_preview = truncate(value.error_preview, 160);
    if (Array.isArray(value.assets)) {
      value.assets = value.assets.map((asset) => ({
        id: asset.id,
        path: asset.path,
        uri: asset.uri,
        format: asset.format,
        width: asset.width,
        height: asset.height,
        bytes: asset.bytes,
        model: asset.model,
        elapsedS: asset.elapsedS,
        ...(asset.chunkCount ? { chunkCount: asset.chunkCount } : {}),
        ...(asset.frame_count ? { frame_count: asset.frame_count, frame_count_actual: asset.frame_count } : {}),
      }));
    }
  }
  if (!fits(value, budget) && Array.isArray(value.models)) {
    const base = { ...value };
    delete base.models;
    const kept = [];
    const total = value.models.length;
    for (const modelId of value.models) {
      const remaining = total - (kept.length + 1);
      const candidate = {
        ...base,
        models: [...kept, modelId],
        ...(remaining > 0 ? { truncated_models: remaining } : {}),
      };
      if (fits(candidate, budget)) kept.push(modelId);
      else break;
    }
    const omitted = total - kept.length;
    value = {
      ...base,
      models: kept,
      ...(omitted > 0 ? { truncated_models: omitted } : {}),
    };
  }
  if (!fits(value, budget) && Array.isArray(value.assets)) {
    const base = { ...value };
    delete base.assets;
    const kept = [];
    let omitted = 0;
    for (const asset of value.assets) {
      const candidate = { ...base, assets: [...kept, asset] };
      if (fits(candidate, budget)) kept.push(asset);
      else omitted += 1;
    }
    value = { ...value, assets: kept };
    if (omitted > 0) value.omitted_assets = omitted;
  }
  if (!fits(value, budget)) {
    value = {
      ok: payload.ok !== false,
      count: payload.count,
      model: payload.model,
      summary: "Result metadata exceeded the 2 KB model budget; read ui://imagegen-studio/state.json for full details.",
    };
  }
  const text = JSON.stringify(value);
  return { content: [{ type: "text", text }], structuredContent: value };
}

function errorResult(error) {
  const message = truncateBytes(redactSecrets(error && error.message ? error.message : String(error)), 1400);
  const structured = { ok: false, error: {
    code: error?.code || "ERROR",
    message: truncateBytes(message, 500),
    ...(Number.isInteger(error?.status) ? { http_status: error.status } : {}),
  } };
  if (error && Array.isArray(error.variantErrors) && error.variantErrors.length > 0) {
    structured.failed_variants = error.variantErrors.length;
  }
  return { isError: true, content: [{ type: "text", text: message }], structuredContent: structured,
    ...(error?.timings ? { _meta: { "imagegen-studio": { timings: error.timings } } } : {}) };
}

function formatImagePayload(result, assets, mode) {
  const payload = {
    ok: true,
    mode,
    model: result.model,
    count: assets.length,
    assets: assets.map((asset) => ({
      id: asset.id,
      path: asset.path,
      uri: asset.uri,
      mimeType: asset.mimeType,
      format: asset.format,
      width: asset.width,
      height: asset.height,
      bytes: asset.bytes,
      model: asset.model || result.model,
      elapsedS: asset.elapsedS ?? result.elapsedS,
      ...(asset.fallbackNote ? { fallbackNote: asset.fallbackNote } : {}),
      ...(asset.chunked ? { chunked: true, chunkCount: asset.chunkCount } : {}),
      ...(mode === "gif" ? { frame_count: asset.frameCount ?? null, frame_count_actual: asset.frameCount ?? null } : {}),
    })),
    elapsed_s: result.elapsedS,
  };
  if (result.requestedModel && result.requestedModel !== result.model) payload.requested_model = result.requestedModel;
  if (Array.isArray(result.modelsUsed) && result.modelsUsed.length > 1) payload.models_used = result.modelsUsed;
  if (result.fallbackNote) payload.fallback_note = result.fallbackNote;
  if (result.partial) {
    payload.partial = true;
    payload.failed_variants = result.errors.length;
    if (result.errors[0]) payload.error_preview = truncate(result.errors[0].message, 180);
  }
  return payload;
}

/* -------------------------------------------------------------------------- */
/* Tool implementations                                                       */
/* -------------------------------------------------------------------------- */

// The host forwards _meta separately to the widget (16 KiB), not to the
// model's 2 KiB result. Prefer compact IDs over dropping assets on overflow.
function imageToolResult(result, assets, mode, persistenceMs) {
  const payload = formatImagePayload(result, assets, mode);
  const widget = { assets: payload.assets, count: payload.count, partial: !!payload.partial,
    failed_variants: payload.failed_variants || 0, error_preview: payload.error_preview,
    timings: { ...result.timings, persistence_ms: Math.round(persistenceMs) } };
  const metadata = () => ({ "imagegen-studio": widget });
  if (!fits(metadata(), 15 * 1024)) {
    widget.assets = payload.assets.map(({ path, fallbackNote, ...asset }) => asset);
    widget.assets_need_paths = true;
    if (!fits(metadata(), 15 * 1024)) widget.assets = payload.assets.map(({ id, uri, format, width, height, chunkCount }) => ({ id, uri, format, width, height, chunkCount }));
  }
  return { ...toolResult(payload), _meta: metadata() };
}

function jobAcceptedResult(job, size) {
  const payload = {
    ok: true,
    job_id: job.id,
    status: "running",
    kind: job.kind,
    count: job.n,
    next: "Call wait_images with this job_id to get the saved paths.",
  };
  return {
    ...toolResult(payload),
    _meta: jobWidgetMeta(job, size),
  };
}

function jobWidgetMeta(job, size) {
  return {
    "imagegen-studio": {
      job_id: job.id,
      kind: job.kind,
      count: job.n,
      prompt: job.prompt,
      ...(Array.isArray(job.params.clientOptions?.prompts) ? { use_prompt_title: true } : {}),
      size: size || null,
    },
  };
}

function failedJobError(job) {
  const error = new Error(job.error || job.slots.find((slot) => slot.error)?.error || "All image variants failed.");
  error.code = job.errorCode || "JOB_FAILED";
  const firstFailure = job.slots.find((slot) => slot.status === "failed");
  if (firstFailure?.code === error.code) error.status = firstFailure.http_status;
  error.variantErrors = job.slots.flatMap((slot, index) => slot.status === "failed" || slot.status === "interrupted"
    ? [{ variant: index + 1, code: slot.code, message: slot.error || "Generation failed." }] : []);
  return error;
}

/** Final result of an already settled job, still carrying the card's job metadata. */
function jobSettledResult(job, size) {
  const widgetMeta = jobWidgetMeta(job, size);
  if (job.status === "failed") {
    const result = errorResult(failedJobError(job));
    return {
      ...result,
      structuredContent: { ...result.structuredContent, job_id: job.id, status: "failed", awaited: true },
      _meta: widgetMeta,
    };
  }
  const payload = { ...formatImagePayload(jobResult(job), jobAssets(job), job.kind), job_id: job.id, awaited: true };
  return { ...toolResult(payload), _meta: widgetMeta };
}

function jobAssets(job) {
  return job.slots.map((slot) => slot.asset).filter(Boolean);
}

function jobResult(job) {
  if (job.result && !Array.isArray(job.result)) return job.result;
  const assets = jobAssets(job);
  const failed = job.slots.filter((slot) => slot.status === "failed");
  return {
    model: assets[0]?.model || "",
    elapsedS: assets[0]?.elapsedS ?? null,
    partial: failed.length > 0,
    errors: failed.map((slot, index) => ({ variant: index + 1, message: slot.error || "Generation failed." })),
    fallbackNote: assets.find((asset) => asset.fallbackNote)?.fallbackNote || null,
  };
}

async function submitJob({ kind, prompt, prompts, count, size, clientOptions, execute, saveMode, outputPath, force, awaitS = 0 }, ctx) {
  const defaultStem = `${slugify(prompt)}-${timestamp()}`;
  const job = createJob({
    kind,
    prompt,
    n: count,
    params: { clientOptions, saveMode, outputPath, force, defaultStem },
    run: async (currentJob, report, { index }) => {
      const retryIndex = index;
      const options = retryIndex === null ? clientOptions : {
        ...clientOptions,
        retryPrompt: prompts?.[retryIndex],
        prompts: undefined,
        n: 1,
      };
      let result;
      try {
        result = await execute(options, async (variantIndex, outcome, signal) => {
          const slotIndex = retryIndex === null ? variantIndex : retryIndex;
          if (outcome.status === "rejected") {
            let error = outcome.reason;
            if (error?.generatedResultStage) {
              const stage = error.generatedResultStage === "save" ? "saving" : "downloading";
              error = Object.assign(new Error(`The provider returned a generated result, but ${stage} the image failed. Check the gallery before starting another generation. ${error.message}`, { cause: error }), {
                code: "GENERATED_NOT_SAVED", status: error.status,
              });
            }
            report(currentJob, slotIndex, { status: "failed", error });
            return;
          }
          const image = outcome.value?.images?.[0];
          if (!image) {
            report(currentJob, slotIndex, { status: "failed", error: new Error("Provider returned no image data.") });
            return;
          }
          let fallbackNote = outcome.value.fallbackNote || null;
          if (kind === "gif" && image.meta.format !== "gif") {
            fallbackNote = [fallbackNote, `Provider returned ${image.meta.format} instead of GIF; saved with the real extension.`]
              .filter(Boolean).join(" ");
          }
          const asset = await saveOneImage({
            image,
            prompt: prompts?.[slotIndex] ?? prompt,
            preservePrompt: Array.isArray(prompts),
            mode: saveMode,
            model: image.model || outcome.value.model,
            requestedModel: options.model,
            elapsedS: outcome.value.elapsedS,
            fallbackNote,
            outputPath,
            force,
            index: slotIndex,
            count: currentJob.n,
            defaultStem,
            signal,
          });
          if (signal?.aborted) {
            await removeAssetRecord(asset.id, { deleteFile: true });
            return;
          }
          report(currentJob, slotIndex, { status: "done", asset });
          ctx.notifyState();
        });
        if (retryIndex === null || !currentJob.result || Array.isArray(currentJob.result)) currentJob.result = result;
      } catch (error) {
        currentJob.error = error && error.message ? error.message : String(error);
        throw error;
      }
    },
  });
  if (awaitS > 0) {
    const settled = await waitForJob(job.id, awaitS * 1000);
    if (settled && settled.status !== "running") return jobSettledResult(job, size);
  }
  return jobAcceptedResult(job, size);
}

async function toolGenerateImage(args, ctx) {
  const prompt = requirePrompt(args.prompt);
  const prompts = optionalPrompts(args.prompts);
  const requestedCount = optionalInt(args.n, "n", { min: 1, max: 4 });
  const count = requestedCount ?? prompts?.length ?? 1;
  if (prompts && requestedCount !== undefined && requestedCount !== prompts.length) {
    throw new ToolInputError(`n 必须与 prompts 的长度一致（当前为 ${requestedCount} 和 ${prompts.length}）。`);
  }
  const size = optionalString(args.size, "size");
  const clientOptions = {
    prompt,
    prompts,
    n: count,
    mode: optionalEnum(args.mode, "mode", ["fast", "quality"]),
    resolution: optionalEnum(args.resolution, "resolution", ["1k", "2k", "4k"]),
    model: optionalString(args.model, "model"),
    size,
    quality: optionalEnum(args.quality, "quality", ["low", "medium", "high", "auto"]),
    outputFormat: optionalEnum(args.output_format ?? args.outputFormat, "output_format", ["png", "jpeg", "webp", "svg"]),
    background: optionalEnum(args.background, "background", ["transparent", "opaque", "auto"]),
    complexity: args.complexity,
  };
  const outputPath = optionalString(args.output_path ?? args.outputPath, "output_path");
  const force = optionalBool(args.force, false);
  const awaitS = optionalInt(args.await_s ?? args.awaitS, "await_s", { min: 0, max: 120 }) ?? 0;
  return submitJob({
    kind: "generate", prompt, prompts, count, size: size || "1536x1536", clientOptions,
    execute: (options, onVariantSettled) => generateStill({ ...options, onVariantSettled }),
    saveMode: "generate", outputPath, force, awaitS,
  }, ctx);
}

async function toolGenerateGif(args, ctx) {
  const prompt = requirePrompt(args.prompt);
  const size = optionalString(args.size, "size");
  const clientOptions = {
    prompt,
    frameCount: optionalInt(args.frame_count ?? args.frameCount, "frame_count", { min: 2, max: 64 }) ?? 8,
    frameDurationMs: optionalInt(args.frame_duration_ms ?? args.frameDurationMs, "frame_duration_ms", { min: 20, max: 2000 }) ?? 200,
    mode: optionalEnum(args.mode, "mode", ["fast", "quality"]),
    resolution: optionalEnum(args.resolution, "resolution", ["1k", "2k", "4k"]),
    model: optionalString(args.model, "model"),
    size,
    quality: optionalEnum(args.quality, "quality", ["low", "medium", "high", "auto"]),
    background: optionalEnum(args.background, "background", ["transparent", "opaque", "auto"]),
  };
  const outputPath = optionalString(args.output_path ?? args.outputPath, "output_path");
  const force = optionalBool(args.force, false);
  const awaitS = optionalInt(args.await_s ?? args.awaitS, "await_s", { min: 0, max: 120 }) ?? 0;
  return submitJob({
    kind: "gif", prompt, count: 1, size: size || "512x768", clientOptions,
    execute: (options, onVariantSettled) => generateGif({ ...options, onVariantSettled }),
    saveMode: "gif", outputPath, force, awaitS,
  }, ctx);
}

async function toolEditImage(args, ctx) {
  const prompt = requirePrompt(args.prompt);
  const paths = imagePaths(args.image);
  if (args.mask !== undefined && args.mask !== null && typeof args.mask !== "string") {
    throw new ToolInputError("mask must be a file path string.");
  }
  const hasMask = typeof args.mask === "string" && args.mask.trim() !== "";
  const hasMarkup = args.markup !== undefined && args.markup !== null
    && !(typeof args.markup === "string" && args.markup.trim() === "");
  if (hasMask && hasMarkup) {
    throw new ToolInputError("mask and markup are mutually exclusive; provide only one of them.");
  }
  const count = optionalInt(args.n, "n", { min: 1, max: 4 }) ?? 1;
  const size = optionalString(args.size, "size");
  const clientOptions = {
    prompt,
    image: paths,
    mask: hasMask ? args.mask : undefined,
    markup: hasMarkup ? args.markup : undefined,
    n: count,
    mode: optionalEnum(args.mode, "mode", ["fast", "quality"]),
    resolution: optionalEnum(args.resolution, "resolution", ["1k", "2k", "4k"]),
    model: optionalString(args.model, "model"),
    size,
    quality: optionalEnum(args.quality, "quality", ["low", "medium", "high", "auto"]),
    outputFormat: optionalEnum(args.output_format ?? args.outputFormat, "output_format", ["png", "jpeg", "webp", "svg"]),
    background: optionalEnum(args.background, "background", ["transparent", "opaque", "auto"]),
  };
  const outputPath = optionalString(args.output_path ?? args.outputPath, "output_path");
  const force = optionalBool(args.force, false);
  const awaitS = optionalInt(args.await_s ?? args.awaitS, "await_s", { min: 0, max: 120 }) ?? 0;
  return submitJob({
    kind: "edit", prompt, count, size: size || "1536x1536", clientOptions,
    execute: (options, onVariantSettled) => editImages({ ...options, onVariantSettled }),
    saveMode: "edit", outputPath, force, awaitS,
  }, ctx);
}

function jobNotFoundError() {
  const error = new Error("Job not found. It may have expired or the plugin may have restarted; its outcome is unknown. Check the gallery and do not resubmit automatically.");
  error.code = "JOB_NOT_FOUND";
  return error;
}

async function toolWaitImages(args) {
  const jobId = optionalString(args.job_id, "job_id");
  if (!jobId) throw new ToolInputError("job_id is required.");
  const timeoutS = optionalInt(args.timeout_s, "timeout_s", { min: 0, max: 570 }) ?? 570;
  const job = (await waitForJob(jobId, timeoutS * 1000)) || (await loadPersistedJob(jobId));
  if (!job) throw jobNotFoundError();
  const failedSlots = job.slots.filter((slot) => slot.status === "failed" || slot.status === "interrupted");
  if (job.status === "running") {
    const done = job.slots.filter((slot) => slot.status === "done").length;
    const failed = failedSlots.length;
    return toolResult({
      status: "running",
      job_id: job.id,
      done,
      failed,
      pending: job.slots.length - done - failed,
      message: "The job is still running; call wait_images again with the same job_id.",
    });
  }
  if (job.status === "failed") throw failedJobError(job);
  return toolResult(formatImagePayload(jobResult(job), jobAssets(job), job.kind));
}

async function toolRetryJobSlot(args) {
  const jobId = optionalString(args.job_id, "job_id");
  if (!jobId) throw new ToolInputError("job_id is required.");
  const index = optionalInt(args.index, "index", { min: 0, max: 3 });
  if (index === undefined) throw new ToolInputError("index is required.");
  const job = getJob(jobId) || (await loadPersistedJob(jobId));
  if (!job) throw jobNotFoundError();
  const slot = job.slots[index];
  if (slot?.retryable === false) {
    const error = new Error("This slot cannot be retried. Check the job details and the gallery before starting another generation.");
    error.code = "SLOT_NOT_RETRYABLE";
    throw error;
  }
  if (!retrySlot(jobId, index)) throw new ToolInputError("Only an existing failed job slot can be retried.");
  return toolResult({ ok: true, job_id: jobId, index, status: "running" });
}

async function providerSettingsPayload() {
  const config = await getProviderConfig();
  const catalog = await getCatalog({ autoRefresh: false });
  const status = describeProviderConfig(config);
  return {
    ok: true,
    base_url: status.base_url,
    api_key_status: status.api_key_status,
    api_key_source: status.api_key_source,
    default_model_quality: status.default_model_quality,
    default_model_fast: status.default_model_fast,
    default_mode: status.default_mode,
    models: catalog.models.map((entry) => entry.id),
    model_count: catalog.models.length,
    catalog_source: catalog.source,
    catalog_fetched_at: catalog.fetchedAt ? new Date(catalog.fetchedAt).toISOString() : null,
    catalog_stale: catalog.stale,
    overridden: status.overridden,
    override_sources: status.override_sources,
    warnings: status.warnings.slice(0, 6),
  };
}

async function toolGetProviderSettings() {
  return toolResult(await providerSettingsPayload(), { budget: 256 * 1024 });
}

async function toolSaveProviderSettings(args, ctx) {
  const patch = {};
  for (const key of ["base_url", "api_key", "clear_api_key", "default_model_quality", "default_model_fast", "default_mode"]) {
    if (Object.prototype.hasOwnProperty.call(args, key)) patch[key] = args[key];
  }
  if (patch.clear_api_key !== undefined && typeof patch.clear_api_key !== "boolean") {
    throw new ToolInputError("clear_api_key must be a boolean.");
  }
  const saved = await saveProviderSettings(patch);
  if (saved.baseUrlChanged) clearCatalogCache();
  ctx.notifyState();
  return toolResult({
    ok: true,
    baseUrlChanged: saved.baseUrlChanged,
    ...(saved.baseUrlChanged ? { message: "Provider URL changed; click Test connection to refresh the model list." } : {}),
  });
}

async function toolTestProvider(args, ctx) {
  const started = Date.now();
  const refreshed = await refreshCatalog({ force: true, reason: "gallery-test" });
  ctx.notifyState();
  return toolResult({
    ok: Boolean(refreshed.ok),
    status: refreshed.status ?? null,
    model_count: refreshed.count ?? (refreshed.catalog ? refreshed.catalog.models.length : 0),
    elapsed_ms: Date.now() - started,
    ...(refreshed.error ? { error: truncate(redactSecrets(refreshed.error), 300) } : {}),
  });
}

async function toolOpenGallery(args, ctx) {
  const state = await snapshotState();
  return toolResult({
    ok: true,
    opened: true,
    surface: SERVER_NAME,
    resource_uri: GALLERY_URI,
    asset_count: state.count,
    message: "Gallery surface requested; the host opens it in the right sidebar.",
  });
}

async function toolListModels(args) {
  const config = await getProviderConfig();
  let catalog;
  let refreshInfo = null;
  if (optionalBool(args.refresh, false)) {
    const refreshed = await refreshCatalog({ force: true, reason: "list_models" });
    catalog = refreshed.catalog || await getCatalog({ autoRefresh: false });
    refreshInfo = {
      ok: Boolean(refreshed.ok),
      ...(refreshed.count !== undefined ? { count: refreshed.count } : {}),
      ...(refreshed.elapsed_ms !== undefined ? { elapsed_ms: refreshed.elapsed_ms } : {}),
      ...(refreshed.error ? { error: truncate(redactSecrets(refreshed.error), 200) } : {}),
    };
  } else {
    catalog = await getCatalog();
  }
  const models = catalog.models.map((entry) => entry.id);
  return toolResult({
    ok: true,
    base_url: config.baseUrl,
    default_model: config.defaultModel || null,
    count: models.length,
    models: models.slice(0, 100),
    source: catalog.source,
    fetched_at: catalog.fetchedAt ? new Date(catalog.fetchedAt).toISOString() : null,
    stale: catalog.stale,
    ...(refreshInfo ? { refresh: refreshInfo } : {}),
  });
}

async function toolProviderStatus(args) {
  const config = await getProviderConfig();
  const status = describeProviderConfig(config);
  let catalog = await getCatalog({ autoRefresh: false });
  const payload = {
    ok: true,
    server: SERVER_NAME,
    version: SERVER_VERSION,
    base_url: status.base_url,
    default_model: status.default_model,
    key_source: maskKeySource(config),
    api_key_source: status.api_key_source,
    api_key: status.api_key,
    config_loaded: Boolean(status.exists),
    defaults: status.defaults,
    max_concurrency: status.max_concurrency,
    catalog: {
      count: catalog.models.length,
      source: catalog.source,
      fetched_at: catalog.fetchedAt ? new Date(catalog.fetchedAt).toISOString() : null,
      stale: catalog.stale,
    },
    warnings: status.warnings.slice(0, 4),
  };
  if (optionalBool(args.test, false)) {
    const started = Date.now();
    const refreshed = await refreshCatalog({ force: true, reason: "provider_status" });
    if (refreshed.catalog) {
      catalog = refreshed.catalog;
      payload.catalog = {
        count: catalog.models.length,
        source: catalog.source,
        fetched_at: catalog.fetchedAt ? new Date(catalog.fetchedAt).toISOString() : null,
        stale: catalog.stale,
      };
    }
    payload.test = {
      ok: Boolean(refreshed.ok),
      status: refreshed.status ?? null,
      code: refreshed.code || null,
      model_count: refreshed.count ?? (refreshed.catalog ? refreshed.catalog.models.length : catalog.models.length),
      elapsed_ms: Date.now() - started,
      ...(refreshed.error ? { error: truncate(redactSecrets(refreshed.error), 300) } : {}),
    };
  }
  return toolResult(payload);
}

async function toolListAssets(args) {
  const result = await listAssets({
    kind: optionalString(args.kind, "kind") || "all",
    query: optionalString(args.query, "query") || "",
    limit: optionalInt(args.limit, "limit", { min: 1, max: 200 }) ?? 200,
    offset: optionalInt(args.offset, "offset", { min: 0 }) ?? 0,
  });
  return toolResult({ ok: true, state_uri: STATE_URI, ...result }, { budget: 256 * 1024 });
}

async function toolRemoveAssetRecord(args, ctx) {
  const rawIds = args.ids ?? (args.id !== undefined ? [args.id] : null);
  if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 200) {
    throw new ToolInputError("ids must contain between 1 and 200 asset ids.");
  }
  const ids = rawIds.map((id) => optionalString(id, "id"));
  if (ids.some((id) => !id)) throw new ToolInputError("Every asset id must be a non-empty string.");
  const results = await removeAssetRecords(ids, {
    deleteFile: optionalBool(args.delete_file ?? args.deleteFile, true),
  });
  if (results.some((result) => result.removed)) ctx.notifyState();
  return toolResult({
    ok: true,
    removed: results.filter((result) => result.removed).length,
    deleted_files: results.filter((result) => result.deleted_file).length,
    results,
  }, { budget: 256 * 1024 });
}

async function callTool(name, args, ctx) {
  switch (name) {
    case "generate_image": return toolGenerateImage(args, ctx);
    case "generate_gif": return toolGenerateGif(args, ctx);
    case "edit_image": return toolEditImage(args, ctx);
    case "wait_images": return toolWaitImages(args);
    case "open_gallery": return toolOpenGallery(args, ctx);
    case "list_models": return toolListModels(args);
    case "provider_status": return toolProviderStatus(args);
    case "list_assets": return toolListAssets(args);
    case "remove_asset_record": return toolRemoveAssetRecord(args, ctx);
    case "retry_job_slot": return toolRetryJobSlot(args);
    case "get_provider_settings": return toolGetProviderSettings(args);
    case "save_provider_settings": return toolSaveProviderSettings(args, ctx);
    case "test_provider": return toolTestProvider(args, ctx);
    default: throw new ToolInputError(`Unknown tool: ${name}`);
  }
}

/* -------------------------------------------------------------------------- */
/* UI resources                                                               */
/* -------------------------------------------------------------------------- */

function uiCandidates(name) {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    join(here, "ui", name),
    join(here, "..", "src", "ui", name),
    join(here, "..", "ui", name),
  ];
}

function fallbackUiHtml(name) {
  const safeName = String(name).replace(/[^a-z0-9.-]/gi, "");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ImageGen Studio</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:24px;color:#333;background:#fff}code{background:#f2f2f2;padding:2px 4px;border-radius:4px}</style>
</head><body>
<h2>ImageGen Studio</h2>
<p>The UI bundle <code>${safeName}</code> is not built yet.</p>
<p>Run <code>node scripts/build.mjs</code> in the plugin directory, then reopen this view.</p>
</body></html>`;
}

async function loadUiHtml(name) {
  for (const candidate of uiCandidates(name)) {
    if (!existsSync(candidate)) continue;
    try {
      return await readFile(candidate, "utf8");
    } catch {
      /* try the next location */
    }
  }
  return fallbackUiHtml(name);
}

async function readUiResource(uri, name) {
  return {
    contents: [{
      uri,
      mimeType: HTML_MIME,
      text: await loadUiHtml(name),
    }],
  };
}

const RESOURCE_LIST = Object.freeze([
  {
    uri: CARD_URI,
    name: "imagegen-result-card",
    title: "ImageGen result card",
    description: "Inline card for generated images, GIFs and SVG assets.",
    mimeType: HTML_MIME,
  },
  {
    uri: GALLERY_URI,
    name: "imagegen-gallery",
    title: "ImageGen gallery",
    description: "Persistent sidebar gallery for assets from all sessions.",
    mimeType: HTML_MIME,
  },
  {
    uri: STATE_URI,
    name: "imagegen-state",
    title: "ImageGen session state",
    description: "JSON snapshot of the latest globally registered assets.",
    mimeType: "application/json",
  },
]);

const ASSET_METADATA_URI = new RegExp("^ui://imagegen-studio/asset/[A-Za-z0-9_-]{4,64}/metadata$");
const JOB_URI_PREFIX = "ui://imagegen-studio/job/";
const JOB_URI_RE = /^ui:\/\/imagegen-studio\/job\/([A-Za-z0-9_-]{4,64})$/;

const RESOURCE_TEMPLATES = Object.freeze([
  {
    uriTemplate: "ui://imagegen-studio/job/{id}",
    name: "imagegen-job",
    title: "Image generation job",
    description: "In-memory job progress with per-slot status and compact asset metadata.",
    mimeType: "application/json",
  },
  {
    uriTemplate: "ui://imagegen-studio/asset/{id}",
    name: "imagegen-asset",
    title: "Generated image asset",
    description: "Single base64 blob when <= 5.5 MiB, otherwise a JSON chunk manifest.",
    mimeType: "image/*",
  },
  {
    uriTemplate: "ui://imagegen-studio/asset/{id}/metadata",
    name: "imagegen-asset-metadata",
    title: "Generated image metadata",
    mimeType: "application/json",
  },
  {
    uriTemplate: "ui://imagegen-studio/asset/{id}/chunk/{index}",
    name: "imagegen-asset-chunk",
    title: "Generated image chunk",
    description: "2 MiB base64 chunk of a large asset.",
    mimeType: "application/octet-stream",
  },
]);

/* -------------------------------------------------------------------------- */
/* JSON-RPC server                                                            */
/* -------------------------------------------------------------------------- */

function protocolVersionFor(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
}

function isKnownResourceUri(uri) {
  return uri === CARD_URI || uri === GALLERY_URI || uri === STATE_URI
    || (typeof uri === "string" && (uri.startsWith("ui://imagegen-studio/asset/") || uri.startsWith(JOB_URI_PREFIX)));
}

/**
 * Create a stdio MCP server. The returned object can be embedded in tests via
 * createServer({ input, output, error }); main() starts the real process.
 */
export function createServer({
  input = process.stdin,
  output = process.stdout,
  error = process.stderr,
  exitOnEnd = false,
} = {}) {
  const subscriptions = new Set();
  let buffer = "";

  function writeLine(line) {
    try {
      output.write(line);
      return true;
    } catch {
      return false;
    }
  }

  function send(message) {
    writeLine(`${JSON.stringify(message)}\n`);
  }

  function reply(id, result) {
    send({ jsonrpc: "2.0", id, result });
  }

  function replyError(id, code, message, data) {
    const error = { code, message: truncate(redactSecrets(message), 1000) };
    if (data !== undefined) error.data = data;
    send({ jsonrpc: "2.0", id, error });
  }

  function notify(method, params) {
    send({ jsonrpc: "2.0", method, params });
  }

  function notifyState() {
    if (subscriptions.has(STATE_URI)) {
      notify("notifications/resources/updated", { uri: STATE_URI });
    }
  }

  function log(message) {
    try {
      error.write(`[${SERVER_NAME}] ${redactSecrets(message)}\n`);
    } catch {
      /* stderr is best effort */
    }
  }

  const ctx = { subscriptions, notify, notifyState, log, writeLine };

  async function handleRequest(message, hasId) {
    const { method } = message;
    const params = message.params && typeof message.params === "object" ? message.params : {};
    const id = message.id;

    if (method === "initialize") {
      const protocolVersion = protocolVersionFor(params.protocolVersion);
      reply(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: true, listChanged: false },
        },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
          title: "ImageGen Studio",
        },
        instructions: INSTRUCTIONS,
      });
      return;
    }

    if (method === "ping" || method === "shutdown") {
      reply(id, {});
      return;
    }

    if (method === "logging/setLevel") {
      reply(id, {});
      return;
    }

    if (method === "tools/list") {
      reply(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const name = params.name;
      const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
      if (typeof name !== "string" || !name) {
        replyError(id, -32602, "tools/call requires params.name.");
        return;
      }
      try {
        reply(id, await callTool(name, args, ctx));
      } catch (toolError) {
        if (!(toolError instanceof ToolInputError)) {
          if (name === "save_provider_settings") log(`save_provider_settings failed: ${(toolError && toolError.code) || "ERROR"}`);
          else log(`${name} failed: ${toolError && toolError.message}`);
        }
        reply(id, errorResult(toolError));
      }
      return;
    }

    if (method === "resources/list") {
      reply(id, { resources: RESOURCE_LIST });
      return;
    }

    if (method === "resources/templates/list") {
      reply(id, { resourceTemplates: RESOURCE_TEMPLATES });
      return;
    }

    if (method === "resources/read") {
      const uri = params.uri;
      if (typeof uri !== "string" || !uri) {
        replyError(id, -32602, "resources/read requires params.uri.");
        return;
      }
      try {
        if (uri === CARD_URI) {
          reply(id, await readUiResource(CARD_URI, "card.html"));
        } else if (uri === GALLERY_URI) {
          reply(id, await readUiResource(GALLERY_URI, "gallery.html"));
        } else if (uri.startsWith(JOB_URI_PREFIX)) {
          const match = JOB_URI_RE.exec(uri);
          if (!match) throw new AssetError(`Unsupported resource URI: ${uri}`, { code: "UNKNOWN_RESOURCE" });
          const job = getJob(match[1]) || (await loadPersistedJob(match[1]));
          if (!job) throw jobNotFoundError();
          reply(id, {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(jobSnapshot(job)) }],
          });
        } else if (ASSET_METADATA_URI.test(uri)) {
          const asset = await getAssetById(uri.split("/").at(-2));
          if (!asset) throw new AssetError("Asset metadata not found.", { code: "ASSET_NOT_FOUND" });
          const { prompt, ...metadata } = asset;
          reply(id, { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(metadata) }] });
        } else {
          reply(id, await readAssetResource(uri));
        }
      } catch (resourceError) {
        const code = resourceError?.code === "JOB_NOT_FOUND"
          || (resourceError instanceof AssetError && ["ASSET_NOT_FOUND", "ASSET_MISSING"].includes(resourceError.code))
          ? -32002
          : -32602;
        replyError(id, code, resourceError && resourceError.message ? resourceError.message : "Resource read failed.");
      }
      return;
    }

    if (method === "resources/subscribe" || method === "resources/unsubscribe") {
      const uri = params.uri;
      if (typeof uri !== "string" || !isKnownResourceUri(uri)) {
        replyError(id, -32602, `${method} received an unknown resource URI.`);
        return;
      }
      if (method === "resources/subscribe") subscriptions.add(uri);
      else subscriptions.delete(uri);
      reply(id, {});
      return;
    }

    if (method === "prompts/list") {
      reply(id, { prompts: [] });
      return;
    }

    if (method === "notifications/initialized" || method === "initialized" || method === "notifications/cancelled") {
      if (hasId) reply(id, {});
      return;
    }

    if (!hasId) return;
    replyError(id, -32601, `Method not found: ${method}`);
  }

  function ingest(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (Array.isArray(message)) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch requests are not supported." } });
      return;
    }
    if (!message || typeof message !== "object" || typeof message.method !== "string") {
      if (message && typeof message === "object" && Object.prototype.hasOwnProperty.call(message, "id")) {
        replyError(message.id, -32600, "Invalid Request");
      } else {
        send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      }
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    Promise.resolve()
      .then(() => handleRequest(message, hasId))
      .catch((handlerError) => {
        log(`handler error: ${handlerError && handlerError.message}`);
        if (hasId) replyError(message.id, -32603, `Internal error: ${handlerError && handlerError.message}`);
      });
  }

  function start() {
    if (input && typeof input.setEncoding === "function") input.setEncoding("utf8");
    input.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        ingest(line);
      }
    });
    input.on("end", () => {
      if (buffer.trim()) {
        ingest(buffer);
        buffer = "";
      }
      if (exitOnEnd) process.exit(0);
    });
    input.on("error", () => {
      if (exitOnEnd) process.exit(0);
    });
    return ctx;
  }

  return { start, ctx, ingest, handleRequest };
}

/* -------------------------------------------------------------------------- */
/* Entry point                                                                */
/* -------------------------------------------------------------------------- */

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalize = (value) => (process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value));
  try {
    return normalize(entry) === normalize(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

export function main() {
  const server = createServer({
    input: process.stdin,
    output: process.stdout,
    error: process.stderr,
    exitOnEnd: true,
  });
  server.start();

  process.stdout.on("error", (streamError) => {
    if (streamError && (streamError.code === "EPIPE" || streamError.code === "ERR_STREAM_DESTROYED")) {
      process.exit(0);
    }
  });

  const log = server.ctx.log;
  log(`ready workspace=${workspaceRoot()}`);

  // Job snapshots make a restart diagnosable: wait_images and the card can still
  // answer for a job whose process died mid-flight, without ever replaying it.
  setJobPersistence({
    save: (snapshot) => saveJobSnapshot(snapshot),
    load: (id) => loadJobSnapshot(id),
    onError: (error) => log(`job snapshot failed: ${error && error.message}`),
  });

  // Warm the three slow paths in parallel so the first tool call does not pay
  // for the DPAPI key decryption, the catalog cache read and the registry
  // migration one after another.
  const warmupStarted = Date.now();
  Promise.allSettled([
    primeProviderConfig().then((config) => {
      if (!config) return;
      log(`provider host=${hostOf(config.baseUrl)} model=${config.defaultModel || "(none)"} key=${maskKeySource(config)}`);
    }),
    getCatalog({ autoRefresh: false }).then((catalog) => {
      log(`catalog models=${catalog.models.length} source=${catalog.source}`);
    }),
    primeRegistry().then(() => {
      log("asset registry ready");
    }),
  ]).then((results) => {
    for (const result of results) {
      if (result.status === "rejected") log(`warmup step failed: ${result.reason && result.reason.message}`);
    }
    log(`warmup finished in ${Date.now() - warmupStarted}ms`);
  });
}

if (isMainModule()) main();
