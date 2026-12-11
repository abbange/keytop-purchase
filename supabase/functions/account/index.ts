// 키탑 워크스페이스 — 로그인 계정 관리
//  - legacy_names / migrate : 기존 이름+PIN 사용자가 아이디·비밀번호 계정을 만드는 전환 경로 (5회 실패 시 15분 잠금)
//  - set                    : 원장이 직원 계정을 만들거나 아이디·비밀번호를 재설정 (원장 OTP 등록 시 aal2 필요)
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(URL_, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const DOMAIN = "staff.keytopgrowth.com";
const ID_RE = /^[a-z0-9._-]{3,20}$/;
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const fail = (msg: string, status = 400) => json({ error: msg }, status);
const emailOf = (id: string) => `${id}@${DOMAIN}`;
const pwOk = (p: unknown) => typeof p === "string" && p.length >= 8 && p.length <= 72;

function jwtPayload(token: string) {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch { return {}; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json();
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";

    if (body.action === "legacy_names") {
      const { data } = await admin.from("staff").select("id,name").eq("active", true).eq("hidden", false).is("user_id", null).not("name", "like", "\\_%").order("sort");
      return json({ staff: data ?? [] });
    }

    if (body.action === "migrate") {
      const { staff_id, pin, login_id, password } = body;
      if (!staff_id || !pin) return fail("이름과 PIN을 입력하세요");
      if (!ID_RE.test(login_id ?? "")) return fail("아이디는 영문 소문자·숫자·. _ - 3~20자");
      if (!pwOk(password)) return fail("비밀번호는 8자 이상");
      const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      const { count } = await admin.from("auth_fails").select("id", { count: "exact", head: true }).or(`staff_id.eq.${staff_id},ip.eq.${ip}`).gte("at", since);
      if ((count ?? 0) >= 5) return fail("PIN을 여러 번 틀려 15분간 잠겼습니다", 429);
      const { data: ok } = await admin.rpc("legacy_pin_ok", { p_staff: staff_id, p_pin: String(pin) });
      if (!ok) { await admin.from("auth_fails").insert({ staff_id, ip }); return fail("PIN이 맞지 않습니다", 401); }
      const { data: taken } = await admin.from("staff").select("id").eq("login_id", login_id).maybeSingle();
      if (taken) return fail("이미 쓰고 있는 아이디입니다");
      const { data: u, error } = await admin.auth.admin.createUser({ email: emailOf(login_id), password, email_confirm: true, app_metadata: { staff_id } });
      if (error) return fail(error.message);
      const { error: e2 } = await admin.from("staff").update({ user_id: u.user.id, login_id }).eq("id", staff_id).is("user_id", null);
      if (e2) { await admin.auth.admin.deleteUser(u.user.id); return fail(e2.message); }
      return json({ ok: true });
    }

    if (body.action === "set") {
      const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      const { data: who } = await admin.auth.getUser(token);
      if (!who?.user) return fail("로그인이 필요합니다", 401);
      const { data: me } = await admin.from("staff").select("id,role,active").eq("user_id", who.user.id).maybeSingle();
      if (!me || me.role !== "owner" || !me.active) return fail("원장만 할 수 있습니다", 403);
      const { data: f } = await admin.auth.admin.mfa.listFactors({ userId: who.user.id });
      if ((f?.factors ?? []).some((x: { status: string }) => x.status === "verified") && jwtPayload(token).aal !== "aal2") return fail("OTP 인증이 필요합니다", 403);

      let { staff_id, name, login_id, password, active } = body;
      if (login_id != null && !ID_RE.test(login_id)) return fail("아이디는 영문 소문자·숫자·. _ - 3~20자");
      if (password != null && password !== "" && !pwOk(password)) return fail("비밀번호는 8자 이상");
      if (!staff_id) {
        if (!name?.trim() || !login_id || !password) return fail("이름·아이디·비밀번호를 모두 넣어 주세요");
        const rnd = crypto.randomUUID();
        const { data: hash } = await admin.rpc("hash_unused_pin", { p: rnd });
        const { data: ns, error } = await admin.from("staff").insert({ name: name.trim(), role: "staff", pin_hash: hash ?? rnd, sort: 100 }).select("id").single();
        if (error) return fail(error.message);
        staff_id = ns.id;
      }
      const { data: st } = await admin.from("staff").select("id,user_id,login_id,role").eq("id", staff_id).single();
      if (!st) return fail("직원을 찾을 수 없습니다", 404);
      if (active === false) {
        if (st.role === "owner") return fail("원장 계정은 비활성화할 수 없습니다");
        if (st.user_id) await admin.auth.admin.updateUserById(st.user_id, { ban_duration: "876000h" });
        await admin.from("staff").update({ active: false }).eq("id", staff_id);
        return json({ ok: true });
      }
      if (login_id && login_id !== st.login_id) {
        const { data: taken } = await admin.from("staff").select("id").eq("login_id", login_id).maybeSingle();
        if (taken) return fail("이미 쓰고 있는 아이디입니다");
      }
      if (st.user_id) {
        const patch: Record<string, unknown> = {};
        if (login_id && login_id !== st.login_id) { patch.email = emailOf(login_id); patch.email_confirm = true; }
        if (password) patch.password = password;
        if (Object.keys(patch).length) { const { error } = await admin.auth.admin.updateUserById(st.user_id, patch); if (error) return fail(error.message); }
        if (login_id) await admin.from("staff").update({ login_id }).eq("id", staff_id);
      } else {
        if (!login_id || !password) return fail("처음 만드는 계정은 아이디와 비밀번호가 필요합니다");
        const { data: u, error } = await admin.auth.admin.createUser({ email: emailOf(login_id), password, email_confirm: true, app_metadata: { staff_id } });
        if (error) return fail(error.message);
        await admin.from("staff").update({ user_id: u.user.id, login_id }).eq("id", staff_id);
      }
      return json({ ok: true, staff_id });
    }
    return fail("unknown action");
  } catch (e) {
    console.error(e);
    return fail(String((e as Error).message ?? e), 500);
  }
});
