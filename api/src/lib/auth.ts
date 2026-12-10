import { bearerFromHeader, hashToken } from "./crypto";
import { databaseError } from "./errors";
import { getSupabase, SlackConnection } from "./supabase";

export async function getConnectionFromRequest(
  request: Request
): Promise<SlackConnection | null> {
  const token =
    bearerFromHeader(request.headers.get("authorization")) ||
    new URL(request.url).searchParams.get("session");
  if (!token) return null;

  return getConnectionFromSessionToken(token);
}

export async function getConnectionFromSessionToken(
  token: string
): Promise<SlackConnection | null> {
  const supabase = getSupabase();
  const tokenHash = hashToken(token);
  const { data, error } = await supabase
    .from("slack_connections")
    .select("team_id, team_name, access_token, session_token_hash, tier")
    .eq("session_token_hash", tokenHash)
    .maybeSingle();

  // A database failure must not look like a bad session: a 401 makes the
  // plugin clear its stored connection, logging the user out during an outage.
  if (error) throw databaseError("look up session", error);
  if (!data) return null;
  return data as SlackConnection;
}

export async function upsertConnection(input: {
  teamId: string;
  teamName: string;
  accessToken: string;
  sessionTokenHash: string;
}): Promise<void> {
  const supabase = getSupabase();

  // Preserve existing tier on reconnect; default new workspaces to free.
  const { data: existing, error: lookupError } = await supabase
    .from("slack_connections")
    .select("tier")
    .eq("team_id", input.teamId)
    .maybeSingle();

  // Without this check a failed lookup would silently downgrade a pro workspace to free.
  if (lookupError) throw databaseError("look up connection tier", lookupError);

  const { error } = await supabase.from("slack_connections").upsert(
    {
      team_id: input.teamId,
      team_name: input.teamName,
      access_token: input.accessToken,
      session_token_hash: input.sessionTokenHash,
      tier: existing?.tier === "pro" ? "pro" : "free",
      updated_at: new Date().toISOString(),
    },
    { onConflict: "team_id" }
  );

  if (error) {
    throw databaseError("save connection", error);
  }
}
