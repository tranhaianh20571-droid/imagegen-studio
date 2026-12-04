import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  INTERRUPTED_MESSAGE,
  JOB_RETENTION_MS,
  MAX_JOBS,
  createJob,
  getJob,
  jobSnapshot,
  loadPersistedJob,
  reportSlot,
  resetJobsForTests,
  retrySlot,
  setJobPersistence,
  waitForJob,
} from "../src/jobs.mjs";

const asset = (id) => ({
  id,
  uri: `ui://imagegen-studio/asset/${id}`,
  path: `C:/fixture/${id}.png`,
  format: "png",
  width: 10,
  height: 20,
  model: "fixture-model",
  elapsedS: 1.2,
});

beforeEach(() => resetJobsForTests());
afterEach(() => resetJobsForTests());

test("slots follow report order and waiters resolve only after every slot settles", async () => {
  let report;
  const job = createJob({ kind: "generate", prompt: "ordered", n: 3, run: async (_job, slotReport) => { report = slotReport; } });
  await Promise.resolve();
  report(job, 2, { status: "done", asset: asset("third") });
  report(job, 0, { status: "failed", error: "first failed" });
  assert.deepEqual(job.slots.map((slot) => slot.status), ["failed", "pending", "done"]);
  assert.equal(job.status, "running");

  let waited = false;
  const waiting = waitForJob(job.id, 1000).then((value) => { waited = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(waited, false);
  report(job, 1, { status: "done", asset: asset("second") });
  const finished = await waiting;
  assert.equal(finished, job);
  assert.equal(job.status, "done");
  assert.equal(job.result.length, 2);
  assert.ok(job.finishedAt >= job.createdAt);
});

test("partial success is done while all failures produce failed status", async () => {
  const partial = createJob({ kind: "generate", prompt: "partial", n: 2, run: async () => {} });
  reportSlot(partial, 0, { status: "done", asset: asset("ok") });
  reportSlot(partial, 1, { status: "failed", error: "bad" });
  assert.equal(partial.status, "done");

  const failed = createJob({ kind: "gif", prompt: "failed", n: 2, run: async () => {} });
  reportSlot(failed, 0, { status: "failed", error: "bad one" });
  reportSlot(failed, 1, { status: "failed", error: "bad two" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.result, null);
  assert.match(failed.error, /bad one/);
});

test("waitForJob times out with a running snapshot", async () => {
  const job = createJob({ kind: "generate", prompt: "timeout", n: 2, run: async () => {} });
  const snapshot = await waitForJob(job.id, 10);
  assert.equal(snapshot.id, job.id);
  assert.equal(snapshot.status, "running");
  assert.deepEqual(snapshot.slots.map((slot) => slot.status), ["pending", "pending"]);
  assert.equal(await waitForJob("job_unknown", 10), null);
});

test("retrySlot accepts only failed slots and recomputes completion", async () => {
  const runs = [];
  const job = createJob({ kind: "edit", prompt: "retry", n: 2, run: async (_job, _report, options) => { runs.push(options.index); } });
  reportSlot(job, 0, { status: "done", asset: asset("first") });
  reportSlot(job, 1, { status: "failed", error: "try again" });
  assert.equal(retrySlot(job.id, 0), false);
  assert.equal(retrySlot(job.id, 9), false);
  assert.equal(retrySlot("job_unknown", 1), false);

  assert.equal(retrySlot(job.id, 1), true);
  assert.equal(job.status, "running");
  assert.equal(job.slots[1].status, "pending");
  await Promise.resolve();
  assert.deepEqual(runs, [null, 1]);
  reportSlot(job, 1, { status: "done", asset: asset("retried") });
  assert.equal(job.status, "done");
  assert.equal(job.result.length, 2);
});

test("cleanup removes expired jobs and caps retained jobs at 100", async () => {
  const expired = createJob({ kind: "generate", prompt: "expired", n: 1, run: async () => {} });
  expired.status = "done";
  expired.finishedAt = Date.now() - JOB_RETENTION_MS - 1;
  createJob({ kind: "generate", prompt: "fresh", n: 1, run: async () => {} });
  assert.equal(getJob(expired.id), null);

  resetJobsForTests();
  const created = [];
  for (let index = 0; index < MAX_JOBS; index += 1) {
    created.push(createJob({ kind: "generate", prompt: `job ${index}`, n: 1, run: async () => {} }));
  }
  const newest = createJob({ kind: "generate", prompt: "overflow", n: 1, run: async () => {} });
  assert.ok(getJob(created[0].id), "the cap must not evict running jobs");
  assert.ok(getJob(created.at(-1).id));
  assert.ok(getJob(newest.id));

  [...created, newest].forEach((job, index) => {
    job.status = "done";
    job.finishedAt = Date.now() + index;
  });
  const afterCap = createJob({ kind: "generate", prompt: "after cap", n: 1, run: async () => {} });
  assert.equal(getJob(created[0].id), null, "the oldest finished job is evicted first");
  assert.ok(getJob(created[1].id));
  assert.ok(getJob(newest.id));
  assert.ok(getJob(afterCap.id));
});

test("job snapshots truncate and redact slot errors", () => {
  const job = createJob({ kind: "generate", prompt: "x".repeat(200), n: 1, run: async () => {} });
  reportSlot(job, 0, { status: "failed", error: `sk-test-secret-value ${"x".repeat(500)}` });
  const snapshot = jobSnapshot(job);
  assert.equal(snapshot.prompt.length, 120);
  assert.ok(snapshot.slots[0].error.length <= 300);
  assert.doesNotMatch(snapshot.slots[0].error, /sk-test-secret-value/);
  assert.match(snapshot.slots[0].error, /sk-\*\*\*/);
});

/* -------------------------------------------------------------------------- */
/* Persistence across a plugin restart                                        */
/* -------------------------------------------------------------------------- */

function memoryPersistence(store = new Map()) {
  return {
    store,
    adapter: {
      save: (snapshot) => { store.set(snapshot.id, snapshot); },
      load: (id) => store.get(id) || null,
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("a finished job is restored from its snapshot with its assets and cannot be rerun", async () => {
  const { store, adapter } = memoryPersistence();
  setJobPersistence(adapter);
  const job = createJob({ kind: "generate", prompt: "persisted", n: 2, run: async () => {} });
  reportSlot(job, 0, { status: "done", asset: asset("one") });
  reportSlot(job, 1, { status: "done", asset: asset("two") });
  await flush();

  const snapshot = store.get(job.id);
  assert.equal(snapshot.status, "done");
  assert.equal(snapshot.created_ms, job.createdAt);
  assert.equal(snapshot.finished_ms, job.finishedAt);

  // Simulate a restart: memory is gone, only the snapshot survives.
  resetJobsForTests();
  setJobPersistence(adapter);
  assert.equal(getJob(job.id), null);
  const restored = await loadPersistedJob(job.id);
  assert.equal(restored.status, "done");
  assert.equal(restored._restored, true);
  assert.deepEqual(restored.slots.map((slot) => slot.asset.id), ["one", "two"]);
  assert.equal(retrySlot(job.id, 0), false, "a restored job has no runner");
  assert.equal(await loadPersistedJob("job_missing"), null);
});

test("a job that was running at restart comes back interrupted instead of silently failing", async () => {
  const { store, adapter } = memoryPersistence();
  setJobPersistence(adapter);
  const job = createJob({ kind: "gif", prompt: "interrupted", n: 2, run: async () => {} });
  reportSlot(job, 0, { status: "done", asset: asset("kept") });
  await flush();

  const snapshot = store.get(job.id);
  assert.equal(snapshot.status, "running");
  assert.deepEqual(snapshot.slots.map((slot) => slot.status), ["done", "pending"]);

  resetJobsForTests();
  setJobPersistence(adapter);
  const restored = await loadPersistedJob(job.id);
  assert.equal(restored.status, "failed");
  assert.equal(restored.errorCode, "JOB_INTERRUPTED");
  assert.equal(restored.error, INTERRUPTED_MESSAGE);
  assert.deepEqual(restored.slots.map((slot) => slot.status), ["done", "interrupted"]);
  assert.equal(restored.slots[0].asset.id, "kept");
  assert.equal(restored.slots[1].error, INTERRUPTED_MESSAGE);
  assert.equal(jobSnapshot(restored).slots[1].status, "interrupted");
  assert.equal(retrySlot(job.id, 1), false);
});

test("without a persistence adapter nothing is stored and loads return null", async () => {
  const job = createJob({ kind: "generate", prompt: "no adapter", n: 1, run: async () => {} });
  reportSlot(job, 0, { status: "done", asset: asset("solo") });
  await flush();
  assert.equal(await loadPersistedJob(job.id), null);
  assert.equal(await loadPersistedJob("not a job id"), null);
});
