// In-memory generation jobs shared by the model tools and the inline card.
//
// Contract:
//   createJob({ kind, prompt, n, params, run }) -> Job
//   reportSlot(job, index, outcome)             -> void
//   getJob(id)                                  -> Job|null
//   jobSnapshot(job)                            -> JSON-safe snapshot
//   waitForJob(id, timeoutMs)                   -> Job|snapshot|null
//   retrySlot(id, index)                        -> boolean
//   setJobPersistence({ save, load, onError })   -> void
//   loadPersistedJob(id)                        -> Job|null (restored, never rerun)
//   resetJobsForTests()                         -> void
//
// Jobs live in memory, but every state change is mirrored to the injected
// persistence adapter. A job that was running when the process died comes back
// as an interrupted job: its finished slots keep their assets and the pending
// ones are reported as unknown. A restored job has no runner, so it can never be
// replayed into a new upstream request.

import { setImmediate as defer } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { redactSecrets } from "./config.mjs";

export const JOB_RETENTION_MS = 60 * 60 * 1000;
export const MAX_JOBS = 100;
const JOB_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
export const INTERRUPTED_MESSAGE = "The plugin process restarted while this job was running, so its outcome is unknown. "
  + "Images that had already finished are still saved; check the gallery. Do not resubmit automatically.";

const jobs = new Map();
let persistence = null;

export function setJobPersistence(adapter) {
  persistence = adapter && typeof adapter === "object" ? adapter : null;
}

function persistJob(job) {
  if (!persistence || typeof persistence.save !== "function" || !job || job._restored) return;
  const snapshot = { ...jobSnapshot(job), created_ms: job.createdAt, finished_ms: job.finishedAt };
  Promise.resolve()
    .then(() => persistence.save(snapshot))
    .catch((error) => {
      if (typeof persistence.onError === "function") persistence.onError(error);
    });
}

function makeJobId() {
  return `job_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function compactAsset(asset) {
  if (!asset || typeof asset !== "object") return null;
  return {
    id: asset.id,
    uri: asset.uri,
    format: asset.format,
    mimeType: asset.mimeType,
    width: asset.width ?? null,
    height: asset.height ?? null,
    bytes: asset.bytes ?? null,
    frameCount: asset.frameCount ?? null,
    path: asset.path,
    model: asset.model || "",
    elapsedS: asset.elapsedS ?? null,
    ...(asset.fallbackNote ? { fallbackNote: asset.fallbackNote } : {}),
    // Assets above the inline limit are served as 2 MiB chunks. Dropping these
    // two fields makes the card read the chunk manifest as if it were the image.
    ...(asset.chunked ? { chunked: true, chunkCount: asset.chunkCount } : {}),
  };
}

function safeError(error) {
  if (!error) return "";
  return redactSecrets(error.message || String(error)).slice(0, 300);
}

function errorCode(error) {
  return typeof error?.code === "string" && error.code ? error.code : null;
}

function failedSlot(error) {
  const code = errorCode(error) || "JOB_FAILED";
  return {
    status: "failed",
    error: safeError(error),
    code,
    retryable: code !== "POST_RESULT_UNKNOWN" && code !== "GENERATED_NOT_SAVED",
    ...(Number.isInteger(error?.status) ? { http_status: error.status } : {}),
  };
}

function notifyWaiters(job) {
  const waiters = [...job._waiters];
  job._waiters.clear();
  // Let the runner attach its final result after the last slot callback.
  defer().then(() => {
    for (const resolve of waiters) resolve(job);
  });
}

function settleJob(job) {
  if (job.slots.some((slot) => slot.status === "pending")) return;
  const done = job.slots.filter((slot) => slot.status === "done").length;
  job.status = done > 0 ? "done" : "failed";
  job.finishedAt = Date.now();
  job.result = done > 0 ? job.slots.map((slot) => slot.asset).filter(Boolean) : null;
  if (done === 0) {
    const failure = job.slots.find((slot) => slot.error);
    job.error = failure?.error || "All image variants failed.";
    job.errorCode = failure?.code || "JOB_FAILED";
  }
  notifyWaiters(job);
}

export function reportSlot(job, index, outcome = {}) {
  if (!job || !Number.isInteger(index) || index < 0 || index >= job.slots.length) return false;
  const status = outcome.status === "done" || outcome.status === "fulfilled" ? "done"
    : outcome.status === "failed" || outcome.status === "rejected" ? "failed"
      : "pending";
  if (status === "pending") return false;
  job.slots[index] = status === "done"
    ? { status: "done", asset: compactAsset(outcome.asset) }
    : failedSlot(outcome.error || outcome.reason);
  settleJob(job);
  persistJob(job);
  return true;
}

function failPending(job, error) {
  for (let index = 0; index < job.slots.length; index += 1) {
    if (job.slots[index].status === "pending") reportSlot(job, index, { status: "failed", error });
  }
}

function cleanupJobs(now = Date.now()) {
  for (const [id, job] of jobs) {
    if (job.finishedAt !== null && now - job.finishedAt > JOB_RETENTION_MS) jobs.delete(id);
  }
  // Running jobs are never evicted: their card and wait_images callers still
  // need the in-memory handle. Only completed jobs count toward the cap.
  const finished = [...jobs.values()]
    .filter((job) => job.finishedAt !== null)
    .sort((a, b) => a.finishedAt - b.finishedAt);
  while (finished.length > MAX_JOBS) {
    const oldest = finished.shift();
    jobs.delete(oldest.id);
  }
}

export function createJob({ kind, prompt, n, params = {}, run } = {}) {
  if (typeof run !== "function") throw new TypeError("createJob requires a run function.");
  const count = Math.max(1, Math.min(4, Number.parseInt(n, 10) || 1));
  cleanupJobs();
  const now = Date.now();
  const job = {
    id: makeJobId(),
    kind,
    prompt: String(prompt || "").slice(0, 120),
    n: count,
    params,
    createdAt: now,
    finishedAt: null,
    status: "running",
    slots: Array.from({ length: count }, () => ({ status: "pending" })),
    result: null,
    error: null,
    errorCode: null,
    _run: run,
    _waiters: new Set(),
  };
  jobs.set(job.id, job);
  persistJob(job);
  Promise.resolve()
    .then(() => run(job, reportSlot, { index: null }))
    .catch((error) => failPending(job, error));
  return job;
}

export function getJob(id) {
  return typeof id === "string" && JOB_ID_RE.test(id) ? jobs.get(id) || null : null;
}

export function jobSnapshot(job) {
  if (!job) return null;
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    count: job.n,
    prompt: job.prompt,
    slots: job.slots.map((slot) => slot.status === "done"
      ? { status: "done", asset: compactAsset(slot.asset) }
      : slot.status === "failed" || slot.status === "interrupted"
        ? { ...slot, error: safeError(slot.error) }
        : { status: "pending" }),
    ...(job.error ? { error: safeError(job.error) } : {}),
    ...(job.errorCode ? { error_code: job.errorCode } : {}),
  };
}

function restoreJob(snapshot) {
  const interrupted = snapshot.status === "running";
  const done = snapshot.status === "done";
  const slots = (Array.isArray(snapshot.slots) ? snapshot.slots : []).map((slot) => {
    if (slot?.status === "done" && slot.asset) return { status: "done", asset: compactAsset(slot.asset) };
    if (slot?.status === "interrupted" || (interrupted && slot?.status === "pending")) {
      return { status: "interrupted", error: INTERRUPTED_MESSAGE, code: "JOB_INTERRUPTED", retryable: false };
    }
    return {
      status: "failed",
      error: safeError(slot?.error) || "Generation failed.",
      code: errorCode(slot) || "JOB_FAILED",
      retryable: false,
      ...(Number.isInteger(slot?.http_status) ? { http_status: slot.http_status } : {}),
    };
  });
  const now = Date.now();
  const job = {
    id: String(snapshot.id),
    kind: typeof snapshot.kind === "string" ? snapshot.kind : "generate",
    prompt: typeof snapshot.prompt === "string" ? snapshot.prompt.slice(0, 120) : "",
    n: Number.isInteger(snapshot.count) && snapshot.count > 0 ? snapshot.count : Math.max(1, slots.length),
    params: {},
    createdAt: Number.isFinite(snapshot.created_ms) ? snapshot.created_ms : now,
    finishedAt: Number.isFinite(snapshot.finished_ms) ? snapshot.finished_ms : now,
    status: done ? "done" : "failed",
    slots,
    result: done ? slots.map((slot) => slot.asset).filter(Boolean) : null,
    error: interrupted ? INTERRUPTED_MESSAGE : safeError(snapshot.error) || null,
    errorCode: interrupted ? "JOB_INTERRUPTED" : errorCode({ code: snapshot.error_code }) || null,
    _run: null,
    _waiters: new Set(),
    _restored: true,
  };
  if (!done && !interrupted) {
    const failure = slots.find((slot) => slot.status === "failed");
    job.error ||= failure?.error || "All image variants failed.";
    job.errorCode ||= failure?.code || "JOB_FAILED";
  }
  return job;
}

/**
 * Rebuild a job from its last persisted snapshot. Restored jobs never run again:
 * a finished job returns its saved assets, an unfinished one reports the unknown
 * outcome instead of silently looking like a fresh failure.
 */
export async function loadPersistedJob(id) {
  if (!persistence || typeof persistence.load !== "function") return null;
  if (typeof id !== "string" || !JOB_ID_RE.test(id)) return null;
  let snapshot = null;
  try {
    snapshot = await persistence.load(id);
  } catch (error) {
    if (typeof persistence.onError === "function") persistence.onError(error);
    return null;
  }
  if (!snapshot || typeof snapshot !== "object" || typeof snapshot.id !== "string") return null;
  return restoreJob(snapshot);
}

export async function waitForJob(id, timeoutMs = 0) {
  const job = getJob(id);
  if (!job) return null;
  if (job.status !== "running") return job;
  const wait = Math.max(0, Number(timeoutMs) || 0);
  if (wait === 0) return jobSnapshot(job);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      job._waiters.delete(finish);
      resolve(value);
    };
    const timer = setTimeout(() => finish(jobSnapshot(job)), wait);
    job._waiters.add(finish);
  });
}

export function retrySlot(id, index) {
  const job = getJob(id);
  if (!job || typeof job._run !== "function") return false;
  if (!Number.isInteger(index) || index < 0 || index >= job.slots.length) return false;
  const slot = job.slots[index];
  if (slot.status !== "failed" || slot.retryable === false) return false;
  job.slots[index] = { status: "pending" };
  job.status = "running";
  job.finishedAt = null;
  job.error = null;
  job.errorCode = null;
  persistJob(job);
  Promise.resolve()
    .then(() => job._run(job, reportSlot, { index }))
    .catch((error) => {
      job.error = safeError(error);
      job.errorCode = error && error.code ? error.code : null;
      reportSlot(job, index, { status: "failed", error });
    });
  return true;
}

export function resetJobsForTests() {
  jobs.clear();
  persistence = null;
}
