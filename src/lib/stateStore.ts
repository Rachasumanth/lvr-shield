// Persisted fee-growth time series: one JSON-lines file per curated pool under the state directory.
//  * Directory: env LVR_STATE_DIR, else $HOME/.lvr-shield, else os.tmpdir()/lvr-shield (created with mode 0700). It is never inside the repo or the
//    process working directory: the deploy rsyncs with --delete, which would wipe it.
//  * Appends are single-line writes (a torn last line is ignored on the next load); retention rewrites go through tmp file + rename (atomic).
//  * Retention: 8 days; samples older than 24h are thinned to one per 5 minutes. Corrupt lines are skipped, never fatal. I/O errors never throw.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, accessSync, constants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { gstate } from "./gstate";
import type { FgSample } from "./feeGrowth";

export const RETENTION_MS = 8 * 24 * 3600_000;
export const FULL_RES_MS = 24 * 3600_000;
export const THIN_BUCKET_MS = 5 * 60_000;
export const MIN_GAP_MS = 15_000; // two samples closer than this add nothing (core read + sampler in the same second)
const COMPACT_EVERY = 120; // appends between retention rewrites

const DIGITS = /^\d{1,40}$/;
export function parseSample(line: string): FgSample | null {
  try {
    const o = JSON.parse(line) as Partial<FgSample>;
    if (typeof o.t !== "number" || !Number.isFinite(o.t) || typeof o.slot !== "number" || !Number.isFinite(o.slot)) return null;
    for (const k of ["fa", "fb", "L", "sp"] as const) if (typeof o[k] !== "string" || !DIGITS.test(o[k] as string)) return null;
    return { t: o.t, slot: o.slot, fa: o.fa!, fb: o.fb!, L: o.L!, sp: o.sp! };
  } catch {
    return null;
  }
}

/** Retention policy: drop > 8 days; thin everything older than 24h to the last sample of each 5-minute bucket. Input must be sorted by time. */
export function applyRetention(samples: FgSample[], nowMs: number): FgSample[] {
  const out: FgSample[] = [];
  const cutoff = nowMs - RETENTION_MS;
  const thinBefore = nowMs - FULL_RES_MS;
  let lastBucket = -1;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.t < cutoff) continue;
    if (s.t >= thinBefore) {
      out.push(s);
      continue;
    }
    const b = Math.floor(s.t / THIN_BUCKET_MS);
    const next = samples[i + 1];
    // keep the last sample of the bucket: skip this one if the next sample is in the same bucket and also old
    if (next && next.t < thinBefore && Math.floor(next.t / THIN_BUCKET_MS) === b) continue;
    if (b === lastBucket) continue;
    lastBucket = b;
    out.push(s);
  }
  return out;
}

const insideRepo = (dir: string) => {
  const d = resolve(dir);
  const bad = [process.cwd(), "/srv/lvr-shield"].map((x) => resolve(x));
  return bad.some((b) => d === b || d.startsWith(b + sep));
};

export type StateDirInfo = { dir: string | null; source: "env" | "home" | "tmp" | "none"; skipped: string[] };
export function resolveStateDir(env: Record<string, string | undefined> = process.env): StateDirInfo {
  const skipped: string[] = [];
  const testDefault = (env.NODE_ENV === "test" || !!env.VITEST) && !env.LVR_STATE_DIR;
  const cands: { dir: string; source: StateDirInfo["source"] }[] = [];
  if (env.LVR_STATE_DIR) cands.push({ dir: env.LVR_STATE_DIR, source: "env" });
  if (testDefault) cands.push({ dir: join(tmpdir(), `lvr-shield-test-${process.pid}`), source: "tmp" });
  else {
    try {
      cands.push({ dir: join(env.HOME || homedir(), ".lvr-shield"), source: "home" });
    } catch {
      /* no home directory */
    }
    cands.push({ dir: join(tmpdir(), "lvr-shield"), source: "tmp" });
  }
  for (const c of cands) {
    try {
      if (insideRepo(c.dir)) {
        skipped.push(`${c.dir}: inside the repo / deploy directory`);
        continue;
      }
      const existed = existsSync(c.dir);
      mkdirSync(c.dir, { recursive: true, mode: 0o700 });
      if (!existed) chmodSync(c.dir, 0o700);
      accessSync(c.dir, constants.W_OK);
      return { dir: c.dir, source: c.source, skipped };
    } catch (e) {
      skipped.push(`${c.dir}: ${(e as Error).message}`);
    }
  }
  return { dir: null, source: "none", skipped };
}

export type Store = {
  dir: string | null;
  append(address: string, s: FgSample, opts?: { minGapMs?: number; nowMs?: number }): boolean;
  load(address: string, nowMs?: number): FgSample[];
  count(address: string): number;
  firstLast(address: string): { first: number; last: number } | null;
  flush(address: string, nowMs?: number): void;
  lastError: string | null;
};

export function createStore(dir: string | null): Store {
  const mem = new Map<string, FgSample[]>();
  const appends = new Map<string, number>();
  const fileOf = (a: string) => (dir ? join(dir, `fg-${a.replace(/[^A-Za-z0-9]/g, "")}.jsonl`) : null);
  const store: Store = { dir, append, load, count: (a) => load(a).length, firstLast, flush, lastError: null };

  function fail(e: unknown) {
    store.lastError = (e as Error).message;
  }
  function rewrite(address: string, samples: FgSample[]) {
    const f = fileOf(address);
    if (!f) return;
    const tmp = `${f}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, samples.map((s) => JSON.stringify(s)).join("\n") + (samples.length ? "\n" : ""), { mode: 0o600 });
      renameSync(tmp, f);
    } catch (e) {
      fail(e);
      try {
        unlinkSync(tmp);
      } catch {
        /* nothing to clean */
      }
    }
  }
  function load(address: string, nowMs = Date.now()): FgSample[] {
    const hit = mem.get(address);
    if (hit) return hit;
    let samples: FgSample[] = [];
    let dirty = false;
    const f = fileOf(address);
    if (f && existsSync(f)) {
      try {
        const text = readFileSync(f, "utf8");
        const lines = text.split("\n");
        if (lines[lines.length - 1] !== "") dirty = true; // torn final line (no newline): rewrite so the next append starts a fresh line
        for (const l of lines) {
          if (!l) continue;
          const s = parseSample(l);
          if (s) samples.push(s);
          else dirty = true;
        }
      } catch (e) {
        fail(e);
      }
    }
    samples.sort((a, b) => a.t - b.t);
    const mono: FgSample[] = [];
    for (const s of samples) {
      const p = mono[mono.length - 1];
      if (p && s.t <= p.t) {
        dirty = true;
        continue;
      }
      mono.push(s);
    }
    const kept = applyRetention(mono, nowMs);
    if (kept.length !== mono.length) dirty = true;
    mem.set(address, kept);
    if (dirty) rewrite(address, kept);
    return kept;
  }
  function append(address: string, s: FgSample, opts: { minGapMs?: number; nowMs?: number } = {}): boolean {
    const arr = load(address, opts.nowMs);
    const last = arr[arr.length - 1];
    if (last && (s.t <= last.t || s.slot <= last.slot || s.t - last.t < (opts.minGapMs ?? MIN_GAP_MS))) return false;
    arr.push(s);
    const f = fileOf(address);
    if (f) {
      try {
        appendFileSync(f, JSON.stringify(s) + "\n", { mode: 0o600 });
      } catch (e) {
        fail(e);
      }
    }
    const n = (appends.get(address) ?? 0) + 1;
    if (n >= COMPACT_EVERY) flush(address, opts.nowMs);
    else appends.set(address, n);
    return true;
  }
  function flush(address: string, nowMs = Date.now()) {
    const arr = load(address, nowMs);
    const kept = applyRetention(arr, nowMs);
    arr.splice(0, arr.length, ...kept);
    appends.set(address, 0);
    rewrite(address, kept);
  }
  function firstLast(address: string) {
    const a = load(address);
    return a.length ? { first: a[0].t, last: a[a.length - 1].t } : null;
  }
  return store;
}

/** The process-wide store (directory resolved on first use). */
export function defaultStore(): Store {
  return gstate("fgStore", () => createStore(resolveStateDir().dir));
}

/** Append a reading; never throws. Returns whether a new sample was stored. */
export function recordSample(address: string, s: FgSample, opts?: { minGapMs?: number }): boolean {
  try {
    return defaultStore().append(address, s, opts);
  } catch {
    return false;
  }
}
export function getSamples(address: string): FgSample[] {
  try {
    return defaultStore().load(address);
  } catch {
    return [];
  }
}
