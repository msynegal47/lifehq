import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const CLIENT_ID = (Deno.env.get("WHOOP_CLIENT_ID") ?? "").trim();
const CLIENT_SECRET = (Deno.env.get("WHOOP_CLIENT_SECRET") ?? "").trim();
const APP_URL = Deno.env.get("APP_URL") ?? "https://msynegal47.github.io/lifehq/";
const API = "https://api.prod.whoop.com/developer/v2";

const admin = createClient(SB_URL, SERVICE);
const cors = {
  "Access-Control-Allow-Origin": new URL(APP_URL).origin,
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-cron-key",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// Arizona has no DST: fixed UTC-7
const phxDay = (iso: string) => new Date(new Date(iso).getTime() - 7 * 3600_000).toISOString().slice(0, 10);
const min = (ms?: number) => (ms == null ? null : Math.round(ms / 60000));

async function accessToken(userId: string): Promise<string | null> {
  const { data: t } = await admin.from("whoop_tokens").select("*").eq("user_id", userId).maybeSingle();
  if (!t) return null;
  if (new Date(t.expires_at).getTime() - Date.now() > 60_000) return t.access_token;
  const res = await fetch("https://api.prod.whoop.com/oauth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", refresh_token: t.refresh_token,
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope: "offline",
    }),
  });
  if (!res.ok) { console.error("refresh failed", res.status); return null; }
  const n = await res.json();
  // Refresh tokens rotate: always persist the new one
  await admin.from("whoop_tokens").update({
    access_token: n.access_token,
    refresh_token: n.refresh_token ?? t.refresh_token,
    expires_at: new Date(Date.now() + n.expires_in * 1000).toISOString(),
    updated_at: new Date().toISOString(),
  }).eq("user_id", userId);
  return n.access_token;
}

async function pull(path: string, token: string, start: string) {
  const out: any[] = [];
  let next: string | undefined;
  for (let i = 0; i < 20; i++) {
    const q = new URLSearchParams({ limit: "25", start });
    if (next) q.set("nextToken", next);
    const r = await fetch(`${API}${path}?${q}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`${path} ${r.status}`);
    const j = await r.json();
    out.push(...(j.records ?? []));
    next = j.next_token;
    if (!next) break;
  }
  return out;
}

async function syncUser(userId: string, days: number) {
  const token = await accessToken(userId);
  if (!token) return { user: userId, skipped: "not connected" };
  const start = new Date(Date.now() - days * 86400_000).toISOString();
  const [rec, slp, cyc, wo] = await Promise.all([
    pull("/recovery", token, start), pull("/activity/sleep", token, start),
    pull("/cycle", token, start), pull("/activity/workout", token, start),
  ]);
  const synced_at = new Date().toISOString();

  const recovery = rec.filter((r) => r.score_state === "SCORED").map((r) => ({
    user_id: userId, day: phxDay(r.created_at),
    recovery_score: r.score.recovery_score, hrv_ms: r.score.hrv_rmssd_milli,
    rhr: r.score.resting_heart_rate, spo2: r.score.spo2_percentage, skin_temp_c: r.score.skin_temp_celsius,
    raw: r, synced_at,
  }));
  const sleep = slp.filter((s) => s.score_state === "SCORED" && !s.nap).map((s) => ({
    user_id: userId, day: phxDay(s.end),
    performance_pct: s.score.sleep_performance_percentage, efficiency_pct: s.score.sleep_efficiency_percentage,
    total_sleep_min: min(s.score.stage_summary.total_light_sleep_time_milli + s.score.stage_summary.total_slow_wave_sleep_time_milli + s.score.stage_summary.total_rem_sleep_time_milli),
    rem_min: min(s.score.stage_summary.total_rem_sleep_time_milli),
    deep_min: min(s.score.stage_summary.total_slow_wave_sleep_time_milli),
    light_min: min(s.score.stage_summary.total_light_sleep_time_milli),
    awake_min: min(s.score.stage_summary.total_awake_time_milli),
    disturbances: s.score.stage_summary.disturbance_count, respiratory_rate: s.score.respiratory_rate,
    raw: s, synced_at,
  }));
  const cycle = cyc.filter((c) => c.score_state === "SCORED").map((c) => ({
    user_id: userId, day: phxDay(c.start),
    strain: c.score.strain, kilojoule: c.score.kilojoule,
    avg_hr: c.score.average_heart_rate, max_hr: c.score.max_heart_rate, raw: c, synced_at,
  }));
  const workout = wo.filter((w) => w.score_state === "SCORED").map((w) => ({
    user_id: userId, whoop_id: String(w.id), day: phxDay(w.start), sport: w.sport_name,
    strain: w.score.strain, avg_hr: w.score.average_heart_rate, max_hr: w.score.max_heart_rate,
    kilojoule: w.score.kilojoule, duration_min: min(new Date(w.end).getTime() - new Date(w.start).getTime()),
    raw: w, synced_at,
  }));

  // Latest record per day wins (dedupe before upsert)
  const last = <T extends { day: string }>(rows: T[]) => [...new Map(rows.map((r) => [r.day, r])).values()];
  const ups = (table: string, rows: any[], onConflict: string) =>
    rows.length ? admin.from(table).upsert(rows, { onConflict }) : Promise.resolve({ error: null });
  const results = await Promise.all([
    ups("whoop_recovery", last(recovery), "user_id,day"),
    ups("whoop_sleep", last(sleep), "user_id,day"),
    ups("whoop_cycle", last(cycle), "user_id,day"),
    ups("whoop_workout", workout, "user_id,whoop_id"),
  ]);
  const err = results.find((r: any) => r.error);
  if (err) throw new Error((err as any).error.message);
  return { user: userId, recovery: recovery.length, sleep: sleep.length, cycle: cycle.length, workouts: workout.length };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));
    const days = Math.min(Number(body.days) || 3, 60);

    // Cron path: shared key lives in a private table, never leaves the DB
    const cronKey = req.headers.get("x-cron-key");
    if (cronKey) {
      const { data } = await admin.from("cron_key").select("key").eq("id", 1).maybeSingle();
      if (!data || data.key !== cronKey) return json({ error: "unauthorized" }, 401);
      const { data: users } = await admin.from("whoop_tokens").select("user_id");
      const out = [];
      for (const u of users ?? []) out.push(await syncUser(u.user_id, days));
      return json({ ok: true, out });
    }

    // Manual refresh path: user's own session
    const jwt = (req.headers.get("authorization") ?? "").replace("Bearer ", "");
    const { data: { user } } = await createClient(SB_URL, ANON).auth.getUser(jwt);
    if (!user) return json({ error: "unauthorized" }, 401);
    return json({ ok: true, ...(await syncUser(user.id, days)) });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error).message) }, 500);
  }
});
