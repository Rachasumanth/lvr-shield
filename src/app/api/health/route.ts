import { healthResponse } from "@/lib/health";

export const maxDuration = 30;

export const GET = (req: Request) => healthResponse(req);
