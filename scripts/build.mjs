#!/usr/bin/env node
// Clean build: copy src/*.mjs and src/ui/*.html into dist/ so that
// `node dist/server.mjs` runs with zero external dependencies.
//
// Usage: node scripts/build.mjs
//
// Missing src/ui is not an error: the UI is built by a separate track, and the
// server serves a small fallback page until dist/ui/<view>.html exists.

import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = join(ROOT, "src");
const DIST_DIR = join(ROOT, "dist");
const UI_SRC_DIR = join(SRC_DIR, "ui");
const UI_DIST_DIR = join(DIST_DIR, "ui");

function log(message) {
  process.stdout.write(`[build] ${message}\n`);
}

async function listFiles(directory) {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function checkSyntax(path) {
  const result = spawnSync(process.execPath, ["--check", path], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    throw new Error(`Syntax check failed for ${path}${detail ? `\n${detail}` : ""}`);
  }
}

export async function build({ clean = true } = {}) {
  if (!existsSync(SRC_DIR)) throw new Error(`Source directory not found: ${SRC_DIR}`);
  if (clean) await rm(DIST_DIR, { recursive: true, force: true });
  await mkdir(DIST_DIR, { recursive: true });

  const sourceFiles = (await listFiles(SRC_DIR)).filter((name) => name.endsWith(".mjs"));
  if (sourceFiles.length === 0) throw new Error(`No .mjs modules found in ${SRC_DIR}`);

  for (const name of sourceFiles) {
    const from = join(SRC_DIR, name);
    const to = join(DIST_DIR, name);
    await copyFile(from, to);
    checkSyntax(to);
    log(`copied ${name}`);
  }

  const uiFiles = (await listFiles(UI_SRC_DIR)).filter((name) => name.endsWith(".html"));
  await mkdir(UI_DIST_DIR, { recursive: true });
  if (uiFiles.length === 0) {
    log("src/ui has no .html files yet; skipped UI copy (server will serve a fallback page).");
  } else {
    for (const name of uiFiles) {
      const from = join(UI_SRC_DIR, name);
      const to = join(UI_DIST_DIR, name);
      await copyFile(from, to);
      const info = await stat(to);
      if (info.size === 0) throw new Error(`Copied UI file is empty: ${to}`);
      log(`copied ui/${name} (${info.size} bytes)`);
    }
  }

  const serverPath = join(DIST_DIR, "server.mjs");
  if (!existsSync(serverPath)) throw new Error(`Build did not produce ${serverPath}`);
  checkSyntax(serverPath);

  log(`done: ${sourceFiles.length} module(s), ${uiFiles.length} UI file(s) -> ${DIST_DIR}`);
  log(`run with: node ${serverPath}`);
  return { distDir: DIST_DIR, modules: sourceFiles, uiFiles };
}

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

if (isMainModule()) {
  build().catch((error) => {
    process.stderr.write(`[build] failed: ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
