import { NextRequest } from "next/server";

import { DESK_CACHE, readGapChase } from "@/lib/shadow/read-desk";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * TEST / SHADOW gap-up chase checker.
 * GET                 → today's stored verdicts (refreshed by /api/shadow/tick about every 15 min).
 * GET ?day=YYYY-MM-DD → stored log for that day (study routine: save as study/gap-chase-YYYY-MM-DD.json).
 * Flags only — never changes live picks. This route does not recompute and does not start a tick.
 */
export async function GET(request: NextRequest) {
  const day = request.nextUrl.searchParams.get("day");
  try {
    const view = await readGapChase(day);
    return Response.json(view, { headers: DESK_CACHE });
  } catch (error) {
    return Response.json({ mode: "test", error: error instanceof Error ? error.message.slice(0, 200) : "failed" }, { status: 500 });
  }
}
