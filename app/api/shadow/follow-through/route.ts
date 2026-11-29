import { NextRequest } from "next/server";

import { DESK_CACHE, readFollowThrough } from "@/lib/shadow/read-desk";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** TEST / SHADOW. GET → today's stored log (updated by /api/shadow/tick). GET ?day=YYYY-MM-DD → that day's log. */
export async function GET(request: NextRequest) {
  const day = request.nextUrl.searchParams.get("day");
  try {
    const view = await readFollowThrough(day);
    return Response.json(view, { headers: DESK_CACHE });
  } catch (error) {
    return Response.json({ mode: "test", error: error instanceof Error ? error.message.slice(0, 200) : "failed" }, { status: 500 });
  }
}
