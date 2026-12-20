import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const CLIENT_ID = (Deno.env.get("WHOOP_CLIENT_ID") ?? "").trim();
const CLIENT_SECRET = (Deno.env.get("WHOOP_CLIENT_SECRET") ?? "").trim();
const APP_URL = Deno.env.get("APP_URL") ?? "https://msynegal47.github.io/lifehq/";
const REDIRECT = `${SB_URL}/functions/v1/whoop-auth`;
const SCOPES = "read:recovery read:cycles read:sleep read:workout read:profile read:body_measurement offline";

const admin = createClient(SB_URL, SERVICE);
const cors = {
  "Access-Control-Allow-Origin": new URL(APP_URL).origin,
  "Access-Control-Allow-Headers": "authorization, content-type, apikey",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const url = new URL(req.url);

  // Step 1: app asks for the Whoop consent URL (needs the user's session JWT)
  if (url.searchParams.get("action") === "start") {
    const jwt = (req.headers.get("authorization") ?? "").replace("Bearer ", "");
    const { data: { user } } = await createClient(SB_URL, ANON).auth.getUser(jwt);
    if (!user) return json({ error: "unauthorized" }, 401);
    const state = crypto.randomUUID().replaceAll("-", "");
    await admin.from("oauth_state").delete().lt("created_at", new Date(Date.now() - 3600_000).toISOString());
    await admin.from("oauth_state").insert({ state, user_id: user.id });
    const q = new URLSearchParams({
      client_id: CLIENT_ID, redirect_uri: REDIRECT, response_type: "code", scope: SCOPES, state,
    });
    return json({ url: `https://api.prod.whoop.com/oauth/oauth2/auth?${q}` });
  }

  // Step 2: Whoop redirects back here with ?code&state. Tokens stay server-side.
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return new Response("missing code/state", { status: 400 });

  const { data: st } = await admin.from("oauth_state").select("user_id,created_at").eq("state", state).maybeSingle();
  if (!st || Date.now() - new Date(st.created_at).getTime() > 600_000) {
    return Response.redirect(`${APP_URL}?whoop=expired`, 302);
  }
  await admin.from("oauth_state").delete().eq("state", state);

  const res = await fetch("https://api.prod.whoop.com/oauth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, redirect_uri: REDIRECT,
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
    }),
  });
  if (!res.ok) {
    console.error("token exchange failed", res.status);
    return Response.redirect(`${APP_URL}?whoop=error`, 302);
  }
  const t = await res.json();
  await admin.from("whoop_tokens").upsert({
    user_id: st.user_id,
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString(),
    scope: t.scope,
    updated_at: new Date().toISOString(),
  });
  return Response.redirect(`${APP_URL}?whoop=connected`, 302);
});
