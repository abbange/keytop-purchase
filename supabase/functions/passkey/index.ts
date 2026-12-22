// 키탑 워크스페이스 — 지문·얼굴 인증(패스키)
//  급여명세서는 본인이 등록한 휴대폰에서 지문·얼굴(또는 휴대폰 잠금)로 확인해야만 열린다.
//  - reg_options / reg_verify   : 이 휴대폰 등록 (직원 1대, 비밀번호를 방금 넣은 세션에서만)
//  - auth_options / auth_verify : 확인 → 이 로그인 세션에만 5분짜리 열람 허용(pk_grants)을 남김
//  원장 금고: 원장이 등록한 기기(휴대폰·PC)로 확인하면 그 세션에 2분짜리 'vault' 허용을 남긴다.
//    금고 열쇠 자체는 기기 비밀값(PRF)으로 감싸 브라우저에서만 풀린다. 서버는 풀 수 없다.
//  로그인: login_* (휴대폰 지문·얼굴 로그인), qr_* (PC 화면의 QR을 휴대폰으로 찍어 승인). 비밀번호 로그인은 그대로 있다.
//  검증은 공개 라이브러리 SimpleWebAuthn이 하고, DB는 서비스 롤 전용 SQL 함수(_pk_*)로만 건드린다.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { Fail, handle, handlePublic, PUBLIC_ACTIONS, type Store } from "./core.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CFG = { rpID: "keytopgrowth.com", rpName: "키탑 워크스페이스", origins: ["https://keytopgrowth.com", "https://www.keytopgrowth.com"] };
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

function jwtPayload(token: string) {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch { return {}; }
}
async function call(fn: string, args: Record<string, unknown>) {
  const { data, error } = await admin.rpc(fn, args);
  if (error) throw new Error(fn + ": " + error.message);
  return data;
}
const store: Store = {
  ctx: (u, s) => call("_pk_ctx", { p_user: u, p_session: s }),
  putChallenge: (u, k, c, p) => call("_pk_challenge_put", { p_user: u, p_kind: k, p_challenge: c, p_purpose: p }),
  takeChallenge: (u, k) => call("_pk_challenge_take", { p_user: u, p_kind: k }),
  addCred: (u, s, c) => call("_pk_cred_add", { p_user: u, p_session: s, p: c }),
  authOk: (u, s, id, n, p) => call("_pk_auth_ok", { p_user: u, p_session: s, p_cred_id: id, p_counter: n, p_purpose: p }),
  lrNew: (k, pk, l, ip) => call("_pk_lr_new", { p_kind: k, p_poll_key: pk, p_label: l, p_ip: ip }),
  lrGet: (id) => call("_pk_lr_get", { p_id: id }),
  lrChallenge: (id, c) => call("_pk_lr_challenge", { p_id: id, p_challenge: c }),
  credLookup: (id) => call("_pk_cred_lookup", { p_cred_id: id }),
  lrApprove: (id, k, u, c, n, code) => call("_pk_lr_approve", { p_id: id, p_kind: k, p_user: u, p_cred_id: c, p_counter: n, p_code: code }),
  lrTake: (id, pk) => call("_pk_lr_take", { p_id: id, p_poll_key: pk }),
  loginTicket: (id) => call("_pk_login_ticket", { p_id: id }),
  loginMark: (u, s, id, t) => call("_pk_login_mark", { p_user: u, p_session: s, p_id: id, p_ticket: t }),
  lrCancel: (id, pk) => call("_pk_lr_cancel", { p_id: id, p_poll_key: pk }),
  // 검증이 끝난 계정에만 일회용 로그인 토큰을 만든다(메일은 보내지 않음). 브라우저가 verifyOtp로 세션으로 바꾼다.
  mint: async (email) => {
    const { data, error } = await admin.auth.admin.generateLink({ type: "magiclink", email });
    const t = data?.properties?.hashed_token;
    if (error || !t) throw new Error("mint: " + (error?.message ?? "no token"));
    return t;
  },
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "BAD_METHOD" }, 405);
  try {
    const body = await req.json().catch(() => ({}));
    const ua = req.headers.get("user-agent") ?? "";
    // 휴대폰 전용은 '정책'이다(UA는 본인이 바꿀 수 있음). 실제 잠금은 등록 기기의 서명 검증이 한다.
    const mobile = /Android|iPhone|iPad|iPod/i.test(ua) || (body.touch === true && /Macintosh/.test(ua));
    // 로그인(지문 로그인·QR 승인)은 세션 없이 부른다. 누구인지는 등록 기기의 서명으로만 정해진다.
    if (PUBLIC_ACTIONS.includes(String(body.action ?? ""))) {
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
      return json(await handlePublic(store, CFG, { ua, ip, mobile }, body));
    }
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: who } = await admin.auth.getUser(token);
    const sid = String(jwtPayload(token).session_id ?? "");
    if (!who?.user || !UUID.test(sid)) return json({ error: "AUTH" }, 401);
    return json(await handle(store, CFG, { user_id: who.user.id, session_id: sid, ua, mobile }, body));
  } catch (e) {
    if (e instanceof Fail) return json({ error: e.code }, e.status);
    console.error("passkey", e);
    return json({ error: "SERVER" }, 500);
  }
});
