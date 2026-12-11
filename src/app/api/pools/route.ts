import { getBoard } from "@/lib/boardData";
import { handle, json } from "@/lib/http";

export const maxDuration = 60;

// The board. Served stale-while-revalidate from src/lib/boardData.ts: a request never waits on a rebuild while a previous body exists, and `asOf` is the
// time that body was built (`refresh` carries its age and the last refresh error).
export async function GET() {
  try {
    return json(await getBoard(), { cacheSeconds: 30 });
  } catch (e) {
    return handle(e);
  }
}
