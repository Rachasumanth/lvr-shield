import type { NextRequest } from "next/server";
import { boardResponse } from "@/lib/modelApi";

export const maxDuration = 60;

// The board. Served stale-while-revalidate from src/lib/boardData.ts: a request never waits on a rebuild while a previous body exists, and `asOf` is the
// time that body was built (`refresh` carries its age and the last refresh error).
// ?size=1000|5000|10000|50000 (default 5000) adds `pools[].sized`: the yield for a deposit of that size, derived from the cached snapshots by pure math
// (no rebuild). Any other value is a 400.
export const GET = (req: NextRequest) => boardResponse(req.nextUrl.searchParams);
