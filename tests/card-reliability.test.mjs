import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const html = await readFile(new URL("../src/ui/card.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const JOB = "ui://imagegen-studio/job/job_fixture";
const ASSET = "ui://imagegen-studio/asset/img_fixture";
const accepted = { _meta: { "imagegen-studio": { job_id: "job_fixture", count: 2 } } };
const failure = { status: "failed", error: "provider failure" };
const pending = { status: "pending" };
const png = { blob: "iVBORw0KGgo=", mimeType: "image/png" };

class Target {
  listeners = new Map();
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
  emit(type, event = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event); }
}

class Element extends Target {
  children = [];
  parentNode = null;
  dataset = {};
  style = { setProperty() {} };
  attributes = new Map();
  className = "";
  disabled = false;
  hidden = false;
  value = "";
  classList = {
    contains: (name) => this.className.split(/\s+/).includes(name),
    add: (name) => { if (!this.classList.contains(name)) this.className += ` ${name}`; },
    remove: (name) => { this.className = this.className.split(/\s+/).filter((part) => part !== name).join(" "); },
    toggle: (name, enabled) => enabled ? this.classList.add(name) : this.classList.remove(name),
  };
  constructor(tag) { super(); this.tag = tag; }
  get textContent() { return this.value + this.children.map((child) => child.textContent).join(""); }
  set textContent(value) { this.value = value; for (const child of [...this.children]) child.remove(); }
  contains(node) { return [...this.walk()].includes(node); }
  get firstChild() { return this.children[0]; }
  setAttribute(name, value) {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
    if (name === "hidden" || name === "disabled") this[name] = true;
  }
  removeAttribute(name) { this.attributes.delete(name); }
  appendChild(child) { this.insertBefore(child, null); }
  insertBefore(child, old) {
    child.parentNode = this;
    this.children.splice(old ? this.children.indexOf(old) : this.children.length, 0, child);
  }
  removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parentNode = null; }
  replaceChild(child, old) { this.insertBefore(child, old); this.removeChild(old); }
  remove() { this.parentNode?.removeChild(this); }
  getBoundingClientRect() { return { top: 0, left: 0, bottom: 300, right: 600, height: 300 }; }
  click() { if (!this.disabled) this.emit("click"); }
  *walk() { yield this; for (const child of this.children) yield* child.walk(); }
}

async function fakeHost() {
  const document = new Target();
  document.documentElement = new Element("html");
  document.body = new Element("body");
  document.documentElement.appendChild(document.body);
  for (const [, tag, id] of html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const element = new Element(tag);
    element.id = id;
    document.body.appendChild(element);
  }
  document.getElementById = (id) => [...document.body.walk()].find((node) => node.id === id) ?? null;
  document.createElement = (tag) => new Element(tag);
  document.createTextNode = (text) => Object.assign(new Element("#text"), { value: text });
  const messages = [];
  const window = Object.assign(new Target(), {
    parent: { postMessage: (message) => messages.push(message) }, innerWidth: 800, innerHeight: 600,
  });
  let now = 0;
  let lastTimer = 0;
  const timers = new Map();
  const setTimeout = (fn, delay) => { timers.set(++lastTimer, { fn, time: now + delay }); return lastTimer; };
  const clearTimeout = (id) => timers.delete(id);
  const flush = () => new Promise(setImmediate);
  const advance = async (ms) => {
    const end = now + ms;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.time <= end).sort((a, b) => a[1].time - b[1].time)[0];
      if (!next) break;
      const [id, timer] = next;
      timers.delete(id);
      now = timer.time;
      timer.fn();
      await flush();
    }
    now = end;
    await flush();
  };
  const send = (message) => window.emit("message", { source: window.parent, data: { jsonrpc: "2.0", ...message } });
  const reply = async (request, result, error) => {
    assert.ok(request, "expected an outbound request");
    send({ id: request.id, ...(error ? { error } : { result }) });
    await flush();
  };
  vm.runInNewContext(script, {
    window, document, setTimeout, clearTimeout, Blob, URL, atob, TextEncoder, TextDecoder,
    performance: { now: () => now }, requestAnimationFrame: (fn) => setTimeout(fn, 16), cancelAnimationFrame: clearTimeout,
  }, { filename: "card.html" });
  await reply(messages[0], {});
  const stage = document.getElementById("stage");
  return {
    advance, reply, stage, header: document.getElementById("hdCount"), title: document.getElementById("hdTitle"),
    reads: (uri = JOB) => messages.filter((m) => m.method === "resources/read" && m.params.uri === uri),
    retries: () => messages.filter((m) => m.method === "tools/call" && m.params.name === "retry_job_slot"),
    buttons: (label, root = stage) => [...root.walk()].filter((node) => node.tag === "button" && node.textContent === label && !node.disabled && !node.hidden),
    slot: (index) => [...stage.walk()].find((node) => node.dataset.slot === String(index)),
    toolResult: async (params) => { send({ method: "ui/notifications/tool-result", params }); await flush(); },
  };
}

const snapshot = (status, slots) => ({ contents: [{ text: JSON.stringify({ status, slots }) }] });


test("a new failure snapshot cannot reopen a retry button while its acknowledgement is pending", async () => {
  const host = await fakeHost();
  await host.toolResult(accepted);
  await host.reply(host.reads().at(-1), snapshot("running", [failure, pending]));
  const retry = host.buttons("重试", host.slot(0))[0];
  retry.click();
  retry.click(); // A stale handler cannot bypass the guard, either.
  await host.advance(1500);
  const staleRead = host.reads().at(-1);
  await host.reply(staleRead, snapshot("running", [{ ...failure, error: "new snapshot" }, pending]));
  assert.equal(host.buttons("重试", host.slot(0)).length, 0);
  assert.deepEqual(host.retries().map((req) => req.params.arguments.index), [0]);
});

test("unknown retry acknowledgement locks only that slot and checks it read-only", async () => {
  const host = await fakeHost();
  await host.toolResult(accepted);
  await host.reply(host.reads().at(-1), snapshot("failed", [failure, failure]));
  host.buttons("重试", host.slot(0))[0].click();
  await host.advance(29_999);
  assert.match(host.slot(0).textContent, /等待重试回执/);
  assert.equal(host.buttons("重试", host.slot(1)).length, 1);
  await host.advance(1);
  assert.match(host.slot(0).textContent, /重试回执未知/);
  assert.equal(host.reads().length, 2);
  await host.reply(host.reads().at(-1), snapshot("failed", [failure, failure]));
  assert.equal(host.buttons("重试", host.slot(0)).length, 0);
  host.buttons("查询状态", host.slot(0))[0].click();
  assert.equal(host.reads().length, 3);
  assert.equal(host.retries().length, 1);
  await host.reply(host.reads().at(-1), snapshot("running", [pending, failure]));
  await host.advance(1500);
  await host.reply(host.reads().at(-1), snapshot("failed", [failure, failure]));
  assert.equal(host.buttons("重试", host.slot(0)).length, 1, "fresh pending snapshot confirmed the attempt");
});

test("acknowledged retry does not unlock from a progress read dispatched before acknowledgement", async () => {
  const host = await fakeHost();
  await host.toolResult(accepted);
  await host.reply(host.reads().at(-1), snapshot("running", [failure, pending]));
  host.buttons("重试", host.slot(0))[0].click();
  await host.advance(1500);
  const earlierRead = host.reads().at(-1);
  await host.reply(host.retries()[0], { structuredContent: { ok: true, status: "running" } });
  assert.equal(host.reads().length, 2, "no concurrent progress read");
  await host.reply(earlierRead, snapshot("failed", [failure, failure]));
  assert.equal(host.buttons("重试", host.slot(0)).length, 0);
  assert.equal(host.reads().length, 3);
  await host.reply(host.reads().at(-1), snapshot("failed", [{ ...failure, error: "new confirmed failure" }, failure]));
  assert.equal(host.buttons("重试", host.slot(0)).length, 1);
  assert.match(host.slot(0).textContent, /new confirmed failure/);
});

test("non-retryable failure flags replace an existing retry button even when the error text does not change", async () => {
  const host = await fakeHost();
  await host.toolResult(accepted);
  await host.reply(host.reads().at(-1), snapshot("running", [failure, pending]));
  const staleButton = host.buttons("重试", host.slot(0))[0];
  await host.advance(1500);
  await host.reply(host.reads().at(-1), snapshot("failed", [
    { ...failure, retryable: false }, { ...failure, code: "POST_RESULT_UNKNOWN" },
  ]));
  assert.equal(host.buttons("重试").length, 0);
  staleButton.click();
  assert.equal(host.retries().length, 0);
});

test("the first progress error retains its reason, and paused polling stops claiming generation or auto-update", async () => {
  const host = await fakeHost();
  await host.toolResult(accepted);
  for (let i = 0; i < 5; i++) {
    await host.reply(host.reads().at(-1), null, { code: -32000, message: `progress failure ${i + 1}` });
    assert.match(host.stage.textContent, new RegExp(`progress failure ${i + 1}`));
    if (i < 4) await host.advance(1500);
  }
  assert.match(host.header.textContent, /暂停/);
  assert.doesNotMatch(host.header.textContent + host.stage.textContent, /生成中|每 1\.5 秒更新一次/);
  assert.equal([...host.stage.walk()].filter((node) => node.classList.contains("spinner")).length, 0);
  await host.advance(30_000);
  assert.equal(host.reads().length, 5);
  host.buttons("重试获取")[0].click();
  assert.doesNotMatch(host.header.textContent, /生成中/);
  await host.reply(host.reads().at(-1), snapshot("running", [pending, pending]));
  assert.match(host.header.textContent, /生成中/);
  assert.match(host.stage.textContent, /每 1\.5 秒更新一次/);
  assert.equal(host.retries().length, 0);
});

const images = (asset) => ({ structuredContent: { assets: [asset], count: 1 } });

for (const missing of ["timeout", "not found", "empty response"]) {
  test(`chunk ${missing} does not fall back to the whole image`, async () => {
    const host = await fakeHost();
    await host.toolResult(images({ id: "img_fixture", chunkCount: 3 }));
    const chunk = host.reads(`${ASSET}/chunk/0`)[0];
    if (missing === "not found") await host.reply(chunk, null, { code: -32002, message: "Asset not found" });
    if (missing === "empty response") await host.reply(chunk, { contents: [] });
    await host.advance(60_000);
    assert.equal(host.reads(ASSET).length, 0);
    assert.equal(host.reads(`${ASSET}/chunk/0`).length, 1);
    assert.match(host.stage.textContent, /加载失败/);
  });
}

test("explicit not-chunked response can fall back once for stale chunk metadata", async () => {
  const host = await fakeHost();
  await host.toolResult(images({ id: "img_fixture", chunkCount: 2 }));
  await host.reply(host.reads(`${ASSET}/chunk/0`)[0], null, {
    code: -32602, message: "Asset img_fixture is small enough to read without chunks.",
  });
  assert.equal(host.reads(`${ASSET}/chunk/0`).length, 1);
  assert.equal(host.reads(ASSET).length, 1);
  await host.reply(host.reads(ASSET)[0], { contents: [png] });
  assert.ok([...host.stage.walk()].some((node) => node.tag === "img" && node.src));
});

test("manifest and chunks share one total preview-read deadline", async () => {
  const host = await fakeHost();
  await host.toolResult(images({ id: "img_fixture" }));
  await host.advance(12_000);
  await host.reply(host.reads(ASSET)[0], { contents: [{ text: JSON.stringify({ chunked: true, chunkCount: 8 }) }] });
  for (let i = 0; i < 3; i++) {
    await host.advance(12_000);
    await host.reply(host.reads(`${ASSET}/chunk/${i}`)[0], { contents: [png] });
  }
  assert.equal(host.reads(`${ASSET}/chunk/3`).length, 1);
  await host.advance(12_000);
  assert.match(host.stage.textContent, /加载失败.*超时/);
  await host.reply(host.reads(`${ASSET}/chunk/3`)[0], { contents: [png] });
  assert.equal(host.reads(`${ASSET}/chunk/4`).length, 0);
  assert.equal(host.reads(ASSET).length, 1);
});

for (const compact of [true, false]) {
  test(`await_s renders ${compact ? "compact IDs" : "full assets"} before job metadata and preserves partial failure`, async () => {
    const host = await fakeHost();
    await host.toolResult({ toolResult: {
      _meta: { "imagegen-studio": { job_id: "job_fixture", count: 2, use_prompt_title: true, prompt: "fixture title" } },
      structuredContent: { job_id: "job_fixture", awaited: true, count: 1, partial: true, failed_variants: 1,
        error_preview: "one rejected variant", assets: [compact ? "img_fixture" : { id: "img_fixture", path: "C:/fixture/img_fixture.png" }] },
    } });
    assert.equal(host.reads().length, 0);
    assert.equal(host.reads(ASSET).length, 1);
    assert.equal(host.header.textContent, "成功 1 · 失败 1");
    assert.equal(host.title.textContent, "fixture title");
    assert.match(host.stage.textContent, /one rejected variant/);
    await host.reply(host.reads(ASSET)[0], { contents: [png] });
    if (compact) await host.reply(host.reads(`${ASSET}/metadata`)[0], {
      contents: [{ text: JSON.stringify({ id: "img_fixture", path: "C:/fixture/img_fixture.png" }) }],
    });
    assert.match(host.stage.textContent, /C:\/fixture\/img_fixture\.png/);
    assert.ok([...host.stage.walk()].some((node) => node.tag === "img" && node.src));
  });
}

test("await_s with omitted assets reads the settled snapshot without showing generation", async () => {
  const host = await fakeHost();
  await host.toolResult({ ...accepted, structuredContent: { job_id: "job_fixture", awaited: true, count: 1, assets: [], omitted_assets: 1 } });
  assert.doesNotMatch(host.header.textContent + host.stage.textContent, /生成中|每 1\.5 秒更新一次/);
  assert.equal(host.reads().length, 1);
  await host.reply(host.reads()[0], snapshot("done", [{ status: "done", asset: { id: "img_fixture" } }, failure]));
  assert.equal(host.header.textContent, "成功 1 · 失败 1");
  assert.equal(host.reads(ASSET).length, 1);
});

test("terminal error with job widget metadata displays immediately and reads its slot outcomes", async () => {
  const host = await fakeHost();
  await host.toolResult({ result: { ...accepted, isError: true, content: [{ type: "text", text: "awaited provider error" }] } });
  assert.match(host.stage.textContent, /awaited provider error/);
  assert.doesNotMatch(host.header.textContent + host.stage.textContent, /生成中|每 1\.5 秒更新一次/);
  assert.equal(host.reads().length, 1);
  await host.reply(host.reads()[0], snapshot("failed", [
    { status: "failed", error: "已生成未保存", code: "GENERATED_NOT_SAVED" },
    { status: "failed", error: "provider declined before generation" },
  ]));
  assert.match(host.stage.textContent, /已生成未保存/);
  assert.equal(host.buttons("重试", host.slot(0)).length, 0);
  assert.equal(host.buttons("重试", host.slot(1)).length, 1);
  assert.equal(host.header.textContent, "成功 0 · 失败 2");
});
