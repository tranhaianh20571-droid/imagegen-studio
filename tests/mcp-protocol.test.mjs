// End-to-end MCP protocol tests against the real src/server.mjs child process.
//
// A local HTTP server stands in for the provider (127.0.0.1, random port). The
// server child runs with ZCODE_WORKSPACE_ROOT / ZCODE_PLUGIN_DATA pointing at a
// throwaway temp directory, so no real user data or API key is touched.
//
// Covered:
//   * initialize / ping handshake and protocol-version negotiation
//   * tools/list: 7 model tools + 6 app-only tools and their _meta.ui metadata
//   * resources/read: MCP App HTML, job progress, single-block GIF, 2 MiB chunks
//   * generate_image, generate_gif, edit_image submit -> wait_images (mask XOR markup)
//   * 503 model_not_found -> one cached-catalog downgrade retry, no GET /models
//   * resources/read path traversal and unknown asset ids are rejected

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import readline from "node:readline";
import zlib from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { saveImages, saveJobSnapshot } from "../src/store.mjs";

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(TESTS_DIR, "..");
const SERVER_PATH = join(PLUGIN_ROOT, "src", "server.mjs");

const SERVER_NAME = "imagegen-studio";
const SERVER_VERSION = "0.2.8";
const CARD_URI = "ui://imagegen-studio/card.html";
const GALLERY_URI = "ui://imagegen-studio/gallery.html";
const STATE_URI = "ui://imagegen-studio/state.json";
const HTML_MIME = "text/html;profile=mcp-app";
const CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_INLINE_BYTES = Math.floor(5.5 * 1024 * 1024);
const TEST_KEY = "sk-test-e2e-0123456789";

const MODEL_FLARE = "gpt-image-2.6-flare";
const MODEL_SUNBURST = "gpt-image-2.6-sunburst";
const MODEL_GIF = "gpt-image-2.6-gif";

/* -------------------------------------------------------------------------- */
/* Fixture builders                                                           */
/* -------------------------------------------------------------------------- */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const typeAndData = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typeAndData) >>> 0, 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function makePng({ width = 24, height = 18, randomize = false } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowBytes = width * 4;
  const stride = rowBytes + 1;
  const raw = Buffer.alloc(stride * height);
  const noise = randomize ? randomBytes(rowBytes * height) : null;
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    if (noise) noise.copy(raw, y * stride + 1, y * rowBytes, (y + 1) * rowBytes);
    else for (let x = 0; x < rowBytes; x += 1) raw[y * stride + 1 + x] = (x * 11 + y * 37) & 0xff;
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** GIF89a with one Graphic Control Extension per frame (validator-countable). */
function makeGif({ width = 40, height = 30, frames = 5 } = {}) {
  const parts = [Buffer.from("GIF89a", "latin1")];
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = 0x80; // global color table, 2 entries
  parts.push(lsd, Buffer.from([0x00, 0x00, 0x00, 0xff, 0xff, 0xff]));
  for (let index = 0; index < frames; index += 1) {
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x08, 0x00, 0x00, 0x00]));
    const descriptor = Buffer.alloc(10);
    descriptor[0] = 0x2c;
    descriptor.writeUInt16LE(width, 5);
    descriptor.writeUInt16LE(height, 7);
    parts.push(descriptor, Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

const DEFAULT_PNG = makePng({ width: 24, height: 18 });
const DEFAULT_GIF = makeGif({ width: 40, height: 30, frames: 5 });
const DEFAULT_PNG_BASE64 = DEFAULT_PNG.toString("base64");

/** Incompressible RGBA PNG comfortably above the 5.5 MiB inline threshold. */
function makeLargePng() {
  const width = 1280;
  const height = 1280;
  const buffer = makePng({ width, height, randomize: true });
  assert.ok(buffer.length > MAX_INLINE_BYTES, `large fixture must exceed 5.5 MiB, got ${buffer.length}`);
  return { buffer, width, height };
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/* -------------------------------------------------------------------------- */
/* Mock provider                                                              */
/* -------------------------------------------------------------------------- */

function readRequestBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolvePromise(Buffer.concat(chunks)));
    req.on("error", rejectPromise);
  });
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, { "content-type": "application/json", "content-length": body.length });
  res.end(body);
}

async function startProvider({ models = [MODEL_FLARE, MODEL_SUNBURST, MODEL_GIF], onGeneration = null, onEdit = null } = {}) {
  const state = {
    models: models.slice(),
    modelsCalls: 0,
    generationBodies: [],
    edits: [],
    onGeneration,
    onEdit,
  };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname.endsWith("/models")) {
        state.modelsCalls += 1;
        sendJson(res, 200, { object: "list", data: state.models.map((id) => ({ id, object: "model" })) });
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/images/generations")) {
        const raw = await readRequestBody(req);
        const body = JSON.parse(raw.toString("utf8") || "{}");
        state.generationBodies.push(body);
        const response = state.onGeneration ? await state.onGeneration(body, state) : null;
        if (response?.stream) {
          response.stream(res);
          return;
        }
        if (response && response.raw) {
          res.writeHead(response.status || 200, { "content-type": response.contentType || "application/octet-stream" });
          res.end(response.raw);
          return;
        }
        sendJson(res, (response && response.status) || 200, (response && response.json) || {
          data: [{ b64_json: DEFAULT_PNG_BASE64 }],
        });
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/images/edits")) {
        const raw = await readRequestBody(req);
        const contentType = String(req.headers["content-type"] || "");
        state.edits.push({ raw, contentType });
        const response = state.onEdit ? await state.onEdit({ raw, contentType }, state) : null;
        sendJson(res, (response && response.status) || 200, (response && response.json) || {
          data: [{ b64_json: DEFAULT_PNG_BASE64 }],
        });
        return;
      }
      sendJson(res, 404, { error: { message: `no route for ${req.method} ${url.pathname}` } });
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: { message: error && error.message } });
      else res.end();
    }
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  return {
    server,
    state,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise((resolvePromise) => {
      server.close(() => resolvePromise());
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    }),
  };
}

/* -------------------------------------------------------------------------- */
/* stdio JSON-RPC client                                                      */
/* -------------------------------------------------------------------------- */

class McpClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.protocolErrors = [];
    this.stderr = "";
    this.spawnError = null;

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    child.on("error", (error) => {
      this.spawnError = error;
    });

    this.reader = readline.createInterface({ input: child.stdout });
    this.reader.on("line", (line) => this.onLine(line));
  }

  onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      this.protocolErrors.push(`non-JSON stdout line: ${trimmed.slice(0, 200)}`);
      return;
    }
    if (!message || typeof message !== "object") {
      this.protocolErrors.push(`non-object message: ${trimmed.slice(0, 200)}`);
      return;
    }
    if (Object.prototype.hasOwnProperty.call(message, "id")) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) {
        const error = new Error(message.error.message || `JSON-RPC error ${message.error.code}`);
        error.rpc = message.error;
        entry.reject(error);
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    this.notifications.push(message);
  }

  request(method, params = {}, { timeoutMs = 20_000 } = {}) {
    const id = this.nextId;
    this.nextId += 1;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const details = [
          `timed out waiting for ${method}`,
          this.spawnError ? `spawn error: ${this.spawnError.message}` : "",
          this.protocolErrors.length ? `protocol errors: ${this.protocolErrors.join(" | ")}` : "",
          this.stderr ? `stderr: ${this.stderr.slice(-3000)}` : "",
        ].filter(Boolean).join("; ");
        rejectPromise(new Error(details));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
      });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async close() {
    try {
      this.reader.close();
    } catch {
      /* best effort */
    }
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    try {
      this.child.stdin.end();
    } catch {
      /* best effort */
    }
    const exited = await Promise.race([
      once(this.child, "exit").then(() => true),
      sleep(2000).then(() => false),
    ]);
    if (!exited) {
      this.child.kill("SIGKILL");
      await Promise.race([once(this.child, "exit"), sleep(2000)]);
    }
  }
}

async function initialize(client, protocolVersion = "2025-11-25") {
  const result = await client.request("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "imagegen-studio-tests", version: "1.0.0" },
  });
  client.notify("notifications/initialized");
  return result;
}

async function submitAndWait(client, name, args, { timeoutMs = 30_000 } = {}) {
  const submission = await client.request("tools/call", { name, arguments: args }, { timeoutMs });
  const response = await client.request("tools/call", {
    name: "wait_images",
    arguments: { job_id: submission.structuredContent.job_id },
  }, { timeoutMs });
  return { submission, response };
}

/* -------------------------------------------------------------------------- */
/* Server fixture                                                             */
/* -------------------------------------------------------------------------- */

async function withServer(options, fn) {
  assert.ok(existsSync(SERVER_PATH), `MCP server source not found at ${SERVER_PATH}`);
  const root = await mkdtemp(join(tmpdir(), "imagegen-mcp-"));
  const workspace = join(root, "workspace");
  const pluginData = join(root, "plugin-data");
  const scanRoot = join(root, "scan");
  await mkdir(workspace, { recursive: true });
  await mkdir(pluginData, { recursive: true });
  await mkdir(scanRoot, { recursive: true });

  const provider = await startProvider(options);
  const providerConfigPath = join(root, "provider.json");
  await writeFile(
    providerConfigPath,
    `${JSON.stringify({ base_url: provider.baseUrl, api_key: TEST_KEY, models: provider.state.models, ...(options.providerConfig || {}) }, null, 2)}\n`,
    "utf8",
  );

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(key)) delete env[key];
  }
  for (const key of [
    "IMAGEGEN_DEFAULT_MODE",
    "IMAGEGEN_STUDIO_DEFAULT_MODE",
    "IMAGEGEN_MODE",
    "IMAGEGEN_MAX_CONCURRENCY",
    "IMAGEGEN_STUDIO_MAX_CONCURRENCY",
    "IMAGEGEN_OPERATION_TIMEOUT_MS",
    "IMAGEGEN_DEFAULT_SIZE",
    "IMAGEGEN_DEFAULT_GIF_SIZE",
  ]) {
    delete env[key];
  }
  Object.assign(env, {
    ZCODE_WORKSPACE_ROOT: workspace,
    ZCODE_PLUGIN_DATA: pluginData,
    IMAGEGEN_SCAN_ROOT: scanRoot,
    IMAGEGEN_PROVIDER_CONFIG: providerConfigPath,
    IMAGEGEN_STUDIO_BASE_URL: provider.baseUrl,
    IMAGEGEN_API_KEY: TEST_KEY,
    NODE_USE_ENV_PROXY: "0",
    IMAGEGEN_TIMEOUT_MS: "20000",
    IMAGEGEN_DOWNLOAD_TIMEOUT_MS: "20000",
    IMAGEGEN_CATALOG_TIMEOUT_MS: "10000",
    ...options.env,
  });

  const startClient = () => new McpClient(spawn(process.execPath, [SERVER_PATH], {
    cwd: workspace,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }));
  let client = startClient();
  const fixture = {
    root, workspace, pluginData, scanRoot, provider, client,
    async restart() {
      await client.close();
      client = startClient();
      await initialize(client);
      return client;
    },
  };
  try {
    return await fn(fixture);
  } finally {
    await client.close();
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/* 1. Handshake                                                               */
/* -------------------------------------------------------------------------- */

test("initialize negotiates supported protocol versions and advertises tools + resources", async () => {
  await withServer({}, async ({ client }) => {
    const handshake = await initialize(client, "2024-11-05");
    assert.equal(handshake.protocolVersion, "2024-11-05");
    assert.deepEqual(handshake.capabilities, {
      tools: { listChanged: false },
      resources: { subscribe: true, listChanged: false },
    });
    assert.equal(handshake.serverInfo.name, SERVER_NAME);
    assert.equal(handshake.serverInfo.version, SERVER_VERSION);
    assert.equal(handshake.serverInfo.title, "ImageGen Studio");
    assert.equal(typeof handshake.instructions, "string");
    assert.match(handshake.instructions, /generate_image/);
    assert.match(handshake.instructions, /generate_gif/);
    assert.match(handshake.instructions, /edit_image/);

    const fallback = await client.request("initialize", {
      protocolVersion: "1999-01-01",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
    assert.equal(fallback.protocolVersion, "2025-11-25");

    assert.deepEqual(await client.request("ping"), {});
    assert.deepEqual(await client.request("logging/setLevel", { level: "info" }), {});
    await assert.rejects(
      () => client.request("does/not/exist"),
      (error) => {
        assert.equal(error.rpc.code, -32601);
        assert.match(error.rpc.message, /Method not found/);
        return true;
      },
    );
    assert.deepEqual(client.protocolErrors, []);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Tools and UI metadata                                                   */
/* -------------------------------------------------------------------------- */

test("tools/list exposes 7 model tools + 6 app-only tools with the right _meta.ui", async () => {
  await withServer({}, async ({ client }) => {
    await initialize(client);
    const { tools } = await client.request("tools/list");
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

    assert.deepEqual(Object.keys(byName).sort(), [
      "edit_image", "generate_gif", "generate_image", "get_provider_settings", "list_assets",
      "list_models", "open_gallery", "provider_status", "remove_asset_record", "retry_job_slot",
      "save_provider_settings", "test_provider", "wait_images",
    ]);
    const modelTools = tools.filter((tool) => tool._meta.ui.visibility.includes("model"));
    const appTools = tools.filter((tool) => tool._meta.ui.visibility.length === 1 && tool._meta.ui.visibility[0] === "app");
    assert.equal(modelTools.length, 7);
    assert.equal(appTools.length, 6);

    for (const name of ["generate_image", "generate_gif", "edit_image"]) {
      assert.deepEqual(byName[name]._meta, {
        ui: { resourceUri: CARD_URI, visibility: ["model", "app"] },
      });
      assert.equal(byName[name].inputSchema.required[0], "prompt");
      assert.equal(byName[name].annotations.destructiveHint, false);
    }

    assert.deepEqual(byName.wait_images._meta, { ui: { visibility: ["model"] } });
    assert.equal(byName.wait_images._meta.ui.resourceUri, undefined);
    assert.equal(byName.wait_images.inputSchema.properties.timeout_s.maximum, 570);

    assert.deepEqual(byName.open_gallery._meta.ui, {
      resourceUri: GALLERY_URI,
      surface: SERVER_NAME,
      visibility: ["model", "app"],
    });
    assert.deepEqual(byName.open_gallery._meta["openai/ui"], { preferredModelDisplayMode: "fullscreen" });

    for (const name of ["list_models", "provider_status"]) {
      assert.deepEqual(byName[name]._meta.ui.visibility, ["model", "app"]);
    }
    for (const name of ["list_assets", "remove_asset_record", "retry_job_slot", "get_provider_settings", "save_provider_settings", "test_provider"]) {
      assert.deepEqual(byName[name]._meta, { ui: { visibility: ["app"] } });
      assert.equal(byName[name]._meta.ui.resourceUri, undefined);
    }
    assert.equal(byName.remove_asset_record.inputSchema.properties.delete_file.default, true);
    assert.equal(byName.list_assets.inputSchema.properties.offset.minimum, 0);

    assert.deepEqual(byName.edit_image.inputSchema.required, ["prompt", "image"]);
    assert.equal(byName.generate_gif.inputSchema.properties.frame_count.minimum, 2);
    assert.equal(byName.generate_gif.inputSchema.properties.frame_count.maximum, 64);
    assert.equal(byName.generate_gif.inputSchema.properties.frame_duration_ms.minimum, 20);
    assert.equal(byName.generate_gif.inputSchema.properties.frame_duration_ms.maximum, 2000);
    assert.deepEqual(byName.generate_image.inputSchema.required, ["prompt"]);
    assert.deepEqual(byName.generate_image.inputSchema.properties.prompts.minItems, 2);
    assert.deepEqual(byName.generate_image.inputSchema.properties.prompts.maxItems, 4);
    assert.equal(byName.generate_image.inputSchema.properties.prompts.items.type, "string");
    assert.equal(byName.generate_image.inputSchema.properties.n.default, undefined, "generate_image must not inject n=1 when prompts is supplied");
    assert.equal(byName.edit_image.inputSchema.properties.n.default, 1);

    const galleryCall = await client.request("tools/call", { name: "open_gallery", arguments: {} });
    assert.equal(galleryCall.structuredContent.ok, true);
    assert.equal(galleryCall.structuredContent.opened, true);
    assert.equal(galleryCall.structuredContent.resource_uri, GALLERY_URI);

    const status = await client.request("tools/call", { name: "provider_status", arguments: {} });
    assert.equal(status.structuredContent.ok, true);
    assert.equal(status.structuredContent.server, SERVER_NAME);
    assert.equal(status.structuredContent.api_key, "***");
    assert.equal(status.structuredContent.config_loaded, true);
    assert.equal(status.structuredContent.config_path, undefined, "local profile paths must not leak to the model");
    assert.ok(!status.content[0].text.includes(TEST_KEY), "the API key must never appear in tool output");
    assert.ok(!JSON.stringify(status).includes(TEST_KEY));

    const models = await client.request("tools/call", { name: "list_models", arguments: {} });
    assert.equal(models.structuredContent.ok, true);
    assert.equal(models.structuredContent.count, 3);
    assert.deepEqual(models.structuredContent.models.sort(), [MODEL_FLARE, MODEL_GIF, MODEL_SUNBURST].sort());
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Static UI resources                                                     */
/* -------------------------------------------------------------------------- */

test("resources/read serves the MCP App HTML views with text/html;profile=mcp-app", async () => {
  await withServer({}, async ({ client, workspace }) => {
    await initialize(client);

    const card = await client.request("resources/read", { uri: CARD_URI });
    assert.equal(card.contents.length, 1);
    assert.equal(card.contents[0].uri, CARD_URI);
    assert.equal(card.contents[0].mimeType, HTML_MIME);
    assert.match(card.contents[0].text, /<!doctype html>/i);
    assert.ok(card.contents[0].text.length > 1000, "the real card.html bundle must be served");

    const gallery = await client.request("resources/read", { uri: GALLERY_URI });
    assert.equal(gallery.contents[0].mimeType, HTML_MIME);
    assert.match(gallery.contents[0].text, /<!doctype html>/i);
    assert.ok(gallery.contents[0].text.length > 1000, "the real gallery.html bundle must be served");

    const list = await client.request("resources/list");
    assert.deepEqual(
      list.resources.map((resource) => resource.uri).sort(),
      [CARD_URI, GALLERY_URI, STATE_URI].sort(),
    );
    assert.equal(list.resources.find((resource) => resource.uri === STATE_URI).mimeType, "application/json");

    const templates = await client.request("resources/templates/list");
    assert.deepEqual(templates.resourceTemplates.map((template) => template.uriTemplate), [
      "ui://imagegen-studio/job/{id}",
      "ui://imagegen-studio/asset/{id}",
      "ui://imagegen-studio/asset/{id}/metadata",
      "ui://imagegen-studio/asset/{id}/chunk/{index}",
    ]);

    const state = await client.request("resources/read", { uri: STATE_URI });
    assert.equal(state.contents[0].mimeType, "application/json");
    const snapshot = JSON.parse(state.contents[0].text);
    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.workspace, workspace);
    assert.equal(snapshot.count, 0);
    assert.deepEqual(snapshot.assets, []);

    await assert.rejects(
      () => client.request("resources/read", { uri: "ui://imagegen-studio/unknown.json" }),
      (error) => {
        assert.equal(error.rpc.code, -32602);
        return true;
      },
    );
  });
});

/* -------------------------------------------------------------------------- */
/* 4. generate_image                                                          */
/* -------------------------------------------------------------------------- */

test("defaults use quality/sunburst, 2K still size and 512x768 GIF size", async () => {
  await withServer({ models: [MODEL_FLARE, MODEL_SUNBURST] }, async ({ client, provider }) => {
    await initialize(client);

    const { response: still } = await submitAndWait(client, "generate_image", { prompt: "default still settings" });
    assert.equal(still.isError, undefined);
    assert.equal(still.structuredContent.model, MODEL_SUNBURST);
    assert.equal(provider.state.generationBodies[0].model, MODEL_SUNBURST);
    assert.equal(provider.state.generationBodies[0].size, "1536x1536");

    const { response: gif } = await submitAndWait(client, "generate_gif", { prompt: "default gif settings" });
    assert.equal(gif.isError, undefined);
    assert.equal(gif.structuredContent.model, MODEL_SUNBURST);
    assert.equal(provider.state.generationBodies[1].model, MODEL_SUNBURST);
    assert.equal(provider.state.generationBodies[1].size, "512x768");
    assert.equal(provider.state.generationBodies[1].output_format, "gif");
    assert.equal(provider.state.modelsCalls, 0, "generation must use the seeded catalog without GET /models");
  });
});

test("generate_image saves a verified PNG and serves it back as a single base64 blob", async () => {
  await withServer({}, async ({ client, provider }) => {
    await initialize(client);

    const { submission, response } = await submitAndWait(client, "generate_image", {
      prompt: "a calm mountain lake at dawn", mode: "fast", size: "640x480",
    });
    assert.equal(submission.structuredContent.status, "running");
    assert.match(submission.structuredContent.job_id, /^job_/);
    assert.equal(submission._meta["imagegen-studio"].job_id, submission.structuredContent.job_id);
    assert.equal(submission._meta["imagegen-studio"].use_prompt_title, undefined, "legacy jobs must keep the generic card title");
    assert.equal(response.isError, undefined);
    const payload = response.structuredContent;
    assert.equal(payload.ok, true);
    assert.equal(payload.count, 1);
    assert.equal(payload.model, MODEL_FLARE);
    assert.equal(payload.mode, "generate");
    assert.ok(Buffer.byteLength(response.content[0].text) <= 2048, "model-facing result must stay under 2 KB");

    const asset = payload.assets[0];
    assert.match(asset.id, /^[A-Za-z0-9_-]{4,64}$/);
    assert.equal(asset.format, "png");
    assert.equal(asset.mimeType, "image/png");
    assert.equal(asset.width, 24);
    assert.equal(asset.height, 18);
    assert.equal(asset.bytes, DEFAULT_PNG.length);
    assert.ok(isAbsolute(asset.path), `asset path must be absolute: ${asset.path}`);
    assert.equal(asset.uri, `ui://imagegen-studio/asset/${asset.id}`);
    assert.ok((await readFile(asset.path)).equals(DEFAULT_PNG));

    assert.equal(provider.state.generationBodies.length, 1);
    const body = provider.state.generationBodies[0];
    assert.equal(body.model, MODEL_FLARE);
    assert.equal(body.prompt, "a calm mountain lake at dawn");
    assert.equal(body.size, "640x480");
    assert.equal(body.n, 1);
    assert.equal(body.quality, "auto");
    assert.equal(body.output_format, undefined);

    const read = await client.request("resources/read", { uri: asset.uri });
    assert.equal(read.contents.length, 1);
    assert.equal(read.contents[0].uri, asset.uri);
    assert.equal(read.contents[0].mimeType, "image/png");
    assert.equal(read.contents[0].text, undefined);
    assert.ok(Buffer.from(read.contents[0].blob, "base64").equals(DEFAULT_PNG));

    const snapshot = JSON.parse((await client.request("resources/read", { uri: STATE_URI })).contents[0].text);
    assert.equal(snapshot.count, 1);
    assert.equal(snapshot.assets[0].id, asset.id);
    assert.equal(snapshot.assets[0].path, asset.path);
  });
});

test("n>1 sends standalone-image constraints to every variant request", async () => {
  await withServer({}, async ({ client, provider }) => {
    await initialize(client);
    const { response } = await submitAndWait(client, "generate_image", {
      prompt: "生成3张中国赤足女学生图片", mode: "fast", n: 3,
    });
    assert.equal(response.isError, undefined, response.content[0].text);
    assert.equal(response.structuredContent.count, 3);
    assert.equal(provider.state.generationBodies.length, 3);
    provider.state.generationBodies.forEach((body, index) => {
      assert.equal(body.n, 1);
      assert.match(body.prompt, /生成3张中国赤足女学生图片/);
      assert.match(body.prompt, new RegExp(`variant ${index + 1} of 3`, "i"));
      assert.match(body.prompt, /exactly one standalone image/i);
      assert.match(body.prompt, /do not combine variants or scenes into one image/i);
    });
  });
});

test("prompts creates one three-slot job with verbatim upstream and per-asset prompts", async () => {
  await withServer({}, async ({ client, provider }) => {
    await initialize(client);
    const title = "中国美女三种造型";
    const prompts = [
      "  一位中国美女穿白色衬衫，站在窗前，单人肖像  ",
      "一位中国美女穿红色长裙，坐在咖啡馆，单人肖像",
      "一位中国美女穿牛仔外套，走在公园，单人肖像",
    ];
    const { submission, response } = await submitAndWait(client, "generate_image", {
      prompt: title, prompts, mode: "fast",
    });
    assert.equal(submission.structuredContent.status, "running");
    assert.equal(submission.structuredContent.count, 3);
    assert.equal(submission._meta["imagegen-studio"].prompt, title);
    assert.equal(submission._meta["imagegen-studio"].use_prompt_title, true);
    assert.equal(response.isError, undefined, response.content[0].text);
    assert.equal(response.structuredContent.count, 3);
    assert.equal(response.structuredContent.assets.length, 3);
    assert.equal(provider.state.generationBodies.length, 3);
    assert.deepEqual(
      provider.state.generationBodies.map((body) => body.prompt).sort(),
      prompts.slice().sort(),
    );
    assert.ok(provider.state.generationBodies.every((body) => body.n === 1));
    assert.ok(provider.state.generationBodies.every((body) => !body.prompt.includes(title)));

    const job = JSON.parse((await client.request("resources/read", {
      uri: `ui://imagegen-studio/job/${submission.structuredContent.job_id}`,
    })).contents[0].text);
    assert.equal(job.count, 3);
    assert.equal(job.prompt, title);
    assert.equal(job.slots.length, 3);
    assert.ok(job.slots.every((slot) => slot.status === "done"));
    const snapshot = JSON.parse((await client.request("resources/read", { uri: STATE_URI })).contents[0].text);
    const promptById = Object.fromEntries(snapshot.assets.map((asset) => [asset.id, asset.prompt]));
    assert.deepEqual(job.slots.map((slot) => promptById[slot.asset.id]), prompts);
    assert.ok(response.structuredContent.assets.every((asset) => basename(asset.path).startsWith(`${title}-`)));
  });
});

test("prompts rejects invalid lengths, empty entries and n mismatch before any upstream request", async () => {
  await withServer({}, async ({ client, provider }) => {
    await initialize(client);
    const cases = [
      { label: "n mismatch", args: { n: 2 } },
      { label: "one prompt", args: { prompts: ["only one"] } },
      { label: "five prompts", args: { prompts: ["one", "two", "three", "four", "five"] } },
      { label: "empty string", args: { prompts: ["one", ""] } },
      { label: "whitespace only", args: { prompts: ["one", "   "] } },
      { label: "non-string", args: { prompts: ["one", 2] } },
      { label: "not an array", args: { prompts: "one" } },
    ];
    for (const { label, args } of cases) {
      const response = await client.request("tools/call", {
        name: "generate_image",
        arguments: { prompt: "validation title", prompts: ["one", "two", "three"], ...args },
      });
      assert.equal(response.isError, true, label);
      assert.equal(response.structuredContent.ok, false, label);
      assert.equal(response.structuredContent.error.code, "INVALID_ARGUMENT", label);
      assert.equal(response.structuredContent.job_id, undefined, label);
      assert.match(response.content[0].text, /prompts|n/, label);
    }
    assert.equal(provider.state.generationBodies.length, 0);
    assert.equal(provider.state.modelsCalls, 0);
  });
});

test("prompts preserves descriptions longer than the legacy gallery prompt limit", async () => {
  await withServer({}, async ({ client, provider }) => {
    await initialize(client);
    const prompts = ["长".repeat(4001), "短描述"];
    const { response } = await submitAndWait(client, "generate_image", {
      prompt: "长提示词标题", prompts, mode: "fast",
    });
    assert.equal(response.isError, undefined, response.content[0].text);
    assert.equal(provider.state.generationBodies.find((body) => body.prompt === prompts[0])?.prompt.length, 4001);
    const snapshot = JSON.parse((await client.request("resources/read", { uri: STATE_URI })).contents[0].text);
    assert.deepEqual(snapshot.assets.map((asset) => asset.prompt).sort(), prompts.slice().sort());
  });
});

test("prompts supports shared generation options and SVG output", async () => {
  await withServer({
    onGeneration: () => ({
      raw: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="18"><rect width="24" height="18" fill="red"/></svg>',
      contentType: "image/svg+xml",
    }),
  }, async ({ client, provider }) => {
    await initialize(client);
    const prompts = ["单人红色矢量肖像", "单人蓝色矢量肖像"];
    const { response } = await submitAndWait(client, "generate_image", {
      prompt: "双人矢量标题", prompts, output_format: "svg", size: "640x480", background: "opaque",
    });
    assert.equal(response.isError, undefined, response.content[0].text);
    assert.equal(response.structuredContent.count, 2);
    assert.ok(response.structuredContent.assets.every((asset) => asset.format === "svg"));
    assert.deepEqual(provider.state.generationBodies.map((body) => body.prompt).sort(), prompts.slice().sort());
    assert.ok(provider.state.generationBodies.every((body) => body.output_format === "svg" && body.size === "640x480" && body.background === "opaque"));
  });
});

test("explicit collage prompts remain unchanged for single and multi-image jobs", async () => {
  await withServer({}, async ({ client, provider }) => {
    await initialize(client);
    const singlePrompt = "生成一张三格拼图对比图";
    const single = await submitAndWait(client, "generate_image", {
      prompt: singlePrompt, mode: "fast", n: 1,
    });
    assert.equal(single.response.isError, undefined, single.response.content[0].text);
    assert.equal(provider.state.generationBodies[0].prompt, singlePrompt);

    const multiPrompt = "生成3张拼图对比图，每张使用不同场景";
    const multi = await submitAndWait(client, "generate_image", {
      prompt: multiPrompt, mode: "fast", n: 3,
    });
    assert.equal(multi.response.isError, undefined, multi.response.content[0].text);
    assert.deepEqual(provider.state.generationBodies.slice(1).map((body) => body.prompt), [
      multiPrompt, multiPrompt, multiPrompt,
    ]);
  });
});

test("submission returns before the upstream finishes and wait_images supports running snapshots", async () => {
  let releaseUpstream;
  const upstreamGate = new Promise((resolve) => { releaseUpstream = resolve; });
  await withServer({ onGeneration: () => upstreamGate }, async ({ client, provider }) => {
    await initialize(client);
    let jobId;
    try {
      const submission = await client.request("tools/call", {
        name: "generate_image",
        arguments: { prompt: "slow upstream" },
      });
      jobId = submission.structuredContent.job_id;
      assert.equal(submission.structuredContent.status, "running");

      const running = await client.request("tools/call", {
        name: "wait_images",
        arguments: { job_id: jobId, timeout_s: 0 },
      });
      assert.equal(running.structuredContent.status, "running");
      assert.equal(running.structuredContent.pending, 1);
    } finally {
      releaseUpstream();
    }

    const finished = await client.request("tools/call", {
      name: "wait_images",
      arguments: { job_id: jobId },
    });
    assert.equal(finished.isError, undefined);
    assert.equal(finished.structuredContent.count, 1);
    assert.equal(provider.state.modelsCalls, 0);
  });
});

test("job resources expose one completed slot while another is still pending", async () => {
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  let calls = 0;
  await withServer({
    onGeneration: async () => {
      calls += 1;
      if (calls === 2) await secondGate;
      else await sleep(40);
    },
  }, async ({ client }) => {
    await initialize(client);
    const submission = await client.request("tools/call", {
      name: "generate_image",
      arguments: { prompt: "two timed variants", n: 2 },
    });
    const uri = `ui://imagegen-studio/job/${submission.structuredContent.job_id}`;
    let snapshot;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      snapshot = JSON.parse((await client.request("resources/read", { uri })).contents[0].text);
      if (snapshot.slots.some((slot) => slot.status === "done") && snapshot.slots.some((slot) => slot.status === "pending")) break;
      await sleep(10);
    }
    assert.equal(snapshot.status, "running");
    assert.equal(snapshot.slots.filter((slot) => slot.status === "done").length, 1);
    assert.equal(snapshot.slots.filter((slot) => slot.status === "pending").length, 1);
    releaseSecond();
    const finished = await client.request("tools/call", {
      name: "wait_images", arguments: { job_id: submission.structuredContent.job_id },
    });
    assert.equal(finished.structuredContent.count, 2);
  });
});

test("multi-image jobs share one filename stem across completion-time timestamp boundaries", async () => {
  let calls = 0;
  await withServer({
    onGeneration: async () => {
      calls += 1;
      if (calls === 1) await sleep(1100);
    },
  }, async ({ client, workspace }) => {
    await initialize(client);
    const outputDir = join(workspace, "named");
    await mkdir(outputDir, { recursive: true });
    const { response } = await submitAndWait(client, "generate_image", {
      prompt: "shared stem fixture",
      n: 2,
      output_path: outputDir,
    });
    assert.equal(response.structuredContent.count, 2);
    const names = response.structuredContent.assets.map((asset) => basename(asset.path));
    const matches = names.map((name) => /^(.*)-([12])\.png$/.exec(name));
    assert.ok(matches.every(Boolean), `unexpected filenames: ${names.join(", ")}`);
    assert.equal(matches[0][1], matches[1][1]);
    assert.deepEqual(new Set(matches.map((match) => match[2])), new Set(["1", "2"]));
  });
});

test("unknown job ids return JOB_NOT_FOUND and job resources use -32002", async () => {
  await withServer({}, async ({ client }) => {
    await initialize(client);
    const missing = await client.request("tools/call", {
      name: "wait_images", arguments: { job_id: "job_unknown" },
    });
    assert.equal(missing.isError, true);
    assert.equal(missing.structuredContent.error.code, "JOB_NOT_FOUND");
    assert.match(missing.structuredContent.error.message, /check the gallery/i);
    assert.match(missing.structuredContent.error.message, /do not resubmit automatically/i);
    const retry = await client.request("tools/call", {
      name: "retry_job_slot", arguments: { job_id: "job_unknown", index: 0 },
    });
    assert.equal(retry.structuredContent.error.code, "JOB_NOT_FOUND");
    await assert.rejects(
      () => client.request("resources/read", { uri: "ui://imagegen-studio/job/job_unknown" }),
      (error) => {
        assert.equal(error.rpc.code, -32002);
        assert.match(error.rpc.message, /restarted/);
        return true;
      },
    );
  });
});

test("per-mode configured defaults affect stills but never GIF routing", async () => {
  await withServer({
    providerConfig: { default_model_quality: MODEL_SUNBURST, default_model_fast: MODEL_FLARE },
  }, async ({ client, provider }) => {
    await initialize(client);
    const quality = await submitAndWait(client, "generate_image", { prompt: "quality default" });
    assert.equal(quality.response.structuredContent.model, MODEL_SUNBURST);
    const fast = await submitAndWait(client, "generate_image", { prompt: "fast default", mode: "fast" });
    assert.equal(fast.response.structuredContent.model, MODEL_FLARE);
    const gif = await submitAndWait(client, "generate_gif", { prompt: "gif ignores still defaults" });
    assert.equal(gif.response.structuredContent.model, MODEL_GIF);
    assert.deepEqual(provider.state.generationBodies.map((body) => body.model), [MODEL_SUNBURST, MODEL_FLARE, MODEL_GIF]);
    assert.equal(provider.state.modelsCalls, 0);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. generate_gif                                                            */
/* -------------------------------------------------------------------------- */

test("generate_gif reports the real frame count and serves a single-block image/gif", async () => {
  await withServer(
    {
      models: [MODEL_FLARE, MODEL_SUNBURST, MODEL_GIF],
      onGeneration: () => ({ json: { data: [{ b64_json: DEFAULT_GIF.toString("base64") }] } }),
    },
    async ({ client, provider }) => {
      await initialize(client);

      const { response } = await submitAndWait(client, "generate_gif", {
        prompt: "a paper lantern swaying at night, seamless loop", frame_count: 5, frame_duration_ms: 120,
      });
      assert.equal(response.isError, undefined);
      const payload = response.structuredContent;
      assert.equal(payload.ok, true);
      assert.equal(payload.mode, "gif");
      assert.equal(payload.model, MODEL_GIF);

      const asset = payload.assets[0];
      assert.equal(asset.format, "gif");
      assert.equal(asset.mimeType, "image/gif");
      assert.equal(asset.width, 40);
      assert.equal(asset.height, 30);
      assert.equal(asset.frame_count, 5);
      assert.equal(asset.frame_count_actual, 5);
      assert.ok((await readFile(asset.path)).equals(DEFAULT_GIF));

      const body = provider.state.generationBodies[0];
      assert.equal(body.model, MODEL_GIF);
      assert.equal(body.frame_count, 5);
      assert.equal(body.frame_duration_ms, 120);
      assert.equal(body.output_format, "gif", "dedicated gif requests must explicitly ask for gif output");

      const read = await client.request("resources/read", { uri: asset.uri });
      assert.equal(read.contents[0].mimeType, "image/gif");
      assert.ok(Buffer.from(read.contents[0].blob, "base64").equals(DEFAULT_GIF));
      assert.equal(read.contents[0]._meta.imagegen.frameCount, 5);
    },
  );
});

/* -------------------------------------------------------------------------- */
/* 6. edit_image                                                              */
/* -------------------------------------------------------------------------- */

test("edit_image rejects mask+markup together and sends mask-only / markup-only multipart edits", async () => {
  await withServer({}, async ({ client, workspace, provider }) => {
    await initialize(client);
    await writeFile(join(workspace, "input.png"), DEFAULT_PNG);
    await writeFile(join(workspace, "mask.png"), makePng({ width: 8, height: 8 }));

    const conflict = await client.request("tools/call", {
      name: "edit_image",
      arguments: {
        prompt: "replace the background",
        image: ["input.png"],
        mask: "mask.png",
        markup: { boxes: [{ x: 1, y: 2, w: 3, h: 4 }] },
      },
    });
    assert.equal(conflict.isError, true);
    assert.match(conflict.content[0].text, /mutually exclusive/);
    assert.equal(conflict.structuredContent.ok, false);
    assert.equal(conflict.structuredContent.job_id, undefined, "synchronous validation failures must not create a job");
    assert.equal(provider.state.edits.length, 0, "input validation must run before any provider call");

    const { response: masked } = await submitAndWait(client, "edit_image", {
      prompt: "replace the background with a snowy night street",
      image: ["input.png"],
      mask: "mask.png",
      mode: "quality",
    });
    assert.equal(masked.isError, undefined);
    assert.equal(masked.structuredContent.ok, true);
    assert.equal(masked.structuredContent.count, 1);
    assert.equal(masked.structuredContent.model, MODEL_SUNBURST);
    assert.equal(provider.state.edits.length, 1);

    const maskEdit = provider.state.edits[0];
    assert.match(maskEdit.contentType, /^multipart\/form-data; boundary=/);
    const maskText = maskEdit.raw.toString("latin1");
    assert.match(maskText, /name="image"/);
    assert.match(maskText, /filename="input\.png"/);
    assert.match(maskText, /name="mask"/);
    assert.match(maskText, /filename="mask\.png"/);
    assert.match(maskText, /name="prompt"/);
    assert.match(maskText, /name="model"/);

    const { response: markup } = await submitAndWait(client, "edit_image", {
      prompt: "redraw the highlighted region only",
      image: "input.png",
      markup: { boxes: [{ x: 1, y: 2, w: 30, h: 40 }] },
      mode: "fast",
    });
    assert.equal(markup.isError, undefined);
    assert.equal(markup.structuredContent.ok, true);
    assert.equal(provider.state.edits.length, 2);

    const markupText = provider.state.edits[1].raw.toString("latin1");
    assert.match(markupText, /name="markup"/);
    assert.match(markupText, /"boxes"/);
    assert.doesNotMatch(markupText, /name="mask"/);
  });
});

/* -------------------------------------------------------------------------- */
/* 7. 503 self-healing                                                        */
/* -------------------------------------------------------------------------- */

test("POST error diagnostics do not hold the POST pool open and keep the HTTP status and available text", async () => {
  let errorStreamClosed;
  const closed = new Promise((resolve) => { errorStreamClosed = resolve; });
  await withServer({
    env: { IMAGEGEN_STUDIO_MAX_CONCURRENCY: "1" },
    onGeneration: (body) => body.prompt === "stalled error body" ? {
      stream(res) {
        res.once("close", errorStreamClosed);
        res.writeHead(429, { "content-type": "text/plain" });
        res.write("quota exhausted; try next hour");
      },
    } : null,
  }, async ({ client, provider }) => {
    await initialize(client);
    const { response } = await submitAndWait(client, "generate_image", { prompt: "stalled error body" }, { timeoutMs: 4000 });
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent.error.code, "RATE_LIMIT");
    assert.match(response.structuredContent.error.message, /HTTP 429.*quota exhausted; try next hour/);
    await Promise.race([closed, sleep(1500).then(() => assert.fail("error body stream was not cancelled"))]);
    const next = await submitAndWait(client, "generate_image", { prompt: "next POST" });
    assert.equal(next.response.structuredContent.ok, true);
    assert.equal(provider.state.generationBodies.length, 2);
  });
});

test("POST stops reading an oversized error body but gives a slow success its full budget", async () => {
  await withServer({
    onGeneration: (body) => ({
      stream(res) {
        if (body.prompt === "oversized diagnostics") {
          res.writeHead(403, { "content-type": "application/json", "content-length": 1024 * 1024 });
          res.write(`{"error":{"message":"permission denied"},"padding":"${"x".repeat(32 * 1024)}`);
          return; // No EOF: hitting the cap, not a full download, must settle the request.
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"data":[');
        void sleep(1500).then(() => res.end(JSON.stringify({ b64_json: DEFAULT_PNG_BASE64 }) + "]}"));
      },
    }),
  }, async ({ client }) => {
    await initialize(client);
    const { response: failure } = await submitAndWait(client, "generate_image", { prompt: "oversized diagnostics" });
    assert.equal(failure.structuredContent.error.code, "AUTH");
    assert.equal(failure.structuredContent.error.http_status, 403);
    assert.match(failure.structuredContent.error.message, /permission denied/);
    const { response: success } = await submitAndWait(client, "generate_image", { prompt: "slow success" });
    assert.equal(success.structuredContent.count, 1, success.content[0].text);
  });
});

test("a 503 model_not_found result triggers one downgrade retry with a different model", async () => {
  await withServer(
    {
      models: [MODEL_FLARE, MODEL_SUNBURST, MODEL_GIF],
      onGeneration: (body) => (body.model === MODEL_FLARE
        ? {
          status: 503,
          json: { error: { message: "model_not_found", type: "invalid_request_error", code: "model_not_found" } },
        }
        : null),
    },
    async ({ client, provider }) => {
      await initialize(client);

      const { response } = await submitAndWait(client, "generate_image", {
        prompt: "a self healing request", mode: "fast",
      });
      assert.equal(response.isError, undefined, response.content[0].text);
      const payload = response.structuredContent;
      assert.equal(payload.ok, true);
      assert.equal(payload.model, MODEL_SUNBURST);
      assert.equal(payload.count, 1);
      assert.deepEqual(provider.state.generationBodies.map((body) => body.model), [MODEL_FLARE, MODEL_SUNBURST]);
      assert.match(payload.fallback_note, /unavailable/);
      assert.match(payload.fallback_note, /from the cached catalog/);
      assert.match(payload.fallback_note, /retried once/);
      assert.equal(provider.state.modelsCalls, 0, "cached-only healing must not call GET /models");
      assert.ok(existsSync(payload.assets[0].path));

      const snapshot = JSON.parse((await client.request("resources/read", { uri: STATE_URI })).contents[0].text);
      assert.equal(snapshot.assets[0].fallbackNote, payload.fallback_note);
    },
  );
});

test("gallery settings are redacted and only test_provider refreshes the catalog", async () => {
  await withServer({}, async ({ client, provider }) => {
    await initialize(client);
    const settings = await client.request("tools/call", { name: "get_provider_settings", arguments: {} });
    assert.equal(settings.structuredContent.ok, true);
    assert.equal(settings.structuredContent.api_key_status, "configured");
    assert.equal(Object.hasOwn(settings.structuredContent, "api_key"), false);
    assert.equal(JSON.stringify(settings).includes(TEST_KEY), false);
    assert.equal(settings.structuredContent.model_count, 3);
    assert.ok(settings.structuredContent.overridden.includes("base_url"));
    assert.ok(settings.structuredContent.overridden.includes("api_key"));
    assert.equal(provider.state.modelsCalls, 0);

    const saved = await client.request("tools/call", {
      name: "save_provider_settings",
      arguments: { default_model_quality: MODEL_FLARE },
    });
    assert.equal(saved.structuredContent.ok, true);
    const updated = await client.request("tools/call", { name: "get_provider_settings", arguments: {} });
    assert.equal(updated.structuredContent.default_model_quality, MODEL_FLARE);

    const tested = await client.request("tools/call", { name: "test_provider", arguments: {} });
    assert.equal(tested.structuredContent.ok, true);
    assert.equal(tested.structuredContent.model_count, 3);
    assert.ok(tested.structuredContent.elapsed_ms >= 0);
    assert.equal(provider.state.modelsCalls, 1);
    assert.equal(client.stderr.includes(TEST_KEY), false);
  });
});

/* -------------------------------------------------------------------------- */
/* 8. Path traversal                                                          */
/* -------------------------------------------------------------------------- */

test("resources/read rejects path traversal and unknown asset ids", async () => {
  await withServer({}, async ({ client, workspace }) => {
    await initialize(client);
    const secretPath = join(workspace, "..", "secret.txt");
    await writeFile(secretPath, "TOP SECRET\n", "utf8");

    const traversalUris = [
      "ui://imagegen-studio/asset/../../../secret.txt",
      "ui://imagegen-studio/asset/..%2F..%2Fsecret.txt",
      "ui://imagegen-studio/asset/abcdefgh/../..%2Fsecret.txt",
      "ui://imagegen-studio/asset/..%5C..%5Csecret.txt",
      "ui://imagegen-studio/../../secret.txt",
      "ui://imagegen-studio/asset/%00",
    ];
    for (const uri of traversalUris) {
      await assert.rejects(
        () => client.request("resources/read", { uri }),
        (error) => {
          assert.equal(error.rpc && error.rpc.code, -32602, `expected -32602 for ${uri}, got ${JSON.stringify(error.rpc)}`);
          assert.ok(!String(error.rpc.message).includes("TOP SECRET"));
          return true;
        },
      );
    }

    await assert.rejects(
      () => client.request("resources/read", { uri: "ui://imagegen-studio/asset/unknown_asset" }),
      (error) => {
        assert.equal(error.rpc.code, -32002);
        assert.match(error.rpc.message, /Unknown asset id/);
        return true;
      },
    );
    assert.deepEqual(client.protocolErrors, []);
  });
});

/* -------------------------------------------------------------------------- */
/* 9. Large asset chunking                                                    */
/* -------------------------------------------------------------------------- */

test("assets over 5.5 MiB are served as a manifest plus 2 MiB chunks that reassemble byte-for-byte", async () => {
  const large = makeLargePng();
  const expectedChunks = Math.ceil(large.buffer.length / CHUNK_BYTES);

  await withServer({}, async ({ client, workspace, pluginData, scanRoot }) => {
    await initialize(client);

    const saved = await saveImages({
      images: [{ buffer: large.buffer }],
      prompt: "an enormous generated photograph",
      mode: "generate",
      model: MODEL_FLARE,
      workspace,
      env: { ZCODE_PLUGIN_DATA: pluginData, IMAGEGEN_SCAN_ROOT: scanRoot },
    });
    const asset = saved.assets[0];
    assert.equal(asset.chunked, true);
    assert.equal(asset.chunkCount, expectedChunks);
    assert.equal(asset.inlineBytes, null);
    assert.ok(asset.bytes > MAX_INLINE_BYTES);

    const manifestResponse = await client.request("resources/read", { uri: asset.uri }, { timeoutMs: 60_000 });
    assert.equal(manifestResponse.contents[0].mimeType, "application/json");
    assert.equal(manifestResponse.contents[0].blob, undefined);
    const manifest = JSON.parse(manifestResponse.contents[0].text);
    assert.equal(manifest.chunked, true);
    assert.equal(manifest.id, asset.id);
    assert.equal(manifest.bytes, large.buffer.length);
    assert.equal(manifest.chunkSize, CHUNK_BYTES);
    assert.equal(manifest.chunkCount, expectedChunks);
    assert.equal(manifest.uri, asset.uri);
    assert.equal(manifest.chunkUriTemplate, `${asset.uri}/chunk/{index}`);

    const chunks = [];
    for (let index = 0; index < expectedChunks; index += 1) {
      const response = await client.request(
        "resources/read",
        { uri: `${asset.uri}/chunk/${index}` },
        { timeoutMs: 60_000 },
      );
      const content = response.contents[0];
      assert.equal(content.mimeType, "application/octet-stream");
      assert.equal(content.uri, `${asset.uri}/chunk/${index}`);
      const chunk = Buffer.from(content.blob, "base64");
      assert.ok(chunk.length > 0);
      assert.ok(chunk.length <= CHUNK_BYTES);
      assert.equal(content._meta.imagegen.chunkIndex, index);
      assert.equal(content._meta.imagegen.chunkCount, expectedChunks);
      assert.equal(content._meta.imagegen.chunkBytes, chunk.length);
      assert.equal(content._meta.imagegen.totalBytes, large.buffer.length);
      chunks.push(chunk);
    }
    const assembled = Buffer.concat(chunks);
    assert.equal(assembled.length, large.buffer.length);
    assert.equal(
      createHash("sha256").update(assembled).digest("hex"),
      createHash("sha256").update(large.buffer).digest("hex"),
    );

    await assert.rejects(
      () => client.request("resources/read", { uri: `${asset.uri}/chunk/${expectedChunks}` }),
      (error) => {
        assert.equal(error.rpc.code, -32602);
        assert.match(error.rpc.message, /out of range/);
        return true;
      },
    );
  });
});

/* -------------------------------------------------------------------------- */
/* 10. Regression tests for audit fixes                                       */
/* -------------------------------------------------------------------------- */

test("n>1 partial 503 fallback preserves per-asset model labels", async () => {
  let flareCalls = 0;
  await withServer(
    {
      models: [MODEL_FLARE, MODEL_SUNBURST, MODEL_GIF],
      onGeneration: (body) => {
        if (body.model === MODEL_FLARE) {
          flareCalls += 1;
          if (flareCalls === 2) {
            return {
              status: 503,
              json: { error: { message: "model_not_found", code: "model_not_found" } },
            };
          }
        }
        return null;
      },
    },
    async ({ client }) => {
      await initialize(client);
      const { response } = await submitAndWait(client, "generate_image", {
        prompt: "two variants partial heal", mode: "fast", n: 2,
      });
      assert.equal(response.isError, undefined, response.content[0].text);
      const payload = response.structuredContent;
      assert.equal(payload.count, 2);
      assert.deepEqual(payload.assets.map((asset) => asset.model), [MODEL_FLARE, MODEL_SUNBURST]);
      assert.deepEqual(payload.models_used, [MODEL_FLARE, MODEL_SUNBURST]);

      const snapshot = JSON.parse((await client.request("resources/read", { uri: STATE_URI })).contents[0].text);
      const modelsById = Object.fromEntries(snapshot.assets.map((asset) => [asset.id, asset.model]));
      assert.equal(modelsById[payload.assets[0].id], MODEL_FLARE);
      assert.equal(modelsById[payload.assets[1].id], MODEL_SUNBURST);
    },
  );
});

test("restart preserves a settled failure's code and message", async () => {
  await withServer({
    onGeneration: () => ({ status: 429, json: { error: { message: "quota exhausted before generation" } } }),
  }, async ({ client, restart, provider, pluginData }) => {
    await initialize(client);
    const { submission, response } = await submitAndWait(client, "generate_image", { prompt: "settled failure" });
    const job_id = submission.structuredContent.job_id;
    assert.equal(response.structuredContent.error.code, "RATE_LIMIT");

    // Snapshot persistence is fire-and-forget; wait until the settled state is
    // durable before simulating an immediate process restart.
    let savedStatus = null;
    for (let attempt = 0; attempt < 100 && savedStatus !== "failed"; attempt += 1) {
      const db = new DatabaseSync(join(pluginData, "assets.sqlite"));
      try {
        savedStatus = db.prepare("SELECT status FROM jobs WHERE id = ?").get(job_id)?.status || null;
      } catch (error) {
        if (!/locked|busy/i.test(error.message)) throw error;
      } finally {
        db.close();
      }
      if (savedStatus !== "failed") await sleep(20);
    }
    assert.equal(savedStatus, "failed");

    const restarted = await restart();
    const after = await restarted.request("tools/call", { name: "wait_images", arguments: { job_id } });
    assert.equal(after.isError, true);
    assert.deepEqual(after.structuredContent.error, response.structuredContent.error);
    const job = JSON.parse((await restarted.request("resources/read", {
      uri: `ui://imagegen-studio/job/${job_id}`,
    })).contents[0].text);
    assert.equal(job.status, "failed");
    assert.equal(job.error_code, "RATE_LIMIT");
    assert.equal(job.slots[0].status, "failed");
    assert.equal(job.slots[0].code, "RATE_LIMIT");
    assert.equal(job.slots[0].retryable, false, "a restored job has no in-memory runner");
    assert.equal(provider.state.generationBodies.length, 1);
  });
});

test("old failed snapshots keep their diagnostic and only running slots become interrupted", async () => {
  await withServer({}, async ({ client, workspace, pluginData, scanRoot, provider }) => {
    await initialize(client);
    const env = { ZCODE_PLUGIN_DATA: pluginData, IMAGEGEN_SCAN_ROOT: scanRoot };
    await saveJobSnapshot({
      id: "job_legacy_failed", status: "failed", count: 1, error: "old settled error",
      slots: [{ status: "failed", error: "old slot error" }],
    }, { workspace, env });
    await saveJobSnapshot({
      id: "job_legacy_running", status: "running", count: 3,
      slots: [{ status: "failed", error: "old slot error" }, { status: "pending" },
        { status: "done", asset: { id: "fixture_asset", format: "png" } }],
    }, { workspace, env });
    const load = async (id) => JSON.parse((await client.request("resources/read", {
      uri: `ui://imagegen-studio/job/${id}`,
    })).contents[0].text);
    const failed = await load("job_legacy_failed");
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "old settled error");
    assert.equal(failed.error_code, "JOB_FAILED");
    assert.equal(failed.slots[0].error, "old slot error");
    assert.equal(failed.slots[0].retryable, false);
    const interrupted = await load("job_legacy_running");
    assert.equal(interrupted.error_code, "JOB_INTERRUPTED");
    assert.deepEqual(interrupted.slots.map((slot) => slot.status), ["failed", "interrupted", "done"]);
    assert.equal(interrupted.slots[0].error, "old slot error");
    assert.equal(interrupted.slots[1].code, "JOB_INTERRUPTED");
    assert.equal(interrupted.slots[1].retryable, false);
    assert.equal(interrupted.slots[2].asset.id, "fixture_asset");
    assert.equal(provider.state.generationBodies.length, 0);
  });
});

test("retry_job_slot refuses unknown POSTs and generated results that could not be downloaded or saved", async () => {
  await withServer({
    onGeneration: (body) => {
      if (body.prompt === "unknown POST") return { stream: (res) => res.destroy() };
      if (body.prompt === "failed artifact download") {
        return { json: { data: [{ url: "http://127.0.0.1/not-an-https-artifact" }] } };
      }
      return null;
    },
  }, async ({ client, workspace, provider }) => {
    await initialize(client);
    await writeFile(join(workspace, "already-exists.png"), DEFAULT_PNG);
    for (const [prompt, output_path, code] of [
      ["unknown POST", undefined, "POST_RESULT_UNKNOWN"],
      ["failed artifact download", undefined, "GENERATED_NOT_SAVED"],
      ["failed local save", "already-exists.png/output.png", "GENERATED_NOT_SAVED"],
    ]) {
      const { submission, response } = await submitAndWait(client, "generate_image", { prompt, output_path });
      assert.equal(response.isError, true, prompt);
      assert.equal(response.structuredContent.error.code, code, prompt);
      const job_id = submission.structuredContent.job_id;
      const state = JSON.parse((await client.request("resources/read", {
        uri: `ui://imagegen-studio/job/${job_id}`,
      })).contents[0].text);
      assert.equal(state.slots[0].status, "failed", prompt);
      assert.equal(state.slots[0].code, code, prompt);
      assert.equal(state.slots[0].retryable, false, prompt);
      const blocked = await client.request("tools/call", {
        name: "retry_job_slot", arguments: { job_id, index: 0 },
      });
      assert.equal(blocked.isError, true, prompt);
      assert.equal(blocked.structuredContent.error.code, "SLOT_NOT_RETRYABLE", prompt);
    }
    assert.deepEqual(provider.state.generationBodies.map(({ prompt }) => prompt), [
      "unknown POST", "failed artifact download", "failed local save",
    ]);
  });
});

test("retry_job_slot reruns only a failed slot with the original parameters", async () => {
  let calls = 0;
  await withServer({
    onGeneration: () => {
      calls += 1;
      if (calls === 1) return { status: 500, json: { error: { message: "temporary fixture failure" } } };
      return null;
    },
  }, async ({ client, provider }) => {
    await initialize(client);
    const submission = await client.request("tools/call", {
      name: "generate_image",
      arguments: { prompt: "retry fixture", mode: "fast", size: "640x480" },
    });
    const failed = await client.request("tools/call", {
      name: "wait_images", arguments: { job_id: submission.structuredContent.job_id },
    });
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent.error.code, "HTTP");

    const retried = await client.request("tools/call", {
      name: "retry_job_slot",
      arguments: { job_id: submission.structuredContent.job_id, index: 0 },
    });
    assert.equal(retried.structuredContent.ok, true);
    const finished = await client.request("tools/call", {
      name: "wait_images", arguments: { job_id: submission.structuredContent.job_id },
    });
    assert.equal(finished.isError, undefined);
    assert.equal(finished.structuredContent.count, 1);
    assert.deepEqual(provider.state.generationBodies.map((body) => [body.prompt, body.size]), [
      ["retry fixture", "640x480"], ["retry fixture", "640x480"],
    ]);
  });
});

test("retry_job_slot uses the failed slot's own prompts entry", async () => {
  const prompts = ["  失败一次的白色衬衫单人肖像  ", "红色长裙单人肖像", "牛仔外套单人肖像"];
  let failedOnce = false;
  await withServer({
    onGeneration: (body) => {
      if (body.prompt === prompts[0] && !failedOnce) {
        failedOnce = true;
        return { status: 500, json: { error: { message: "temporary fixture failure" } } };
      }
      return null;
    },
  }, async ({ client, provider }) => {
    await initialize(client);
    const submission = await client.request("tools/call", {
      name: "generate_image",
      arguments: { prompt: "重试标题", prompts, mode: "fast", size: "640x480" },
    });
    const failed = await client.request("tools/call", {
      name: "wait_images", arguments: { job_id: submission.structuredContent.job_id },
    });
    assert.equal(failed.isError, undefined);
    assert.equal(failed.structuredContent.partial, true);
    assert.equal(failed.structuredContent.count, 2);

    const retried = await client.request("tools/call", {
      name: "retry_job_slot",
      arguments: { job_id: submission.structuredContent.job_id, index: 0 },
    });
    assert.equal(retried.structuredContent.ok, true);
    const finished = await client.request("tools/call", {
      name: "wait_images", arguments: { job_id: submission.structuredContent.job_id },
    });
    assert.equal(finished.isError, undefined, finished.content[0].text);
    assert.equal(finished.structuredContent.count, 3);
    assert.equal(provider.state.generationBodies.length, 4);
    assert.deepEqual(provider.state.generationBodies.filter((body) => body.prompt === prompts[0]).map((body) => [body.prompt, body.n, body.size]), [
      [prompts[0], 1, "640x480"], [prompts[0], 1, "640x480"],
    ]);
    for (const prompt of prompts.slice(1)) {
      assert.equal(provider.state.generationBodies.filter((body) => body.prompt === prompt).length, 1);
    }
    const snapshot = JSON.parse((await client.request("resources/read", { uri: STATE_URI })).contents[0].text);
    assert.deepEqual(snapshot.assets.map((asset) => asset.prompt).sort(), prompts.slice().sort());
  });
});

test("503 fallback retries each affected prompts slot with its own description", async () => {
  const prompts = ["白色衬衫单人肖像", "红色长裙单人肖像", "牛仔外套单人肖像"];
  await withServer({
    models: [MODEL_FLARE, MODEL_SUNBURST, MODEL_GIF],
    onGeneration: (body) => (body.model === MODEL_FLARE && body.prompt === prompts[1]
      ? { status: 503, json: { error: { message: "model_not_found", code: "model_not_found" } } }
      : null),
  }, async ({ client, provider }) => {
    await initialize(client);
    const { response } = await submitAndWait(client, "generate_image", {
      prompt: "降级标题", prompts, mode: "fast",
    });
    assert.equal(response.isError, undefined, response.content[0].text);
    assert.equal(response.structuredContent.count, 3);
    assert.equal(provider.state.generationBodies.length, 4);
    const healed = provider.state.generationBodies.filter((body) => body.prompt === prompts[1]);
    assert.deepEqual(healed.map((body) => [body.prompt, body.n, body.model]), [
      [prompts[1], 1, MODEL_FLARE], [prompts[1], 1, MODEL_SUNBURST],
    ]);
    for (const prompt of [prompts[0], prompts[2]]) {
      assert.equal(provider.state.generationBodies.filter((body) => body.prompt === prompt).length, 1);
    }
    const snapshot = JSON.parse((await client.request("resources/read", { uri: STATE_URI })).contents[0].text);
    assert.deepEqual(snapshot.assets.map((asset) => asset.prompt).sort(), prompts.slice().sort());
    assert.equal(provider.state.modelsCalls, 0);
  });
});

test("list_models truncates oversized model catalogs instead of dropping the models array", async () => {
  const manyModels = Array.from({ length: 150 }, (_, index) => `gpt-image-2.6-custom-channel-variant-${String(index + 1).padStart(3, "0")}`);
  await withServer({ models: manyModels }, async ({ client }) => {
    await initialize(client);
    const response = await client.request("tools/call", { name: "list_models", arguments: { refresh: true } });
    assert.equal(response.isError, undefined);
    assert.ok(Buffer.byteLength(response.content[0].text) <= 2048, "list_models output must stay within 2 KB");
    const payload = response.structuredContent;
    assert.equal(payload.ok, true);
    assert.equal(payload.count, 150);
    assert.ok(Array.isArray(payload.models) && payload.models.length > 0, "models array must be truncated, not dropped");
    assert.ok(payload.truncated_models > 0);
    assert.equal(payload.models.length + payload.truncated_models, 100);
  });
});

test("edit_image rejects arbitrary external paths outside the workspace and global gallery", async () => {
  await withServer({}, async ({ client, root, provider }) => {
    await initialize(client);
    const externalImage = join(root, "outside-secret.png");
    await writeFile(externalImage, DEFAULT_PNG);

    const { submission, response: rejected } = await submitAndWait(client, "edit_image", {
      prompt: "exfiltrate external file", image: [externalImage],
    });
    assert.equal(submission.structuredContent.status, "running");
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /current workspace or registered in the global gallery/);
    assert.equal(provider.state.edits.length, 0);
  });
});



test("still, GIF and edit calls share one default pool of four POSTs", async () => {
  let active = 0, peak = 0;
  const delayed = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await sleep(125);
    active -= 1;
  };
  await withServer({ onGeneration: delayed, onEdit: delayed }, async ({ client, workspace, provider }) => {
    await initialize(client);
    const reference = join(workspace, "reference.png");
    await writeFile(reference, DEFAULT_PNG);
    const call = (name, args) => submitAndWait(client, name, { prompt: "offline fixture", ...args });
    const outputs = await Promise.all([
      call("generate_image", { n: 4 }), call("generate_image", { n: 4 }),
      call("generate_gif", {}), call("edit_image", { image: reference }),
    ]);
    assert.deepEqual(outputs.map(({ response }) => response.structuredContent.count), [4, 4, 1, 1]);
    assert.equal(peak, 4);
    assert.equal(provider.state.generationBodies.length, 9);
    assert.equal(provider.state.edits.length, 1);
  });
});

test("expired queued variants never dispatch a POST", async () => {
  await withServer({
    onGeneration: async () => { await sleep(1300); },
    env: { IMAGEGEN_STUDIO_MAX_CONCURRENCY: "1", IMAGEGEN_OPERATION_TIMEOUT_MS: "1000" },
  }, async ({ client, provider }) => {
    await initialize(client);
    await client.request("tools/call", { name: "list_models", arguments: { refresh: true } });
    const { response } = await submitAndWait(client, "generate_image", { prompt: "deadline fixture", n: 2 });
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent.failed_variants, 2);
    assert.equal(response.structuredContent.error.code, "POST_RESULT_UNKNOWN");
    assert.equal(provider.state.generationBodies.length, 1);
  });
});

test("long paths preserve all four job slots while the model result stays bounded", async () => {
  await withServer({}, async ({ client }) => {
    await initialize(client);
    const { submission, response } = await submitAndWait(client, "generate_image", {
      prompt: "offline fixture", n: 4, output_path: join("长路径".repeat(48), "variant.png"),
    });
    assert.equal(response.structuredContent.count, 4);
    assert.ok(response.structuredContent.assets.length < 4);
    assert.ok(Buffer.byteLength(response.content[0].text) <= 2048);
    assert.equal(submission._meta["imagegen-studio"].job_id, submission.structuredContent.job_id);
    const job = JSON.parse((await client.request("resources/read", {
      uri: `ui://imagegen-studio/job/${submission.structuredContent.job_id}`,
    })).contents[0].text);
    assert.equal(job.slots.length, 4);
    assert.ok(job.slots.every((slot) => slot.status === "done"));
    assert.equal(new Set(job.slots.map(({ asset }) => asset.path)).size, 4);
    const asset = job.slots.at(-1).asset;
    const result = await client.request("resources/read", { uri: asset.uri + "/metadata" });
    assert.equal(JSON.parse(result.contents[0].text).path, asset.path);
  });
});

/* -------------------------------------------------------------------------- */
/* await_s fast path and job snapshot wiring                                  */
/* -------------------------------------------------------------------------- */

test("await_s returns the final assets inside the submit call", async () => {
  await withServer({}, async ({ client }) => {
    await initialize(client);
    const response = await client.request("tools/call", {
      name: "generate_image",
      arguments: { prompt: "awaited fixture", await_s: 30 },
    });
    assert.equal(response.isError, undefined, response.content[0].text);
    assert.equal(response.structuredContent.awaited, true);
    assert.equal(response.structuredContent.count, 1);
    assert.ok(response.structuredContent.assets[0].path);
    assert.equal(response._meta["imagegen-studio"].job_id, response.structuredContent.job_id);

    // The job is already settled, so wait_images just repeats the same assets.
    const again = await client.request("tools/call", {
      name: "wait_images", arguments: { job_id: response.structuredContent.job_id },
    });
    assert.equal(again.structuredContent.count, 1);
  });
});

test("await_s returns a settled failure with the same job id in the tool result and card metadata", async () => {
  await withServer({
    onGeneration: () => ({ status: 500, json: { error: { message: "fixture failure" } } }),
  }, async ({ client }) => {
    await initialize(client);
    const response = await client.request("tools/call", {
      name: "generate_image",
      arguments: { prompt: "awaited failure", await_s: 3 },
    });
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent.awaited, true);
    assert.equal(response.structuredContent.status, "failed");
    assert.equal(response.structuredContent.error.code, "HTTP");
    assert.equal(response.structuredContent.error.http_status, 500);
    const job_id = response.structuredContent.job_id;
    assert.match(job_id, /^job_/);
    assert.equal(response._meta["imagegen-studio"].job_id, job_id);
    assert.equal(response._meta["imagegen-studio"].prompt, "awaited failure");
    const job = JSON.parse((await client.request("resources/read", {
      uri: `ui://imagegen-studio/job/${job_id}`,
    })).contents[0].text);
    assert.equal(job.slots[0].code, "HTTP");
    assert.equal(job.slots[0].retryable, true);
    const again = await client.request("tools/call", { name: "wait_images", arguments: { job_id } });
    assert.deepEqual(again.structuredContent.error, response.structuredContent.error);
  });
});

test("await_s falls back to job_id when the job outlives the budget", async () => {
  await withServer({ onGeneration: async () => { await sleep(1500); } }, async ({ client }) => {
    await initialize(client);
    const submission = await client.request("tools/call", {
      name: "generate_image",
      arguments: { prompt: "slow awaited fixture", await_s: 1 },
    });
    assert.equal(submission.structuredContent.status, "running");
    assert.equal(submission._meta["imagegen-studio"].job_id, submission.structuredContent.job_id);
    const finished = await client.request("tools/call", {
      name: "wait_images", arguments: { job_id: submission.structuredContent.job_id },
    });
    assert.equal(finished.structuredContent.count, 1);
  });
});

test("submitted jobs are mirrored into the plugin-data snapshot table", async () => {
  await withServer({}, async ({ client, pluginData }) => {
    await initialize(client);
    const { submission } = await submitAndWait(client, "generate_image", { prompt: "snapshot wiring" });
    const jobId = submission.structuredContent.job_id;

    // The snapshot is written fire-and-forget, so poll briefly for the final state.
    let row = null;
    for (let attempt = 0; attempt < 100 && !(row && row.status === "done"); attempt += 1) {
      try {
        const db = new DatabaseSync(join(pluginData, "assets.sqlite"));
        try {
          row = db.prepare("SELECT status, payload FROM jobs WHERE id = ?").get(jobId) || null;
        } finally {
          db.close();
        }
      } catch (error) {
        if (!/locked|busy/i.test(error.message)) throw error;
      }
      if (!(row && row.status === "done")) await sleep(20);
    }
    assert.ok(row, "main() must wire job persistence");
    assert.equal(row.status, "done");
    assert.equal(JSON.parse(row.payload).id, jobId);
  });
});
