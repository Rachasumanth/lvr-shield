import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyRetention, createStore, FULL_RES_MS, parseSample, resolveStateDir, RETENTION_MS } from "../src/lib/stateStore";
import type { FgSample } from "../src/lib/feeGrowth";

const ADDR = "6R4r93V5fcMzc13CL2enEepDSYcr4Qx3ptZBDwudTXCo";
const mk = (t: number, slot: number): FgSample => ({ t, slot, fa: "123456789012345678901234567890", fb: "42", L: "1000000", sp: "18446744073709551616" });
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lvr-store-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const file = () => join(dir, `fg-${ADDR}.jsonl`);
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);

describe("state store", () => {
  it("persists samples and reloads them in a new store (process restart)", () => {
    const a = createStore(dir);
    expect(a.append(ADDR, mk(NOW - 120_000, 10), { nowMs: NOW })).toBe(true);
    expect(a.append(ADDR, mk(NOW - 60_000, 11), { nowMs: NOW })).toBe(true);
    const b = createStore(dir);
    const got = b.load(ADDR, NOW);
    expect(got.map((s) => s.slot)).toEqual([10, 11]);
    expect(got[0].fa).toBe("123456789012345678901234567890"); // u128 survives as a string
  });

  it("rejects duplicates, going back in time and samples closer than the minimum gap", () => {
    const s = createStore(dir);
    expect(s.append(ADDR, mk(NOW - 100_000, 10), { nowMs: NOW })).toBe(true);
    expect(s.append(ADDR, mk(NOW - 100_000, 10), { nowMs: NOW })).toBe(false); // same slot and time
    expect(s.append(ADDR, mk(NOW - 200_000, 9), { nowMs: NOW })).toBe(false); // older
    expect(s.append(ADDR, mk(NOW - 95_000, 11), { nowMs: NOW })).toBe(false); // 5 s later: under the 15 s gap
    expect(s.append(ADDR, mk(NOW - 70_000, 12), { nowMs: NOW })).toBe(true);
    expect(s.count(ADDR)).toBe(2);
  });

  it("ignores corrupt lines and a torn last line, and repairs the file atomically", () => {
    const good1 = JSON.stringify(mk(NOW - 300_000, 1));
    const good2 = JSON.stringify(mk(NOW - 240_000, 2));
    writeFileSync(file(), [good1, "not json at all", '{"t":1}', JSON.stringify({ ...mk(NOW - 200_000, 3), fa: "12abc" }), good2, '{"t":17,"slot":9,"fa":"1'].join("\n"));
    const s = createStore(dir);
    expect(s.load(ADDR, NOW).map((x) => x.slot)).toEqual([1, 2]);
    // the file was rewritten clean (tmp + rename): only valid lines, final newline, no leftover tmp files
    const text = readFileSync(file(), "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.trim().split("\n")).toHaveLength(2);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    // and a new append starts on a fresh line
    expect(s.append(ADDR, mk(NOW - 120_000, 4), { nowMs: NOW })).toBe(true);
    expect(createStore(dir).load(ADDR, NOW).map((x) => x.slot)).toEqual([1, 2, 4]);
  });

  it("an unreadable or missing directory never throws", () => {
    const s = createStore(join(dir, "does", "not", "exist"));
    expect(() => s.append(ADDR, mk(NOW - 60_000, 1), { nowMs: NOW })).not.toThrow();
    expect(s.lastError).not.toBeNull(); // append failed on disk but the sample is kept in memory
    expect(s.count(ADDR)).toBe(1);
    const mem = createStore(null);
    expect(mem.append(ADDR, mk(NOW - 60_000, 1), { nowMs: NOW })).toBe(true);
    expect(mem.count(ADDR)).toBe(1);
  });

  it("parseSample validates shape", () => {
    expect(parseSample(JSON.stringify(mk(1, 2)))).not.toBeNull();
    expect(parseSample("")).toBeNull();
    expect(parseSample(JSON.stringify({ ...mk(1, 2), sp: -5 }))).toBeNull();
    expect(parseSample(JSON.stringify({ ...mk(1, 2), t: "x" }))).toBeNull();
  });
});

describe("retention", () => {
  it("drops samples older than 8 days and thins older-than-24h samples to one per 5 minutes", () => {
    const samples: FgSample[] = [];
    // 9 days of one sample per minute
    for (let t = NOW - 9 * 86400_000; t <= NOW; t += 60_000) samples.push(mk(t, samples.length + 1));
    const kept = applyRetention(samples, NOW);
    expect(kept[0].t).toBeGreaterThanOrEqual(NOW - RETENTION_MS);
    const recent = kept.filter((s) => s.t >= NOW - FULL_RES_MS);
    const old = kept.filter((s) => s.t < NOW - FULL_RES_MS);
    expect(recent.length).toBe(24 * 60 + 1); // full resolution within 24h
    // 7 days of 5-minute buckets (minus the last day) = 7 * 288 = 2016 (+/- the boundary bucket)
    expect(old.length).toBeGreaterThan(2000);
    expect(old.length).toBeLessThanOrEqual(2017);
    for (let i = 1; i < old.length; i++) expect(Math.floor(old[i].t / 300_000)).toBeGreaterThan(Math.floor(old[i - 1].t / 300_000)); // one per bucket
    for (let i = 1; i < kept.length; i++) expect(kept[i].t).toBeGreaterThan(kept[i - 1].t);
  });

  it("applies retention when loading and rewrites the file", () => {
    const lines: string[] = [];
    for (let d = 10; d >= 0; d--) lines.push(JSON.stringify(mk(NOW - d * 86400_000, 100 - d)));
    writeFileSync(file(), lines.join("\n") + "\n");
    const s = createStore(dir);
    const got = s.load(ADDR, NOW);
    expect(got.length).toBe(9); // days 8..0
    expect(readFileSync(file(), "utf8").trim().split("\n")).toHaveLength(9);
  });

  it("flush() compacts through a tmp file and leaves no tmp behind", () => {
    const s = createStore(dir);
    for (let i = 0; i < 5; i++) s.append(ADDR, mk(NOW - (5 - i) * 60_000, i + 1), { nowMs: NOW });
    s.flush(ADDR, NOW);
    expect(readdirSync(dir)).toEqual([`fg-${ADDR}.jsonl`]);
    expect(readFileSync(file(), "utf8").trim().split("\n")).toHaveLength(5);
  });
});

describe("state directory", () => {
  it("uses LVR_STATE_DIR (mode 0700), never a directory inside the repo or cwd", () => {
    const d = join(dir, "state");
    const r = resolveStateDir({ LVR_STATE_DIR: d, HOME: dir });
    expect(r.dir).toBe(d);
    expect(r.source).toBe("env");
    expect(statSync(d).mode & 0o777).toBe(0o700);
    const inside = resolveStateDir({ LVR_STATE_DIR: join(process.cwd(), "data", "state-x"), HOME: dir });
    expect(inside.dir).toBe(join(dir, ".lvr-shield")); // fell back to $HOME/.lvr-shield
    expect(inside.skipped[0]).toMatch(/inside the repo/);
  });

  it("defaults to $HOME/.lvr-shield, falls back to the temp dir when HOME is unusable", () => {
    const home = resolveStateDir({ HOME: dir });
    expect(home.dir).toBe(join(dir, ".lvr-shield"));
    expect(home.source).toBe("home");
    expect(statSync(home.dir!).mode & 0o777).toBe(0o700);
    const tmpExisted = existsSync(join(tmpdir(), "lvr-shield"));
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "a file, so a directory cannot be created under it");
    const fb = resolveStateDir({ HOME: blocked });
    expect(fb.source).toBe("tmp");
    expect(fb.dir).toBe(join(tmpdir(), "lvr-shield"));
    expect(fb.skipped.length).toBeGreaterThan(0);
    if (!tmpExisted) rmSync(join(tmpdir(), "lvr-shield"), { recursive: true, force: true });
  });
});
