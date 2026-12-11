// Request handling for /api/positions, kept free of "@/" imports so tests can run it without the Next bundler.
import { json } from "./http";
import { rateLimited } from "./ratelimit";
import { safeFail } from "./simulate";
import { validAddress } from "./stage";
import type { PositionsResponse } from "./positions";

/** Rate limit (shared 20/min/IP counter), validate the owner at the trust boundary, load (cached 30 s per owner), and scrub any error. */
export async function positionsResponse(req: { headers: Headers }, ownerRaw: unknown, load: (owner: string) => Promise<PositionsResponse>) {
  const limited = rateLimited(req);
  if (limited) return limited;
  try {
    const owner = validAddress(ownerRaw, "owner");
    return json(await load(owner), { cacheSeconds: 30 });
  } catch (e) {
    return safeFail(e);
  }
}
