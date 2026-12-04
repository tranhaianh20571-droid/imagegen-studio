import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

// Exercise the shipped scripts without opening a Desktop tab or using a provider.
async function widget(name, exports) {
  const html = await readFile(new URL(`../dist/ui/${name}.html`, import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const entry = "  connect();\n})();";
  assert.ok(script.replaceAll("\r\n", "\n").includes(entry));
  const nodes = new Map();
  const document = { addEventListener() {}, getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, { addEventListener() {} });
    return nodes.get(id);
  }};
  const revoked = [];
  const sandbox = { window: { addEventListener() {} }, document, URL: { revokeObjectURL(url) { revoked.push(url); } } };
  vm.runInNewContext(script.replaceAll("\r\n", "\n").replace(entry,
    `  globalThis.widget = { ${exports} };\n})();`), sandbox, { filename: `${name}.html` });
  return { api: sandbox.widget, revoked, nodes };
}

const asset = (id) => ({ id, path: `C:/fixture/${id}.png`, uri: `ui://imagegen-studio/asset/${id}` });

test("inline card uses widget metadata before truncated model content", async () => {
  const { api } = await widget("card", "resultCandidates, extractAssets, resultSummary");
  const assets = [asset("first"), asset("second"), asset("third"), asset("fourth")];
  const candidates = api.resultCandidates({
    _meta: { "imagegen-studio": { assets, count: 4, failed_variants: 1, partial: true, error_preview: "fixture error" } },
    structuredContent: { assets: assets.slice(0, 2), omitted_assets: 2 },
  });
  const visible = api.extractAssets(candidates);
  assert.deepEqual(Array.from(visible, ({ path }) => path), assets.map(({ path }) => path));
  const summary = api.resultSummary(candidates, visible, false);
  assert.equal(summary.count, 4);
  assert.equal(summary.failed, 1);
  assert.equal(summary.preview, "fixture error");
});

test("inline card supports legacy tool text and marks paths for hydration on overflow", async () => {
  const { api } = await widget("card", "resultCandidates, extractAssets, resultSummary");
  const legacy = asset("legacy");
  const legacyCandidates = api.resultCandidates({ content: [{ type: "text", text: JSON.stringify({ assets: [legacy] }) }] });
  assert.equal(api.extractAssets(legacyCandidates)[0].path, legacy.path);
  const compact = api.resultCandidates({ toolResult: { _meta: { "imagegen-studio": {
    assets: [{ id: legacy.id, uri: legacy.uri }], count: 1, assets_need_paths: true,
  } } } });
  const visible = api.extractAssets(compact);
  assert.equal(visible[0].path, "");
  assert.equal(visible[0].resourceUri, legacy.uri);
  assert.equal(api.resultSummary(compact, visible, false).needsPaths, true);
});

test("gallery evicts idle previews without clearing visible or selected assets", async () => {
  const { api, revoked } = await widget("gallery", "G, trimCache, assetKey");
  const add = (id, bytes, visible = false) => {
    const item = { ...asset(id), _visible: visible, _blob: { size: bytes }, _url: `blob:${id}` };
    api.G.byKey.set(api.assetKey(item), item);
    api.G.cache.set(item, bytes);
    api.G.cacheBytes += bytes;
    return item;
  };
  const mib = 1024 * 1024;
  const visible = add("visible", 40 * mib, true);
  const selected = add("selected", 40 * mib);
  api.G.selected.push(api.assetKey(selected));
  const oldest = add("oldest", 36 * mib);
  const recent = add("recent", 36 * mib);
  api.trimCache();
  assert.equal(oldest._url, "");
  assert.deepEqual(revoked, ["blob:oldest"]);
  for (const item of [visible, selected, recent]) assert.ok(api.G.cache.has(item));
  assert.equal(api.G.cacheBytes, 116 * mib);
});

test("inline preview keeps a snapshot-safe data URL after blob cleanup", async () => {
  const { api } = await widget("card", "previewSource");
  const asset = {
    _previewUrl: "data:image/png;base64,iVBORw0KGgo=",
    _url: "blob:expired-preview",
  };
  assert.equal(api.previewSource(asset), "data:image/png;base64,iVBORw0KGgo=");
  asset._url = "";
  assert.equal(api.previewSource(asset), "data:image/png;base64,iVBORw0KGgo=");
});

test("inline card recognizes jobs from widget metadata and structured content", async () => {
  const { api } = await widget("card", "jobFromResult");
  const fromMeta = api.jobFromResult({
    _meta: { "imagegen-studio": {
      job_id: "job_meta", kind: "generate", count: 3, prompt: "three cats", use_prompt_title: true, size: "1536x1024",
    } },
  });
  assert.equal(fromMeta.id, "job_meta");
  assert.equal(fromMeta.kind, "generate");
  assert.equal(fromMeta.count, 3);
  assert.equal(fromMeta.prompt, "three cats");
  assert.equal(fromMeta.usePromptTitle, true);
  assert.equal(fromMeta.size, "1536x1024");

  const fromStructured = api.jobFromResult({
    structuredContent: { job_id: "job_structured", kind: "gif", count: 1 },
  });
  assert.equal(fromStructured.id, "job_structured");
  assert.equal(fromStructured.kind, "gif");
  assert.equal(fromStructured.count, 1);
  assert.equal(fromStructured.usePromptTitle, false);
  assert.equal(api.jobFromResult({ content: [{ type: "text", text: JSON.stringify({ assets: [asset("legacy")] }) }] }), null);
});

test("inline card uses prompt titles only for prompts jobs and preserves legacy titles", async () => {
  const { api, nodes } = await widget("card", "S, updateCardTitle");
  api.S.job = { prompt: "中国美女三种造型", usePromptTitle: true, status: "running" };
  api.updateCardTitle();
  assert.equal(nodes.get("hdTitle").textContent, "中国美女三种造型");
  assert.equal(nodes.get("hdTitle").title, "中国美女三种造型");
  api.S.job.status = "done";
  api.updateCardTitle();
  assert.equal(nodes.get("hdTitle").textContent, "中国美女三种造型");

  api.S.job = { prompt: "普通生图提示词", usePromptTitle: false, status: "running" };
  api.updateCardTitle();
  assert.equal(nodes.get("hdTitle").textContent, "生图结果");
  api.S.job.status = "done";
  api.updateCardTitle();
  assert.equal(nodes.get("hdTitle").textContent, "生图结果");

  api.S.job = null;
  api.S.prompt = "旧版生成提示词";
  api.updateCardTitle();
  assert.equal(nodes.get("hdTitle").textContent, "生图结果");
});

test("inline card diffSlots ignores preview runtime fields and returns only changed slots", async () => {
  const { api } = await widget("card", "diffSlots");
  const previous = [
    { status: "pending" },
    { status: "done", asset: { id: "ready", path: "C:/fixture/ready.png", _status: "loading", _url: "" } },
    { status: "failed", error: "first failure" },
  ];
  const next = [
    { status: "done", asset: { id: "ready", path: "C:/fixture/ready.png", _status: "ready", _url: "blob:ready" } },
    { status: "done", asset: { id: "ready", path: "C:/fixture/ready.png", _status: "ready", _url: "blob:ready" } },
    { status: "failed", error: "updated failure" },
  ];
  const changed = api.diffSlots(previous, next);
  assert.deepEqual(Array.from(changed, ({ index }) => index), [0, 2]);
  assert.equal(changed[0].next.status, "done");
  assert.equal(changed[1].next.error, "updated failure");
});

test("gallery settingsPatch omits empty keys and unchanged or overridden fields", async () => {
  const { api } = await widget("gallery", "settingsPatch");
  const original = {
    base_url: "https://provider.example/v1",
    default_model_quality: "quality-model",
    default_model_fast: "",
    default_mode: "quality",
  };
  const unchanged = api.settingsPatch({
    base_url: original.base_url,
    api_key: "   ",
    default_model_quality: original.default_model_quality,
    default_model_fast: "",
    default_mode: original.default_mode,
  }, original);
  assert.deepEqual(JSON.parse(JSON.stringify(unchanged)), {});

  const changed = api.settingsPatch({
    base_url: " https://other.example/v1 ",
    api_key: " sk-test-key ",
    default_model_quality: "",
    default_model_fast: "fast-model",
    default_mode: "quality",
  }, original);
  assert.deepEqual(JSON.parse(JSON.stringify(changed)), {
    base_url: "https://other.example/v1",
    api_key: "sk-test-key",
    default_model_quality: "",
    default_model_fast: "fast-model",
  });

  const overridden = api.settingsPatch({
    base_url: "https://ignored.example/v1",
    default_mode: "fast",
  }, { ...original, overridden: ["base_url", "default_mode"] });
  assert.deepEqual(JSON.parse(JSON.stringify(overridden)), {});
});

test("gallery masks configured API keys with a dot placeholder", async () => {
  const { api } = await widget("gallery", "apiKeyPlaceholder");
  assert.equal(api.apiKeyPlaceholder({ api_key_status: "configured" }), "••••••••");
  assert.equal(api.apiKeyPlaceholder({ api_key_status: "missing" }), "留空表示不修改");
  assert.equal(api.apiKeyPlaceholder(null), "留空表示不修改");
});

test("gallery dropdown options use theme-aware colors", async () => {
  const html = await readFile(new URL("../dist/ui/gallery.html", import.meta.url), "utf8");
  assert.match(html, /:root\[data-theme="dark"\] \.field select\{color-scheme:dark\}/);
  assert.match(html, /\.field select option,\.field select optgroup\{[\s\S]*?background:var\(--ig-panel\);color:var\(--ig-fg\);/);
});

test("gallery refresh target keeps expanded pages and makes room for new assets", async () => {
  const { api } = await widget("gallery", "refreshPageTarget");
  const previous = Array.from({ length: 500 }, (_, index) => asset(`img_${index}`));
  const firstPage = { list: previous.slice(0, 200), total: 1000 };
  assert.equal(api.refreshPageTarget(firstPage, previous, 1000), 500);
  assert.equal(api.refreshPageTarget(firstPage, [], 0), 200);

  const withNew = { list: [asset("img_new"), ...previous.slice(0, 199)], total: 1001 };
  assert.equal(api.refreshPageTarget(withNew, previous, 1000), 501);

  const replaced = { list: [asset("img_new"), ...previous.slice(0, 199)], total: 1000 };
  assert.equal(api.refreshPageTarget(replaced, previous, 1000), 501);
});
