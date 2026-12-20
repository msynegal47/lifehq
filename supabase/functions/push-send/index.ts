import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const APP_URL = Deno.env.get("APP_URL") ?? "https://msynegal47.github.io/lifehq/";
const admin = createClient(SB_URL, SERVICE);
const cors = {
  "Access-Control-Allow-Origin": new URL(APP_URL).origin,
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-cron-key",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// Arizona has no DST: fixed UTC-7
const phxNow = () => new Date(Date.now() - 7 * 3600_000);
const phxDay = () => phxNow().toISOString().slice(0, 10);
const dayOfYear = () => {
  const d = phxNow(), y = d.getUTCFullYear();
  return Math.floor((Date.UTC(y, d.getUTCMonth(), d.getUTCDate()) - Date.UTC(y, 0, 0)) / 864e5);
};

async function compose(userId: string, slot: string) {
  const day = phxDay();
  const [w, c, h, r] = await Promise.all([
    admin.from("water_log").select("oz").eq("user_id", userId).eq("day", day),
    admin.from("caffeine_log").select("mg,logged_at").eq("user_id", userId).eq("day", day),
    admin.from("habit_log").select("habit").eq("user_id", userId).eq("day", day).eq("done", true),
    admin.from("whoop_recovery").select("recovery_score").eq("user_id", userId).eq("day", day).maybeSingle(),
  ]);
  const oz = Math.round((w.data ?? []).reduce((a, x) => a + Number(x.oz), 0));
  const mg = Math.round((c.data ?? []).reduce((a, x) => a + Number(x.mg), 0));
  const habits = (h.data ?? []).length;
  const n = dayOfYear();
  if (slot === "morning") {
    const rec = r.data ? ` Recovery ${Math.round(r.data.recovery_score)}%.` : "";
    return { title: "Morning", body: `Weigh in, then log the day. Day ${n} of 365.${rec}` };
  }
  if (slot === "noon") {
    return { title: "Noon check", body: `Water ${oz}/120 oz. Caffeine ${mg} mg so far, cutoff is now. Log anything you missed.` };
  }
  return { title: "7 pm close out", body: `${habits} of 6 habits, ${oz} oz water. Kitchen closes at 8, brain dump at 9, bed by 9.` };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({});
  const { data: key } = await admin.from("cron_key").select("key").eq("id", 1).maybeSingle();
  const isCron = !!key && req.headers.get("x-cron-key") === key.key;
  const body = await req.json().catch(() => ({}));
  const slot = ["morning", "noon", "evening", "test"].includes(body.slot) ? body.slot : "evening";

  let userIds: string[] = [];
  if (isCron && slot !== "test") {
    const { data } = await admin.from("push_subscription").select("user_id");
    userIds = [...new Set((data ?? []).map((x) => x.user_id))];
  } else {
    // user-initiated test: only to their own devices
    const jwt = (req.headers.get("authorization") ?? "").replace("Bearer ", "");
    const { data: u } = await createClient(SB_URL, ANON).auth.getUser(jwt);
    if (!u?.user) return json({ error: "unauthorized" }, 401);
    userIds = [u.user.id];
  }

  const { data: cfg } = await admin.from("push_config").select("*").eq("id", 1).single();
  webpush.setVapidDetails("mailto:noreply@example.com", cfg.public_key, cfg.private_key);

  let sent = 0, dead = 0, failed = 0;
  for (const uid of userIds) {
    const msg = slot === "test"
      ? { title: "Life HQ", body: "Reminders are on. You will get a nudge at 7, noon and 7." }
      : await compose(uid, slot);
    const { data: subs } = await admin.from("push_subscription").select("*").eq("user_id", uid);
    for (const s of subs ?? []) {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify({ ...msg, url: APP_URL, tag: slot }),
          { TTL: 3600 },
        );
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) { dead++; await admin.from("push_subscription").delete().eq("id", s.id); }
        else { failed++; console.error("push failed", code, String(e)); }
      }
    }
  }
  return json({ ok: true, slot, sent, dead, failed });
});
