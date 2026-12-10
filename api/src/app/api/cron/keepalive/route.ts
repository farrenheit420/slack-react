import { NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Daily Vercel cron (see vercel.json). Supabase pauses free-tier projects
 * after ~7 days without activity, which breaks Slack connect for everyone.
 * One real query a day counts as activity and keeps the project awake.
 *
 * It can't wake a project that's already paused — that has to be done
 * from the Supabase dashboard.
 *
 * When CRON_SECRET is set in Vercel, Vercel sends it as a bearer token and
 * only those requests are accepted.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret && request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const started = Date.now();
  const { error } = await getSupabase()
    .from("slack_connections")
    .select("team_id")
    .limit(1);

  if (error) {
    // Non-2xx shows up as a failed run in Vercel's cron logs.
    console.error("[keepalive] Supabase query failed:", error);
    return NextResponse.json({ ok: false }, { status: 503 });
  }

  return NextResponse.json({ ok: true, ms: Date.now() - started });
}
