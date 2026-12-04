// Provider configuration, Windows DPAPI key handling and secret redaction.
//
// Contract (stable for the MCP server, the UI and the test suite):
//   getProviderConfig({ reload })        -> Promise<ProviderConfig>   (contains apiKey; never serialize)
//   loadProviderConfig({ configPath })   -> Promise<ProviderConfig>   (uncached loader)
//   getApiKey()                          -> Promise<string|null>
//   describeProviderConfig(cfg?)         -> public, redacted view
//   maskKeySource(cfg?)                  -> "dpapi" | "plaintext" | "env" | "missing"
//   redactSecrets(text, extraSecrets?)   -> string
//   decryptWindowsDpapiHex(hex, opts?)   -> Promise<string>
//   encryptWindowsDpapiHex(secret, opts?)-> Promise<string>
//   saveProviderSettings(patch)          -> Promise<{ baseUrlChanged, updated_at }>
//   providerConfigPath(env?)             -> string
//   resetConfigForTests()                -> void
//
// Environment overrides (empty strings are ignored; only maxConcurrency is
// wired by the plugin manifest, the rest may come from the user environment):
//   IMAGEGEN_PROVIDER_CONFIG        alternate provider.json path (tests)
//   IMAGEGEN_STUDIO_BASE_URL        legacy/system base URL override
//   IMAGEGEN_BASE_URL / ZCODE_IMAGEGEN_BASE_URL
//   IMAGEGEN_STUDIO_DEFAULT_MODE    legacy/system default mode override
//   IMAGEGEN_DEFAULT_MODE / IMAGEGEN_MODE
//   IMAGEGEN_STUDIO_MAX_CONCURRENCY plugin userConfig.maxConcurrency
//   IMAGEGEN_MAX_CONCURRENCY
//   IMAGEGEN_DEFAULT_MODEL / IMAGEGEN_MODEL
//   IMAGEGEN_API_KEY, OPENAI_API_KEY (take precedence over the stored key so a
//   mock provider never receives the real DPAPI secret)
//
// The plaintext key lives only in this process' memory. It is never written to
// disk, never logged, and never returned by describeProviderConfig().

import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const SERVER_USER_AGENT = "zcode-imagegen-studio/0.2.0";
export const DEFAULT_MAX_CONCURRENCY = 4;
export const MAX_CONCURRENCY_LIMIT = 4;
export const DEFAULT_TIMEOUT_MS = 600_000;
// Reserve time for persistence and the reply before the 600s MCP host timeout.
export const MAX_OPERATION_TIMEOUT_MS = 590_000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_CATALOG_TIMEOUT_MS = 15_000;
export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

const DPAPI_HEX_RE = /^[0-9a-fA-F]+$/;
const DEFAULT_BASE_URL = "";

export class ConfigError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "ConfigError";
    this.code = options.code || "CONFIG_ERROR";
  }
}

function envValue(env, names) {
  for (const name of names) {
    const value = env && env[name];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

function intFromEnv(env, names, fallback, min, max) {
  const raw = envValue(env, names);
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function boolFromEnv(env, names, fallback = false) {
  const raw = envValue(env, names).toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return fallback;
}

/** Path of the provider.json shared with the legacy imagegen CLI. */
export function providerConfigPath(env = process.env) {
  const override = envValue(env, ["IMAGEGEN_PROVIDER_CONFIG"]);
  if (override) return resolve(override);
  return join(homedir(), ".zcode", "private", "imagegen", "provider.json");
}

function normalizeBaseUrl(value, warnings) {
  let url = String(value || "").trim();
  if (!url) return DEFAULT_BASE_URL;
  url = url.replace(/\/+$/, "");
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      warnings.push(`base_url must start with https:// or http:// (got ${url})`);
      return url;
    }
    if (!parsed.hostname) {
      warnings.push(`base_url has no host (got ${url})`);
    }
    return url;
  } catch {
    warnings.push(`base_url is not a valid URL (got ${url})`);
    return url;
  }
}

function normalizeDefaultMode(value) {
  const mode = String(value || "").trim().toLowerCase();
  return mode === "fast" ? "fast" : "quality";
}

function envOverride(env, names) {
  for (const name of names) {
    const value = env && env[name];
    if (typeof value === "string" && value.trim() !== "") return { name, value: value.trim() };
  }
  return null;
}

function normalizeBaseUrlForSave(value) {
  const url = String(value || "").trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError("base_url must be a valid http:// or https:// URL.", { code: "BAD_BASE_URL" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError("base_url must start with http:// or https://.", { code: "BAD_BASE_URL" });
  }
  if (!parsed.hostname) throw new ConfigError("base_url must include a host.", { code: "BAD_BASE_URL" });
  return url;
}

/** Runs a child process and resolves with UTF-8 stdout; rejects on non-zero exit. */
function runChild(command, args, { timeoutMs, env = process.env } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      command,
      args,
      {
        timeout: Math.min(Math.max(Number(timeoutMs) || 20_000, 1_000), 120_000),
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
        env: { ...process.env, ...(env || {}) },
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || "").trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" | ");
          rejectPromise(
            new ConfigError(
              `${command} failed${detail ? `: ${detail}` : `: ${error.message}`}`,
              { cause: error, code: "CHILD_PROCESS_FAILED" },
            ),
          );
          return;
        }
        resolvePromise(String(stdout || ""));
      },
    );
  });
}

/** Pull a base64 payload out of possibly noisy PowerShell / Python stdout. */
function extractBase64(stdout) {
  const text = String(stdout || "").replace(/^\uFEFF/, "").trim();
  if (!text) return null;
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).reverse();
  for (const line of lines) {
    if (line.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(line)) return line;
  }
  const compact = text.replace(/\s+/g, "");
  if (compact.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return compact;
  return null;
}

/**
 * Decode DPAPI plaintext. PowerShell SecureStrings are UTF-16LE while our own
 * CryptProtectData writes are UTF-8, so both encodings must be attempted.
 */
export function decodeSecretBytes(raw) {
  if (!raw || raw.length === 0) throw new ConfigError("Decrypted API key is empty.", { code: "DPAPI_EMPTY" });
  for (const encoding of ["utf-8", "utf-16le"]) {
    let text;
    try {
      text = new TextDecoder(encoding, { fatal: true }).decode(raw);
    } catch {
      continue;
    }
    // A UTF-16LE buffer decoded as UTF-8 is full of NULs; reject that pass.
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) continue;
    text = text.replace(/^\uFEFF/, "").trim();
    if (!text) continue;
    if (Array.from(text).every((char) => char.charCodeAt(0) >= 33 && char.charCodeAt(0) <= 126)) {
      return text;
    }
  }
  throw new ConfigError(
    "Decrypted API key is not printable ASCII text; re-store it with `imagegen.py config set-key`.",
    { code: "DPAPI_NOT_PRINTABLE" },
  );
}

async function decryptWithPowerShell(hex, { timeoutMs, env } = {}) {
  const command = envValue(env || process.env, ["IMAGEGEN_POWERSHELL"]) || "powershell.exe";
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    `$hex='${hex}'`,
    "$bytes=[System.Runtime.Remoting.Metadata.W3cXsd2001.SoapHexBinary]::Parse($hex).Value",
    "$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($plain))",
  ].join("; ");
  const stdout = await runChild(command, ["-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs, env });
  const base64 = extractBase64(stdout);
  if (!base64) throw new ConfigError("PowerShell returned no base64 payload.", { code: "DPAPI_POWERSHELL_EMPTY" });
  return decodeSecretBytes(Buffer.from(base64, "base64"));
}

const PYTHON_UNPROTECT = `import base64, ctypes, sys
class B(ctypes.Structure):
    _fields_ = [("cbData", ctypes.c_uint32), ("pbData", ctypes.POINTER(ctypes.c_char))]
data = bytes.fromhex(sys.argv[1])
buf = ctypes.create_string_buffer(data, len(data))
in_blob = B(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
out_blob = B()
if not ctypes.windll.crypt32.CryptUnprotectData(ctypes.byref(in_blob), None, None, None, None, 0, ctypes.byref(out_blob)):
    sys.stderr.write("CryptUnprotectData failed")
    sys.exit(1)
try:
    sys.stdout.write(base64.b64encode(ctypes.string_at(out_blob.pbData, out_blob.cbData)).decode("ascii"))
finally:
    ctypes.windll.kernel32.LocalFree(out_blob.pbData)
`;

async function decryptWithPython(hex, { timeoutMs, env } = {}) {
  const explicit = envValue(env || process.env, ["IMAGEGEN_PYTHON"]);
  const candidates = explicit
    ? [{ command: explicit, prefix: [] }]
    : [{ command: "python", prefix: [] }, { command: "py", prefix: ["-3"] }];
  const failures = [];
  for (const candidate of candidates) {
    try {
      const stdout = await runChild(
        candidate.command,
        [...candidate.prefix, "-I", "-c", PYTHON_UNPROTECT, hex],
        { timeoutMs, env },
      );
      const base64 = extractBase64(stdout);
      if (!base64) throw new ConfigError("Python returned no base64 payload.", { code: "DPAPI_PYTHON_EMPTY" });
      return decodeSecretBytes(Buffer.from(base64, "base64"));
    } catch (error) {
      failures.push(`${candidate.command}: ${error.message}`);
    }
  }
  throw new ConfigError(`Python DPAPI fallback failed (${failures.join("; ")})`, { code: "DPAPI_PYTHON_FAILED" });
}

/**
 * Decrypt a hex-encoded CryptProtectData blob (CurrentUser scope).
 * PowerShell is tried first; Python -I ctypes is the fallback. The plaintext
 * key is returned to the caller and never logged by this function.
 */
export async function decryptWindowsDpapiHex(hex, { platform = process.platform, timeoutMs = 20_000, env = process.env } = {}) {
  const clean = String(hex || "").trim();
  if (!clean || clean.length % 2 !== 0 || !DPAPI_HEX_RE.test(clean)) {
    throw new ConfigError("api_key_dpapi is not a valid even-length hex string.", { code: "DPAPI_BAD_HEX" });
  }
  if (platform !== "win32") {
    throw new ConfigError(
      "provider.json stores a Windows DPAPI key; set IMAGEGEN_API_KEY on non-Windows hosts.",
      { code: "DPAPI_UNSUPPORTED_PLATFORM" },
    );
  }
  const failures = [];
  try {
    return await decryptWithPowerShell(clean, { timeoutMs, env });
  } catch (error) {
    failures.push(`powershell: ${error.message}`);
  }
  try {
    return await decryptWithPython(clean, { timeoutMs, env });
  } catch (error) {
    failures.push(`python: ${error.message}`);
  }
  throw new ConfigError(`DPAPI decryption failed (${failures.join("; ")})`, { code: "DPAPI_FAILED" });
}

/** Encrypt a provider key with Windows DPAPI without putting it in argv. */
export async function encryptWindowsDpapiHex(secret, { platform = process.platform, timeoutMs = 20_000, env = process.env } = {}) {
  const plaintext = String(secret ?? "");
  if (!plaintext) throw new ConfigError("api_key must be a non-empty string.", { code: "BAD_API_KEY" });
  if (platform !== "win32") {
    throw new ConfigError("Saving an encrypted API key requires Windows DPAPI.", { code: "DPAPI_UNSUPPORTED_PLATFORM" });
  }
  const command = envValue(env, ["IMAGEGEN_POWERSHELL"]) || "powershell.exe";
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false)",
    "$secret=[Console]::In.ReadToEnd()",
    "$bytes=[System.Text.Encoding]::UTF8.GetBytes($secret)",
    "$blob=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([BitConverter]::ToString($blob).Replace('-','').ToLowerInvariant())",
  ].join("; ");
  const hex = await new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      command,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        timeout: Math.min(Math.max(Number(timeoutMs) || 20_000, 1_000), 120_000),
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
        env: { ...process.env, ...(env || {}) },
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = redactSecrets(String(stderr || error.message || "").trim(), [plaintext]).slice(0, 500);
          rejectPromise(new ConfigError(`PowerShell DPAPI encryption failed${detail ? `: ${detail}` : "."}`, {
            cause: error,
            code: "DPAPI_ENCRYPT_FAILED",
          }));
          return;
        }
        resolvePromise(String(stdout || "").trim());
      },
    );
    child.stdin.on("error", () => { /* callback reports process failures */ });
    child.stdin.end(plaintext);
  });
  const clean = hex.replace(/^\uFEFF/, "").trim();
  if (!clean || clean.length % 2 !== 0 || !DPAPI_HEX_RE.test(clean)) {
    throw new ConfigError("PowerShell returned an invalid DPAPI payload.", { code: "DPAPI_ENCRYPT_BAD_HEX" });
  }
  try {
    const decrypted = await decryptWindowsDpapiHex(clean, { platform, env, timeoutMs });
    if (decrypted !== plaintext) throw new Error("DPAPI round-trip mismatch");
  } catch (error) {
    throw new ConfigError(`Encrypted API key failed its decryption self-check: ${redactSecrets(error.message, [plaintext])}`, {
      cause: error,
      code: "DPAPI_SELF_CHECK_FAILED",
    });
  }
  return clean;
}

function readConfigDefaults(raw, env, warnings) {
  const defaults = raw && typeof raw.defaults === "object" && raw.defaults ? { ...raw.defaults } : {};
  const envDefaults = {
    size: envValue(env, ["IMAGEGEN_DEFAULT_SIZE"]),
    gif_size: envValue(env, ["IMAGEGEN_DEFAULT_GIF_SIZE"]),
    quality: envValue(env, ["IMAGEGEN_DEFAULT_QUALITY"]),
    output_format: envValue(env, ["IMAGEGEN_DEFAULT_OUTPUT_FORMAT"]),
    background: envValue(env, ["IMAGEGEN_DEFAULT_BACKGROUND"]),
  };
  for (const [key, value] of Object.entries(envDefaults)) {
    if (value) defaults[key] = value;
  }
  if (!defaults.size) defaults.size = "1536x1536";
  if (!defaults.gif_size) defaults.gif_size = "512x768";
  if (!defaults.quality) defaults.quality = "auto";
  if (defaults.output_format) defaults.output_format = String(defaults.output_format).toLowerCase();
  if (defaults.output_format && !["png", "jpeg", "webp", "gif", "svg"].includes(defaults.output_format)) {
    warnings.push(`Ignoring unsupported defaults.output_format=${defaults.output_format}`);
    delete defaults.output_format;
  }
  return defaults;
}

/**
 * Load provider.json plus environment overrides. This is the uncached loader;
 * use getProviderConfig() in normal code so the DPAPI key is decrypted once.
 */
export async function loadProviderConfig({ configPath, env = process.env, platform = process.platform } = {}) {
  const path = configPath ? resolve(configPath) : providerConfigPath(env);
  const warnings = [];
  let exists = false;
  let raw = {};
  try {
    const text = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
    exists = true;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed;
      else warnings.push("provider.json does not contain a JSON object; ignoring it.");
    } catch (error) {
      warnings.push(redactSecrets(`provider.json could not be parsed: ${error.message.split(/\r?\n/)[0]}`));
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      warnings.push(redactSecrets(`provider.json could not be read: ${error.message.split(/\r?\n/)[0]}`));
    }
  }

  const baseUrlOverride = envOverride(env, [
    "IMAGEGEN_STUDIO_BASE_URL",
    "IMAGEGEN_BASE_URL",
    "ZCODE_IMAGEGEN_BASE_URL",
  ]);
  const baseUrl = normalizeBaseUrl(
    baseUrlOverride?.value || (typeof raw.base_url === "string" ? raw.base_url : ""),
    warnings,
  );
  const defaultModelOverride = envOverride(env, ["IMAGEGEN_DEFAULT_MODEL", "IMAGEGEN_MODEL"]);
  const defaultModel = defaultModelOverride?.value
    || (typeof raw.default_model === "string" ? raw.default_model.trim() : "");
  const defaultModelQuality = typeof raw.default_model_quality === "string" ? raw.default_model_quality.trim() : "";
  const defaultModelFast = typeof raw.default_model_fast === "string" ? raw.default_model_fast.trim() : "";
  const models = Array.isArray(raw.models)
    ? raw.models.map((item) => (typeof item === "string" ? item : item && item.id)).filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim())
    : [];
  const defaults = readConfigDefaults(raw, env, warnings);

  const apiKeyOverride = envOverride(env, ["IMAGEGEN_API_KEY", "OPENAI_API_KEY"]);
  const envKey = apiKeyOverride?.value || "";
  let apiKey = null;
  let apiKeySource = "missing";
  let decryptedAt = null;
  if (envKey) {
    apiKey = envKey;
    apiKeySource = "env";
  } else if (typeof raw.api_key === "string" && raw.api_key.trim()) {
    apiKey = raw.api_key.trim();
    apiKeySource = "plaintext";
  } else if (typeof raw.api_key_dpapi === "string" && raw.api_key_dpapi.trim()) {
    if (platform !== "win32") {
      warnings.push("provider.json holds a Windows DPAPI key; set IMAGEGEN_API_KEY on this platform.");
    } else {
      try {
        apiKey = await decryptWindowsDpapiHex(raw.api_key_dpapi, { platform, env, timeoutMs: 20_000 });
        apiKeySource = "dpapi";
        decryptedAt = new Date().toISOString();
      } catch (error) {
        warnings.push(`api_key_dpapi could not be decrypted: ${redactSecrets(error.message, [raw.api_key_dpapi])}`);
      }
    }
  }

  if (!apiKey) {
    warnings.push("No API key configured; save one in the gallery settings or set IMAGEGEN_API_KEY.");
  }
  if (!baseUrl) {
    warnings.push("No provider base_url configured; save one in the gallery settings or set IMAGEGEN_BASE_URL.");
  }
  if (boolFromEnv(env, ["NODE_USE_ENV_PROXY"], false)) {
    warnings.push(
      "NODE_USE_ENV_PROXY is enabled; upstream fetches may go through the system proxy. Unset it if the proxy is broken.",
    );
  }

  const modeOverride = envOverride(env, ["IMAGEGEN_STUDIO_DEFAULT_MODE", "IMAGEGEN_DEFAULT_MODE", "IMAGEGEN_MODE"]);
  const overridden = [
    ...(baseUrlOverride ? ["base_url"] : []),
    ...(apiKeyOverride ? ["api_key"] : []),
    ...(modeOverride ? ["default_mode"] : []),
  ];
  const overrideSources = {
    ...(baseUrlOverride ? { base_url: baseUrlOverride.name } : {}),
    ...(apiKeyOverride ? { api_key: apiKeyOverride.name } : {}),
    ...(modeOverride ? { default_mode: modeOverride.name } : {}),
  };
  const config = {
    configPath: path,
    exists,
    baseUrl,
    defaultModel,
    defaultModelQuality,
    defaultModelFast,
    models,
    defaults,
    apiKey,
    apiKeySource,
    apiKeyMasked: apiKey ? "sk-***" : null,
    defaultMode: normalizeDefaultMode(modeOverride?.value || raw.default_mode),
    overridden,
    overrideSources,
    maxConcurrency: intFromEnv(
      env,
      ["IMAGEGEN_STUDIO_MAX_CONCURRENCY", "IMAGEGEN_MAX_CONCURRENCY"],
      DEFAULT_MAX_CONCURRENCY,
      1,
      MAX_CONCURRENCY_LIMIT,
    ),
    timeoutMs: intFromEnv(env, ["IMAGEGEN_TIMEOUT_MS"], DEFAULT_TIMEOUT_MS, 1_000, 3_600_000),
    operationTimeoutMs: intFromEnv(env, ["IMAGEGEN_OPERATION_TIMEOUT_MS"], MAX_OPERATION_TIMEOUT_MS, 1_000, MAX_OPERATION_TIMEOUT_MS),
    downloadTimeoutMs: intFromEnv(env, ["IMAGEGEN_DOWNLOAD_TIMEOUT_MS"], DEFAULT_DOWNLOAD_TIMEOUT_MS, 1_000, 600_000),
    catalogTimeoutMs: intFromEnv(env, ["IMAGEGEN_CATALOG_TIMEOUT_MS"], DEFAULT_CATALOG_TIMEOUT_MS, 1_000, 120_000),
    maxDownloadBytes: MAX_DOWNLOAD_BYTES,
    debug: boolFromEnv(env, ["IMAGEGEN_DEBUG"], false),
    warnings,
    loadedAt: new Date().toISOString(),
    decryptedAt,
  };
  Object.freeze(config.models);
  Object.freeze(config.defaults);
  Object.freeze(config.warnings);
  Object.freeze(config.overridden);
  Object.freeze(config.overrideSources);
  return Object.freeze(config);
}

let cachedConfig = null;
let pendingConfig = null;
let configEpoch = 0;
let settingsSaveQueue = Promise.resolve();

/** Cached provider config; the DPAPI key is decrypted once per process. */
export async function getProviderConfig({ reload = false } = {}) {
  if (reload) {
    configEpoch += 1;
    cachedConfig = null;
    pendingConfig = null;
  }
  if (cachedConfig) return cachedConfig;
  if (!pendingConfig) {
    const epoch = configEpoch;
    pendingConfig = loadProviderConfig()
      .then((config) => {
        if (epoch === configEpoch) cachedConfig = config;
        return config;
      })
      .finally(() => {
        if (epoch === configEpoch) pendingConfig = null;
      });
  }
  return pendingConfig;
}

/** Convenience accessor used by the HTTP client and catalog. */
export async function getApiKey() {
  const config = await getProviderConfig();
  return config.apiKey;
}

/** Kick off DPAPI decryption without blocking the MCP handshake. */
export function primeProviderConfig() {
  const promise = getProviderConfig().catch(() => null);
  return promise;
}

/** Public, redacted view safe for tool results and logs. */
export function describeProviderConfig(config = cachedConfig) {
  if (!config) {
    return {
      config_path: providerConfigPath(),
      loaded: false,
      base_url: "",
      default_model: "",
      default_model_quality: "",
      default_model_fast: "",
      default_mode: "quality",
      models: [],
      model_count: 0,
      defaults: {},
      api_key: null,
      api_key_status: "missing",
      api_key_source: "missing",
      overridden: [],
      override_sources: {},
      warnings: ["Provider config has not been loaded yet."],
    };
  }
  return {
    config_path: config.configPath,
    exists: config.exists,
    base_url: config.baseUrl,
    default_model: config.defaultModel,
    default_model_quality: config.defaultModelQuality,
    default_model_fast: config.defaultModelFast,
    models: config.models.slice(),
    model_count: config.models.length,
    defaults: { ...config.defaults },
    default_mode: config.defaultMode,
    max_concurrency: config.maxConcurrency,
    api_key: config.apiKey ? "***" : null,
    api_key_status: config.apiKey ? "configured" : "missing",
    api_key_source: config.apiKeySource,
    overridden: config.overridden.slice(),
    override_sources: { ...config.overrideSources },
    warnings: config.warnings.slice(),
    loaded_at: config.loadedAt,
  };
}

/** Returns just the key source label, e.g. "dpapi". */
export function maskKeySource(config = cachedConfig) {
  return config ? config.apiKeySource : "missing";
}

/**
 * Remove API keys and bearer tokens from any text before it reaches a log,
 * a tool result or an error message. Accepts extra secrets (e.g. a DPAPI hex)
 * that must be scrubbed as well.
 */
export function redactSecrets(text, extraSecrets = []) {
  let output = String(text ?? "");
  const secrets = [];
  if (cachedConfig && cachedConfig.apiKey) secrets.push(cachedConfig.apiKey);
  for (const extra of extraSecrets) {
    if (typeof extra === "string" && extra.length > 0) secrets.push(extra);
  }
  for (const secret of secrets) {
    if (!secret) continue;
    output = output.split(secret).join("***");
  }
  output = output.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "sk-***");
  output = output.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***");
  output = output.replace(/\b[0-9a-fA-F]{128,}\b/g, "<hex-redacted>");
  return output;
}

async function acquireSettingsLock(path) {
  const lockPath = `${path}.lock`;
  const started = Date.now();
  for (;;) {
    try {
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }), {
        encoding: "utf8",
        flag: "wx",
      });
      return lockPath;
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw new ConfigError(`Cannot lock provider.json: ${redactSecrets(error.message)}`, { code: "CONFIG_LOCK", cause: error });
      }
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > 30_000) {
          await unlink(lockPath);
          continue;
        }
      } catch (lockError) {
        if (lockError.code === "ENOENT") continue;
        throw new ConfigError(`Cannot inspect provider.json lock: ${redactSecrets(lockError.message)}`, {
          code: "CONFIG_LOCK",
          cause: lockError,
        });
      }
      if (Date.now() - started > 15_000) {
        throw new ConfigError("Timed out waiting for another provider settings save.", { code: "CONFIG_LOCK_TIMEOUT" });
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
  }
}

async function releaseSettingsLock(lockPath) {
  if (!lockPath) return;
  try { await unlink(lockPath); } catch { /* best effort */ }
}

/** Atomically persist gallery settings, keeping one backup of the old file. */
export function saveProviderSettings(patch = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return Promise.reject(new ConfigError("Provider settings must be an object.", { code: "BAD_SETTINGS" }));
  }
  const run = () => persistProviderSettings(patch);
  const result = settingsSaveQueue.then(run, run);
  settingsSaveQueue = result.catch(() => {});
  return result;
}

async function persistProviderSettings(patch) {
  const path = providerConfigPath();
  await mkdir(dirname(path), { recursive: true });
  const lockPath = await acquireSettingsLock(path);
  try {
    return await persistProviderSettingsLocked(path, patch);
  } finally {
    await releaseSettingsLock(lockPath);
  }
}

async function persistProviderSettingsLocked(path, patch) {
  const before = await getProviderConfig().catch(() => null);
  let raw = {};
  let originalText = null;
  try {
    originalText = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
    const parsed = JSON.parse(originalText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a JSON object");
    raw = parsed;
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw new ConfigError(`provider.json could not be parsed: ${redactSecrets(error.message)}`, {
        code: "CONFIG_PARSE",
        cause: error,
      });
    }
  }
  if (!raw.schema_version) raw.schema_version = 1;

  if (Object.prototype.hasOwnProperty.call(patch, "base_url")) {
    raw.base_url = normalizeBaseUrlForSave(patch.base_url);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "default_mode")) {
    const mode = String(patch.default_mode || "").trim().toLowerCase();
    if (mode !== "fast" && mode !== "quality") {
      throw new ConfigError("default_mode must be fast or quality.", { code: "BAD_DEFAULT_MODE" });
    }
    raw.default_mode = mode;
  }
  for (const [key, field] of [["default_model_quality", "default_model_quality"], ["default_model_fast", "default_model_fast"]]) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    if (typeof patch[key] !== "string") {
      throw new ConfigError(`${key} must be a string.`, { code: "BAD_DEFAULT_MODEL" });
    }
    const value = patch[key].trim();
    if (value) raw[field] = value;
    else delete raw[field];
  }

  const clearKey = patch.clear_api_key === true;
  const hasKey = Object.prototype.hasOwnProperty.call(patch, "api_key") && patch.api_key !== undefined && patch.api_key !== null && patch.api_key !== "";
  if (clearKey && hasKey) {
    throw new ConfigError("api_key and clear_api_key are mutually exclusive.", { code: "BAD_API_KEY" });
  }
  if (hasKey) {
    if (typeof patch.api_key !== "string" || !patch.api_key.trim()) {
      throw new ConfigError("api_key must be a non-empty string.", { code: "BAD_API_KEY" });
    }
    raw.api_key_dpapi = await encryptWindowsDpapiHex(patch.api_key.trim());
    delete raw.api_key;
  } else if (clearKey) {
    delete raw.api_key_dpapi;
    delete raw.api_key;
  }

  raw.updated_at = new Date().toISOString();
  await mkdir(dirname(path), { recursive: true });
  if (originalText !== null) await copyFile(path, `${path}.bak`);
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tempPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
    await rename(tempPath, path);
  } catch (error) {
    try { await unlink(tempPath); } catch { /* best effort */ }
    throw new ConfigError(`provider.json could not be written: ${redactSecrets(error.message, hasKey ? [patch.api_key] : [])}`, {
      code: "CONFIG_WRITE",
      cause: error,
    });
  }
  const after = await getProviderConfig({ reload: true });
  return {
    baseUrlChanged: Boolean(before && before.baseUrl !== after.baseUrl),
    updated_at: raw.updated_at,
  };
}

/** Test helper: forget the cached config (does not touch provider.json). */
export function resetConfigForTests() {
  configEpoch += 1;
  cachedConfig = null;
  pendingConfig = null;
}
