// Manifest / marketplace / SKILL.md consistency plus SessionStart hook output.
//
// These tests read the plugin exactly as shipped (no build step) and execute the
// real hooks/run-hook.cmd wrapper, asserting the hook contract: pure-ASCII JSON
// with hookSpecificOutput.additionalContext and a zero exit code on every path.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/* -------------------------------------------------------------------------- */
/* Paths                                                                      */
/* -------------------------------------------------------------------------- */

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(TESTS_DIR, "..");
const PLUGIN_NAME = "imagegen-studio";
const MARKETPLACE_NAME = "local-imagegen-market";

const PLUGIN_MANIFEST_PATH = join(PLUGIN_ROOT, ".zcode-plugin", "plugin.json");
const PARENT_MARKETPLACE_PATH = join(PLUGIN_ROOT, "..", "marketplace.json");
const MARKETPLACE_PATH = existsSync(PARENT_MARKETPLACE_PATH)
  ? PARENT_MARKETPLACE_PATH
  : join(PLUGIN_ROOT, "marketplace.json");
const HOOKS_CONFIG_PATH = join(PLUGIN_ROOT, "hooks", "hooks.json");
const SKILL_PATH = join(PLUGIN_ROOT, "skills", PLUGIN_NAME, "SKILL.md");
const RUN_HOOK_PATH = join(PLUGIN_ROOT, "hooks", "run-hook.cmd");
const RULES_SCRIPT_PATH = join(PLUGIN_ROOT, "hooks", "imagegen-rules");

const CARD_URI = "ui://imagegen-studio/card.html";
const GALLERY_URI = "ui://imagegen-studio/gallery.html";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

async function readJson(path) {
  assert.ok(existsSync(path), `expected file to exist: ${path}`);
  const text = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
  try {
    return JSON.parse(text);
  } catch (error) {
    assert.fail(`${path} is not valid JSON: ${error.message}`);
  }
}

async function assertFile(path, label) {
  assert.ok(existsSync(path), `${label} is missing: ${path}`);
  const info = await stat(path);
  assert.ok(info.isFile(), `${label} is not a file: ${path}`);
}

async function assertDirectory(path, label) {
  assert.ok(existsSync(path), `${label} directory is missing: ${path}`);
  const info = await stat(path);
  assert.ok(info.isDirectory(), `${label} is not a directory: ${path}`);
}

function expandPluginRoot(value) {
  return String(value).replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN_ROOT);
}

/** Expand a ui://<server>/<file> URI to its built artifact under dist/ui. */
function uiResourcePath(uri) {
  const match = /^ui:\/\/[^/]+\/(.+)$/.exec(uri);
  assert.ok(match, `not a ui:// resource URI: ${uri}`);
  return join(PLUGIN_ROOT, "dist", "ui", match[1]);
}

function parseFrontmatter(text) {
  assert.ok(!text.startsWith("\uFEFF"), "SKILL.md must not start with a UTF-8 BOM");
  const lines = text.split(/\r?\n/);
  assert.equal(lines[0].trim(), "---", "SKILL.md must start with a --- frontmatter fence");
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  assert.ok(end > 0, "SKILL.md frontmatter is not closed with ---");
  const meta = {};
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue;
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    assert.ok(match, `invalid SKILL.md frontmatter line: ${JSON.stringify(line)}`);
    meta[match[1]] = match[2];
  }
  return { meta, body: lines.slice(end + 1).join("\n") };
}

function runHook(args) {
  const env = {
    ...process.env,
    CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT,
    ZCODE_PLUGIN_ROOT: PLUGIN_ROOT,
  };
  if (process.platform === "win32") {
    return spawnSync("cmd.exe", ["/c", RUN_HOOK_PATH, ...args], {
      encoding: "utf8",
      env,
      timeout: 20_000,
      windowsHide: true,
    });
  }
  return spawnSync("sh", [RUN_HOOK_PATH, ...args], {
    encoding: "utf8",
    env,
    timeout: 20_000,
  });
}

/* -------------------------------------------------------------------------- */
/* plugin.json + marketplace.json                                             */
/* -------------------------------------------------------------------------- */

test("plugin.json matches marketplace.json on identity and local source", async () => {
  const plugin = await readJson(PLUGIN_MANIFEST_PATH);
  const marketplace = await readJson(MARKETPLACE_PATH);

  assert.equal(plugin.name, PLUGIN_NAME);
  assert.equal(basename(PLUGIN_ROOT), PLUGIN_NAME, "plugin directory name must match the manifest name");
  assert.match(plugin.version, /^\d+\.\d+\.\d+$/, "plugin version must be semver");
  assert.equal(typeof plugin.description, "string");
  assert.ok(plugin.description.length > 20, "plugin description must be meaningful");
  assert.equal(plugin.description_i18n.en.length > 20, true);
  assert.equal(plugin.description_i18n["zh-CN"].length > 20, true);
  assert.equal(plugin.author.name, "ImageGen Studio contributors");

  assert.equal(marketplace.name, MARKETPLACE_NAME);
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length >= 1);
  const entry = marketplace.plugins.find((item) => item.name === PLUGIN_NAME);
  assert.ok(entry, "marketplace must list the imagegen-studio plugin");

  assert.equal(plugin.version, "0.2.8");
  assert.equal(entry.version, "0.2.8", "marketplace version must equal plugin.json version");
  assert.equal(entry.version, plugin.version, "marketplace version must equal plugin.json version");
  assert.equal(entry.source, MARKETPLACE_PATH === PARENT_MARKETPLACE_PATH ? `./${PLUGIN_NAME}` : "./");
  assert.equal(resolve(dirname(MARKETPLACE_PATH), entry.source), PLUGIN_ROOT);
  assert.ok(!isAbsolute(entry.source), "marketplace source must stay relative");
  assert.equal(entry.category, "productivity");
  assert.ok(entry.displayName && entry.displayName.length > 0);
  assert.ok(entry.displayName_i18n["zh-CN"].length > 0);
  assert.ok(entry.description.length > 40);
  assert.ok(entry.description_i18n["zh-CN"].length > 20);

  // No stray copy of the plugin identity inside the marketplace.
  assert.equal(new Set(marketplace.plugins.map((item) => item.name)).size, marketplace.plugins.length);
});

test("every relative path declared by the manifests exists on disk", async () => {
  const plugin = await readJson(PLUGIN_MANIFEST_PATH);
  const hooks = await readJson(HOOKS_CONFIG_PATH);

  // Skills
  assert.equal(plugin.skills, "skills");
  await assertDirectory(join(PLUGIN_ROOT, plugin.skills), "skills");
  await assertFile(SKILL_PATH, "imagegen-studio SKILL.md");

  // Hooks config
  assert.equal(plugin.hooks, "hooks/hooks.json");
  await assertFile(join(PLUGIN_ROOT, plugin.hooks), "hooks configuration");

  // MCP server definition
  const server = plugin.mcpServers[PLUGIN_NAME];
  assert.ok(server, `mcpServers["${PLUGIN_NAME}"] must exist`);
  assert.equal(server.type, "stdio");
  assert.equal(server.command, "node");
  assert.ok(Array.isArray(server.args) && server.args.length === 1);
  assert.ok(server.args[0].startsWith("${CLAUDE_PLUGIN_ROOT}/"), "server args must be plugin-root relative");
  const serverPath = expandPluginRoot(server.args[0]);
  assert.equal(resolve(serverPath), resolve(join(PLUGIN_ROOT, "dist", "server.mjs")));
  await assertFile(serverPath, "built MCP server entry");
  assert.equal(server.cwd, "${ZCODE_PROJECT_DIR}");
  assert.equal(server.timeoutMs, 600_000);

  // Environment wiring and matching userConfig entries
  assert.equal(server.env.ZCODE_WORKSPACE_ROOT, "${ZCODE_PROJECT_DIR}");
  assert.equal(server.env.ZCODE_PLUGIN_DATA, "${ZCODE_PLUGIN_DATA}");
  const userConfigKeys = Object.keys(plugin.userConfig);
  for (const [envKey, template] of Object.entries(server.env)) {
    const match = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(template);
    if (!match) continue;
    assert.ok(
      userConfigKeys.includes(match[1]),
      `${envKey} references user_config.${match[1]} which is not declared in userConfig`,
    );
  }
  assert.deepEqual(userConfigKeys.sort(), ["maxConcurrency"]);
  assert.equal(server.env.IMAGEGEN_STUDIO_BASE_URL, undefined);
  assert.equal(server.env.IMAGEGEN_STUDIO_DEFAULT_MODE, undefined);
  for (const key of userConfigKeys) {
    assert.equal(typeof plugin.userConfig[key].type, "string");
    assert.equal(typeof plugin.userConfig[key].default, "string");
    assert.ok(plugin.userConfig[key].title.length > 0);
    assert.ok(plugin.userConfig[key].description.length > 0);
  }

  // Sidebar gallery surface
  assert.ok(Array.isArray(plugin.ui.surfaces) && plugin.ui.surfaces.length === 1);
  const surface = plugin.ui.surfaces[0];
  assert.equal(surface.id, PLUGIN_NAME);
  assert.equal(surface.server, PLUGIN_NAME);
  assert.equal(surface.icon, "image");
  assert.equal(surface.resourceUri, GALLERY_URI);
  assert.equal(surface.availability, "session");
  assert.ok(surface.title["zh-CN"].length > 0);
  assert.ok(surface.title["en-US"].length > 0);
  await assertFile(uiResourcePath(surface.resourceUri), "gallery UI bundle");
  await assertFile(uiResourcePath(CARD_URI), "inline card UI bundle");

  // Hook command points at real files and never blocks the session.
  const sessionStart = hooks.hooks.SessionStart;
  assert.ok(Array.isArray(sessionStart) && sessionStart.length >= 1);
  const handler = sessionStart[0].hooks[0];
  assert.equal(handler.type, "command");
  assert.equal(handler.onError, "allow");
  assert.ok(handler.timeoutMs > 0 && handler.timeoutMs <= 10_000);
  assert.match(handler.command, /run-hook\.cmd/);
  assert.match(handler.command, /imagegen-rules/);
  assert.ok(handler.command.includes("${CLAUDE_PLUGIN_ROOT}"), "hook commands must stay plugin-root relative");
  await assertFile(RUN_HOOK_PATH, "hook wrapper");
  await assertFile(RULES_SCRIPT_PATH, "imagegen-rules hook script");
  const rulesText = await readFile(RULES_SCRIPT_PATH, "utf8");
  assert.ok(rulesText.startsWith("#!/bin/sh"), "imagegen-rules must be a POSIX sh script");
  assert.match(rulesText, /exit 0/, "imagegen-rules must always exit 0");

  const wrapperText = await readFile(RUN_HOOK_PATH, "utf8");
  assert.match(wrapperText, /@echo off/, "run-hook.cmd must carry the cmd.exe branch");
  assert.match(wrapperText, /CMDBLOCK/, "run-hook.cmd must carry the POSIX heredoc guard");
});

test("SKILL.md frontmatter is complete and matches the plugin identity", async () => {
  const plugin = await readJson(PLUGIN_MANIFEST_PATH);
  const text = await readFile(SKILL_PATH, "utf8");
  const { meta, body } = parseFrontmatter(text);

  assert.deepEqual(Object.keys(meta).sort(), ["description", "name"]);
  assert.equal(meta.name, plugin.name);
  assert.equal(meta.name, PLUGIN_NAME);
  assert.ok(meta.description.length > 80, "skill description must be substantial enough to trigger");
  assert.ok(meta.description.length <= 2048, "skill description should stay within the host limit");
  for (const tool of ["generate_image", "generate_gif", "edit_image", "wait_images", "open_gallery"]) {
    assert.ok(meta.description.includes(tool), `skill description must mention ${tool}`);
  }
  assert.match(meta.description, /禁止手写/);

  assert.ok(body.trim().length > 500, "skill body must contain the routing guidance");
  for (const heading of ["# imagegen-studio 使用规范", "## 1. 工具选型路由表", "## 2. 档位（mode）", "## 4. GIF 动图的写法", "## 6. 多轮改图的硬性约束"]) {
    assert.ok(body.includes(heading), `skill body is missing section ${heading}`);
  }
  assert.match(body, /mask.*markup|markup.*mask/s);
  assert.match(body, /无法|严禁/);
  assert.match(body, /两步调用/);
  assert.match(body, /wait_images/);
  assert.match(body, /不要自己轮询/);
});

/* -------------------------------------------------------------------------- */
/* SessionStart hook execution                                                */
/* -------------------------------------------------------------------------- */

test("run-hook.cmd imagegen-rules emits valid SessionStart JSON with additionalContext", () => {
  const result = runHook(["imagegen-rules"]);
  assert.equal(result.error, undefined, `hook wrapper failed to start: ${result.error && result.error.message}`);
  assert.equal(result.status, 0, `hook wrapper must exit 0, stderr: ${result.stderr}`);
  assert.equal(result.stderr, "");

  const stdout = result.stdout;
  assert.ok(stdout.trim().length > 0, "hook must emit its JSON payload");
  assert.ok(Buffer.byteLength(stdout.trim(), "utf8") < 1024, "hook prefix must stay small for prompt-cache stability");

  // Pure ASCII on stdout: the script escapes Chinese as \uXXXX so any console code page works.
  assert.ok(
    Buffer.from(stdout, "utf8").every((byte) => byte < 0x80),
    "hook stdout must be pure ASCII (JSON \\uXXXX escapes)",
  );

  const payload = JSON.parse(stdout.trim());
  assert.deepEqual(Object.keys(payload), ["hookSpecificOutput"]);
  const hookOutput = payload.hookSpecificOutput;
  assert.equal(hookOutput.hookEventName, "SessionStart");
  assert.equal(typeof hookOutput.additionalContext, "string");
  assert.ok(hookOutput.additionalContext.length > 0);
  assert.ok(Buffer.byteLength(hookOutput.additionalContext, "utf8") <= 256);
  assert.match(hookOutput.additionalContext, /imagegen-studio/);
  assert.match(hookOutput.additionalContext, /skill/);
  assert.match(hookOutput.additionalContext, /生图/);
  assert.match(hookOutput.additionalContext, /GIF/);
  assert.match(hookOutput.additionalContext, /禁止手写/);

  // The emitted context is byte-identical on every run (fixed prefix, prompt cache safe).
  const second = runHook(["imagegen-rules"]);
  assert.equal(second.status, 0);
  assert.equal(second.stdout, stdout);
});

test("run-hook.cmd exits 0 without output when it cannot resolve a script", () => {
  const noArgs = runHook([]);
  assert.equal(noArgs.status, 0, "a missing script argument must never block session start");
  assert.equal(noArgs.stdout.trim(), "");

  const unknown = runHook(["this-script-does-not-exist"]);
  assert.equal(unknown.status, 0, "an unknown hook script must never block session start");
  assert.equal(unknown.stdout.trim(), "");
});
