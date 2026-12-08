// 키탑 업무 — 푸시 알림 발송 (DB 트리거가 pg_net으로 호출)
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

let cfg: Record<string, string> | null = null;
async function settings() {
  if (cfg) return cfg;
  const { data, error } = await sb.from("settings").select("key,value").in("key", ["vapid_public", "vapid_private", "notify_secret"]);
  if (error) throw error;
  cfg = Object.fromEntries((data ?? []).map((r) => [r.key, r.value]));
  webpush.setVapidDetails("mailto:jongseoyoon@keytopgrowth.com", cfg.vapid_public, cfg.vapid_private);
  return cfg;
}

Deno.serve(async (req) => {
  try {
    const s = await settings();
    if (req.headers.get("x-notify-secret") !== s.notify_secret) return new Response("forbidden", { status: 403 });
    const { to = {}, title, body, tab } = await req.json();

    // 받을 사람: role(owner) 또는 staff id 목록, 보낸 사람 본인(except)은 제외
    let ids: string[] = [];
    if (to.role) {
      const { data } = await sb.from("staff").select("id").eq("role", to.role).eq("active", true);
      ids = (data ?? []).map((r) => r.id);
    }
    if (Array.isArray(to.staff)) ids.push(...to.staff);
    ids = [...new Set(ids)].filter((id) => id && id !== to.except);
    if (!ids.length) return Response.json({ sent: 0 });

    // 원장 앱 아이콘 배지 숫자: 미완료 할일 + 대기 중 구매요청
    let badge: number | undefined;
    if (to.role === "owner") {
      const [{ count: t }, { count: r }] = await Promise.all([
        sb.from("tasks").select("id", { count: "exact", head: true }).eq("status", "open").is("deleted_at", null),
        sb.from("requests").select("id", { count: "exact", head: true }).eq("status", "requested").is("deleted_at", null),
      ]);
      badge = (t ?? 0) + (r ?? 0);
    }

    const { data: subs } = await sb.from("push_subs").select("id,endpoint,p256dh,auth").in("staff_id", ids);
    const payload = JSON.stringify({ title, body, tab, badge });
    let sent = 0;
    await Promise.all((subs ?? []).map(async (x) => {
      try {
        await webpush.sendNotification({ endpoint: x.endpoint, keys: { p256dh: x.p256dh, auth: x.auth } }, payload, { TTL: 60 * 60 * 12, urgency: "high" });
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await sb.from("push_subs").delete().eq("id", x.id); // 만료된 구독 정리
        else console.error("push fail", code, (e as Error).message);
      }
    }));
    return Response.json({ sent, targets: ids.length, subs: subs?.length ?? 0 });
  } catch (e) {
    console.error(e);
    return new Response(String((e as Error).message ?? e), { status: 500 });
  }
});
