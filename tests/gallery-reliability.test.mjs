import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const html = await readFile(new URL("../dist/ui/gallery.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]?.replaceAll("\r\n", "\n");
const entry = "  connect();\n})();";

function gallery({ reply, assets = [] } = {}) {
  assert.ok(script?.includes(entry));
  const elements = new Map();
  const requests = [];
  const notifications = [];
  let receive;
  function element(id) {
    if (elements.has(id)) return elements.get(id);
    const events = new Map();
    const node = {
      hidden: id === "confirmModal", classList: { add() {}, remove() {}, toggle() {} }, dataset: {},
      focus() {}, setAttribute() {}, appendChild(child) {
        if (id === "toasts") notifications.push(child.textContent);
      },
      addEventListener(name, fn) { events.set(name, fn); },
      click() { if (!this.disabled) return events.get("click")?.({ target: this }); },
    };
    elements.set(id, node);
    return node;
  }
  const parent = { postMessage(message) {
    requests.push(message);
    queueMicrotask(() => {
      const result = reply?.(message);
      if (result) receive({ source: parent, data: { jsonrpc: "2.0", id: message.id, ...result } });
    });
  } };
  const ctx = vm.createContext({
    document: { getElementById: element, createElement: () => element(Symbol()), addEventListener() {} },
    window: { parent, addEventListener(name, fn) { if (name === "message") receive = fn; } },
    requestAnimationFrame(fn) { fn(); },
    setTimeout(fn, ms) { const timer = setTimeout(fn, ms); timer.unref(); return timer; }, clearTimeout,
    URL, Blob, TextEncoder, TextDecoder, atob,
  });
  vm.runInContext(script.replace(entry, "  globalThis.fixture = { G, updateSelectionUI, loadBytes, fillSettings };\n})();"), ctx);
  const { G, updateSelectionUI, loadBytes, fillSettings } = ctx.fixture;
  for (const asset of assets) { G.assets.push(asset); G.byKey.set(asset.id, asset); }
  return { G, updateSelectionUI, loadBytes, fillSettings, element, requests, notifications };
}

const item = (id, format = "png") => ({ id, format, path: `C:/fixture/${id}.${format}`, resourceUri: `ui://imagegen-studio/asset/${id}` });

test("ordinary sidebar selects only the loaded filter, and confirmation deletes the corresponding original files", async () => {
  let deleted = [];
  const gif = item("not-selected", "gif");
  const assets = [...Array.from({ length: 12 }, (_, i) => item(`image-${i}`)), gif];
  const view = gallery({ assets, reply(message) {
    const { name, arguments: args } = message.params;
    assert.equal(name, "remove_asset_record");
    assert.equal(args.delete_file, true);
    deleted = Array.from(args.ids);
    return { result: { structuredContent: { results: deleted.map((id) => ({ id, removed: true, deleted_file: true })) } } };
  } });
  const { G, element, requests, updateSelectionUI } = view;
  G.filter = "static";
  updateSelectionUI();
  element("btnSelectVisible").click();
  assert.equal(element("selInfo").textContent, "已选 12 张");
  assert.equal(element("btnContext").disabled, true);
  assert.equal(element("btnDelete").disabled, false);
  element("btnDelete").click();
  assert.match(element("confirmText").textContent, /12 张/);
  assert.equal(requests.length, 0);
  element("btnCancelDelete").click();
  assert.equal(element("confirmModal").hidden, true);
  assert.equal(requests.length, 0);
  element("btnDelete").click();
  const inFlight = element("btnConfirmDelete").click();
  element("btnConfirmDelete").click();
  await inFlight;
  assert.equal(requests.length, 1);
  assert.deepEqual(deleted, assets.filter((asset) => asset !== gif).map((asset) => asset.id));
  assert.equal(G.selected.length, 0);
});

test("partial deletion keeps failed selections for a later retry", async () => {
  const { G, element, notifications, updateSelectionUI } = gallery({ assets: [item("success"), item("locked")], reply() {
    return { result: { structuredContent: { results: [
      { id: "success", removed: true, deleted_file: true },
      { id: "locked", removed: false, deleted_file: false, reason: "delete_failed" },
    ] } } };
  } });
  updateSelectionUI();
  element("btnSelectVisible").click();
  element("btnDelete").click();
  await element("btnConfirmDelete").click();
  assert.deepEqual(Array.from(G.selected), ["locked"]);
  assert.match(notifications.join(" "), /文件删除失败/);
});

test("gallery does not fall back to a whole image after a known missing chunk", async () => {
  const asset = { ...item("missing"), chunkCount: 3 };
  const { requests, loadBytes } = gallery({ assets: [asset], reply() {
    return { error: { code: -32002, message: "Asset file is missing" } };
  } });
  await assert.rejects(loadBytes(asset), /file is missing/);
  assert.deepEqual(requests.map((message) => message.params.uri), [`${asset.resourceUri}/chunk/0`]);
});

test("connection test never sends a request for unsaved settings", async () => {
  const { element, fillSettings, requests } = gallery();
  fillSettings({ base_url: "https://old.example/v1", api_key_status: "configured", models: [] });
  element("setBaseUrl").value = "https://draft.example/v1";
  element("setApiKey").value = "fixture-draft";
  await element("btnTestProvider").click();
  assert.equal(requests.length, 0);
  assert.equal(element("setApiKey").value, "fixture-draft");
  assert.match(element("settingsStatus").textContent, /请先保存/);
});

test("unreadable selected files do not cause a partial export", async () => {
  const asset = item("missing");
  const { G, element, requests, notifications, updateSelectionUI } = gallery({ assets: [asset], reply() {
    return { error: { code: -32002, message: "Asset file is missing" } };
  } });
  G.caps = { downloadFile: true };
  G.manage = true;
  updateSelectionUI();
  element("btnSelectVisible").click();
  await element("btnExport").click();
  assert.deepEqual(requests.map((message) => message.method), ["resources/read"]);
  assert.match(notifications.join(" "), /导出未开始：1 张图片无法读取/);
});
