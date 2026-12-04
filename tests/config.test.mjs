import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decryptWindowsDpapiHex,
  describeProviderConfig,
  encryptWindowsDpapiHex,
  getProviderConfig,
  resetConfigForTests,
  saveProviderSettings,
} from "../src/config.mjs";

const API_KEY = "sk-config-test-secret-value";
const ENV_KEYS = [
  "IMAGEGEN_PROVIDER_CONFIG", "IMAGEGEN_STUDIO_BASE_URL", "IMAGEGEN_BASE_URL", "ZCODE_IMAGEGEN_BASE_URL",
  "IMAGEGEN_API_KEY", "OPENAI_API_KEY", "IMAGEGEN_STUDIO_DEFAULT_MODE", "IMAGEGEN_DEFAULT_MODE", "IMAGEGEN_MODE",
  "IMAGEGEN_DEFAULT_MODEL", "IMAGEGEN_MODEL",
];
let originalEnv;
let root;
let configPath;

beforeEach(async () => {
  originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  root = await mkdtemp(join(tmpdir(), "imagegen-config-"));
  configPath = join(root, "provider.json");
  process.env.IMAGEGEN_PROVIDER_CONFIG = configPath;
  resetConfigForTests();
});

afterEach(async () => {
  resetConfigForTests();
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  await rm(root, { recursive: true, force: true });
});

async function writeRaw(value) {
  await writeFile(configPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

test("saveProviderSettings persists new fields, reloads them and keeps one backup", async () => {
  const original = { schema_version: 1, base_url: "https://old.example/v1", api_key: API_KEY, models: ["model-a"] };
  await writeRaw(original);
  const saved = await saveProviderSettings({
    base_url: "https://new.example/v1/",
    api_key: "",
    default_model_quality: "quality-model",
    default_model_fast: "fast-model",
    default_mode: "fast",
  });
  assert.equal(saved.baseUrlChanged, true);
  const raw = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(raw.base_url, "https://new.example/v1");
  assert.equal(raw.api_key, API_KEY, "an empty key must not replace the existing key");
  assert.equal(raw.default_model_quality, "quality-model");
  assert.equal(raw.default_model_fast, "fast-model");
  assert.equal(raw.default_mode, "fast");
  assert.ok(raw.updated_at);
  assert.deepEqual(JSON.parse(await readFile(`${configPath}.bak`, "utf8")), original);

  const config = await getProviderConfig({ reload: true });
  assert.equal(config.baseUrl, "https://new.example/v1");
  assert.equal(config.defaultModelQuality, "quality-model");
  assert.equal(config.defaultModelFast, "fast-model");
  assert.equal(config.defaultMode, "fast");

  await saveProviderSettings({ default_mode: "quality" });
  const backup = JSON.parse(await readFile(`${configPath}.bak`, "utf8"));
  assert.equal(backup.default_mode, "fast", "only the most recent pre-write file is retained");
});

test("concurrent saves are serialized without losing fields or leaving lock/temp files", async () => {
  await writeRaw({ schema_version: 1, base_url: "https://example.test/v1" });
  await Promise.all([
    saveProviderSettings({ default_mode: "quality" }),
    saveProviderSettings({ default_model_fast: "fast-model" }),
    saveProviderSettings({ default_model_quality: "quality-model" }),
  ]);
  const raw = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(raw.default_mode, "quality");
  assert.equal(raw.default_model_fast, "fast-model");
  assert.equal(raw.default_model_quality, "quality-model");
  const config = await getProviderConfig({ reload: true });
  assert.equal(config.defaultMode, "quality");
  assert.equal(config.defaultModelFast, "fast-model");
  assert.equal(config.defaultModelQuality, "quality-model");
  const files = await readdir(root);
  assert.deepEqual(files.sort(), ["provider.json", "provider.json.bak"]);
});

test("independent processes serialize saves to the same provider file", { timeout: 15_000 }, async () => {
  await writeRaw({ schema_version: 1, base_url: "https://example.test/v1" });
  const moduleUrl = JSON.stringify(new URL("../src/config.mjs", import.meta.url).href);
  const startChild = (patch) => {
    const code = `
      import { saveProviderSettings } from ${moduleUrl};
      await new Promise((resolve) => { process.once("message", resolve); process.send("ready"); });
      await saveProviderSettings(${JSON.stringify(patch)});
      process.disconnect();
    `;
    const env = { ...process.env, IMAGEGEN_PROVIDER_CONFIG: configPath };
    delete env.IMAGEGEN_API_KEY;
    delete env.OPENAI_API_KEY;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    let readyResolve;
    const ready = new Promise((resolve) => { readyResolve = resolve; });
    child.once("message", (message) => { if (message === "ready") readyResolve(); });
    const done = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${stderr}`)));
    });
    return { child, ready, done };
  };
  const children = [
    startChild({ default_mode: "fast" }),
    startChild({ default_model_quality: "process-quality" }),
  ];
  await Promise.all(children.map(({ ready }) => ready));
  for (const { child } of children) child.send("start");
  await Promise.all(children.map(({ done }) => done));
  const raw = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(raw.default_mode, "fast");
  assert.equal(raw.default_model_quality, "process-quality");
  const files = await readdir(root);
  assert.deepEqual(files.sort(), ["provider.json", "provider.json.bak"]);
});

test("an invalid base URL is rejected without changing the file or creating a backup", async () => {
  const original = { schema_version: 1, base_url: "https://valid.example/v1" };
  await writeRaw(original);
  const before = await readFile(configPath, "utf8");
  await assert.rejects(
    () => saveProviderSettings({ base_url: "file:///etc/passwd" }),
    (error) => error.code === "BAD_BASE_URL",
  );
  assert.equal(await readFile(configPath, "utf8"), before);
  await assert.rejects(() => readFile(`${configPath}.bak`), { code: "ENOENT" });
});

test("clear_api_key removes both plaintext and DPAPI fields", async () => {
  process.env.IMAGEGEN_API_KEY = API_KEY;
  await writeRaw({ schema_version: 1, base_url: "https://example.test/v1", api_key: "plaintext", api_key_dpapi: "00" });
  await saveProviderSettings({ clear_api_key: true });
  const raw = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(Object.hasOwn(raw, "api_key"), false);
  assert.equal(Object.hasOwn(raw, "api_key_dpapi"), false);
});

test("environment overrides are reported and public descriptions never contain the key", async () => {
  await writeRaw({
    schema_version: 1,
    base_url: "https://file.example/v1",
    api_key: API_KEY,
    default_mode: "fast",
  });
  process.env.IMAGEGEN_BASE_URL = "https://env.example/v1";
  process.env.IMAGEGEN_STUDIO_DEFAULT_MODE = "quality";
  process.env.OPENAI_API_KEY = API_KEY;
  const config = await getProviderConfig({ reload: true });
  const description = describeProviderConfig(config);
  assert.equal(description.base_url, "https://env.example/v1");
  assert.equal(description.default_mode, "quality");
  assert.deepEqual(description.overridden.sort(), ["api_key", "base_url", "default_mode"]);
  assert.equal(description.api_key_status, "configured");
  assert.equal(description.api_key_source, "env");
  assert.equal(JSON.stringify(description).includes(API_KEY), false);
  assert.equal(JSON.stringify(description).includes("config-test-secret"), false);
});

test("Windows DPAPI encrypts through stdin and round-trips the exact key", { skip: process.platform !== "win32" }, async () => {
  const hex = await encryptWindowsDpapiHex(API_KEY);
  assert.match(hex, /^[0-9a-f]+$/);
  assert.equal(hex.includes(API_KEY), false);
  assert.equal(await decryptWindowsDpapiHex(hex), API_KEY);

  await writeRaw({ schema_version: 1, base_url: "https://example.test/v1" });
  await saveProviderSettings({ api_key: API_KEY });
  const raw = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(Object.hasOwn(raw, "api_key"), false);
  assert.equal(await decryptWindowsDpapiHex(raw.api_key_dpapi), API_KEY);
});
