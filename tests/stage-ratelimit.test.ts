import { describe, expect, it } from "vitest";
import { checkLimit, clientIp } from "../src/lib/ratelimit";

const store = () => ({ hits: new Map<string, number[]>(), all: [] as number[] });

describe("rate limiter", () => {
  it("allows 20 per minute per IP, then blocks with a retry hint", () => {
    const s = store();
    for (let i = 0; i < 20; i++) expect(checkLimit("1.2.3.4", 1000 + i, s).ok).toBe(true);
    const r = checkLimit("1.2.3.4", 2000, s);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.scope).toBe("ip");
      expect(r.retryAfterSeconds).toBeGreaterThan(0);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });
  it("is per IP and recovers after the window", () => {
    const s = store();
    for (let i = 0; i < 20; i++) checkLimit("a", 1000, s);
    expect(checkLimit("a", 1001, s).ok).toBe(false);
    expect(checkLimit("b", 1001, s).ok).toBe(true);
    expect(checkLimit("a", 1000 + 60_001, s).ok).toBe(true);
  });
  it("has a global ceiling across IPs", () => {
    const s = store();
    for (let i = 0; i < 10; i++) expect(checkLimit(`ip${i}`, 5000, s, 20, 10).ok).toBe(true);
    const r = checkLimit("ip-new", 5001, s, 20, 10);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.scope).toBe("global");
  });
  it("uses the first x-forwarded-for hop", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1, 127.0.0.1" }))).toBe("203.0.113.9");
    expect(clientIp(new Headers({ "x-real-ip": "198.51.100.2" }))).toBe("198.51.100.2");
    expect(clientIp(new Headers())).toBe("unknown");
  });
});
