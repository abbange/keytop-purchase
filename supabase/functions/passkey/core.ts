// 키탑 워크스페이스 — 지문·얼굴 인증(패스키) 등록·확인의 순수 로직
// DB는 store로 주입받는다(실서버: index.ts의 서비스 롤 RPC, 시험: 메모리 store).
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "npm:@simplewebauthn/server@14.2.0";
import { isoBase64URL } from "npm:@simplewebauthn/server@14.2.0/helpers";

export type Cred = { cred_id: string; public_key: string; counter: number; transports: string[] | null };
export type Ctx = { staff_id: string; name: string; login_id: string | null; role: string; otp_fresh?: boolean; session_age: number | null; creds: Cred[] };
export type Who = { user_id: string; session_id: string; ua: string; mobile: boolean };
export type Cfg = { rpID: string; rpName: string; origins: string[] };
export type Store = {
  ctx(user: string, session: string): Promise<Ctx | null>;
  putChallenge(user: string, kind: "reg" | "auth", challenge: string, purpose: string | null): Promise<void>;
  takeChallenge(user: string, kind: "reg" | "auth"): Promise<{ challenge: string; purpose: string | null } | null>;
  addCred(user: string, session: string, c: Record<string, unknown>): Promise<void>;
  authOk(user: string, session: string, cred_id: string, counter: number, purpose: string): Promise<void>;
  // ---- 로그인(세션이 아직 없는 상태에서 부름) ----
  lrNew(kind: "self" | "qr", pollKey: string | null, label: string, ip: string): Promise<{ id: string; code: string | null }>;
  lrGet(id: string): Promise<{ kind: string; challenge: string | null; pc_label: string | null; choices: string[] | null; status: string } | null>;
  lrChallenge(id: string, challenge: string): Promise<void>;
  credLookup(cred_id: string): Promise<(Cred & { user_id: string; name: string }) | null>;
  lrApprove(id: string, kind: "self" | "qr", user: string, cred_id: string, counter: number, code: string | null): Promise<{ email?: string; name?: string; error?: string }>;
  lrTake(id: string, pollKey: string): Promise<{ status: string; email?: string }>;
  lrCancel(id: string, pollKey: string): Promise<void>;
  loginTicket(id: string): Promise<string | null>;   // 로그인 직후 세션에 "지문·얼굴 확인됨"을 붙일 일회용 표
  loginMark(user: string, session: string, id: string, ticket: string): Promise<boolean>;
  mint(email: string): Promise<string>;   // 그 계정의 일회용 로그인 토큰(브라우저가 세션으로 바꿈)
};
export class Fail extends Error {
  constructor(public code: string, public status = 400) { super(code); }
}

const PURPOSES = ["payslip", "vault"];  // 인증으로 열 수 있는 것: 직원 급여명세서(휴대폰만), 원장 금고(원장 기기)
const REG_FRESH_S = 300;                // 직원 기기 등록은 비밀번호를 방금(5분 안) 넣은 세션에서만
// 원장 기기(휴대폰)는 등록하면 OTP 없이 로그인할 수 있게 되므로, 등록할 때 30분 안의 OTP 확인이 반드시 필요하다.
const maxCreds = (role: string) => (role === "owner" ? 5 : 1);
const enc = new TextEncoder();

function label(ua: string, mobile: boolean) {
  const a = /Android [\d.]+; ([^;)]+)/.exec(ua);
  if (a) return ("Android " + a[1].trim()).slice(0, 40);
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (mobile && /Macintosh/.test(ua))) return "iPad";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  return mobile ? "휴대폰" : "PC";
}

export async function handle(store: Store, cfg: Cfg, who: Who, body: Record<string, unknown>) {
  const ctx = await store.ctx(who.user_id, who.session_id);
  if (!ctx || ctx.session_age == null) throw new Fail("AUTH", 401);
  const action = String(body.action ?? "");
  const owner = ctx.role === "owner";

  // 지문·얼굴(QR 포함)로 방금 만든 세션임을 표시: 원장은 OTP 없이 들어온다(금고는 따로 OTP). 직원에게는 아무 일도 하지 않는다.
  if (action === "login_mark") {
    if (!UUID_RE.test(String(body.rid ?? "")) || typeof body.ticket !== "string") return { ok: false };
    return { ok: await store.loginMark(who.user_id, who.session_id, String(body.rid), body.ticket) };
  }

  if (action === "reg_options") {
    if (owner && !ctx.otp_fresh) throw new Fail("OTP_REQUIRED", 403);
    if (!owner && !who.mobile) throw new Fail("PHONE_ONLY", 403);
    if (ctx.creds.length >= maxCreds(ctx.role)) throw new Fail("ALREADY", 409);
    if (!owner && ctx.session_age > REG_FRESH_S) throw new Fail("PW_AGAIN", 403);
    const options = await generateRegistrationOptions({
      rpName: cfg.rpName, rpID: cfg.rpID,
      userName: ctx.login_id || ctx.name, userDisplayName: ctx.name, userID: enc.encode(who.user_id),
      attestationType: "none",
      excludeCredentials: ctx.creds.map((c) => ({ id: c.cred_id, transports: c.transports ?? undefined })),
      authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "preferred", userVerification: "required" },
    });
    await store.putChallenge(who.user_id, "reg", options.challenge, null);
    return { options };
  }

  if (action === "reg_verify") {
    if (owner && !ctx.otp_fresh) throw new Fail("OTP_REQUIRED", 403);
    if (!owner && !who.mobile) throw new Fail("PHONE_ONLY", 403);
    if (ctx.creds.length >= maxCreds(ctx.role)) throw new Fail("ALREADY", 409);
    if (!owner && ctx.session_age > REG_FRESH_S) throw new Fail("PW_AGAIN", 403);
    const ch = await store.takeChallenge(who.user_id, "reg");
    if (!ch) throw new Fail("EXPIRED", 400);
    let v;
    try {
      v = await verifyRegistrationResponse({
        // deno-lint-ignore no-explicit-any
        response: body.response as any, expectedChallenge: ch.challenge,
        expectedOrigin: cfg.origins, expectedRPID: cfg.rpID, requireUserVerification: true,
      });
    } catch (_e) { throw new Fail("VERIFY", 400); }
    if (!v.verified || !v.registrationInfo || !v.registrationInfo.userVerified) throw new Fail("VERIFY", 400);
    const info = v.registrationInfo, c = info.credential;
    await store.addCred(who.user_id, who.session_id, {
      cred_id: c.id, public_key: isoBase64URL.fromBuffer(c.publicKey), counter: c.counter,
      transports: c.transports ?? null, device_type: info.credentialDeviceType, backed_up: info.credentialBackedUp,
      label: label(who.ua, who.mobile), ua: who.ua.slice(0, 200),
    });
    return { ok: true, label: label(who.ua, who.mobile) };
  }

  if (action === "auth_options" || action === "auth_verify") {
    const purpose = String(body.purpose ?? "");
    if (!PURPOSES.includes(purpose)) throw new Fail("BAD_PURPOSE", 400);
    if (purpose === "payslip" && !who.mobile) throw new Fail("PHONE_ONLY", 403);
    if (purpose === "vault" && !owner) throw new Fail("FORBIDDEN", 403);
    if (!ctx.creds.length) throw new Fail("NO_CRED", 409);

    if (action === "auth_options") {
      const options = await generateAuthenticationOptions({
        rpID: cfg.rpID, userVerification: "required",
        allowCredentials: ctx.creds.map((c) => ({ id: c.cred_id, transports: c.transports ?? undefined })),
      });
      await store.putChallenge(who.user_id, "auth", options.challenge, purpose);
      return { options };
    }

    const ch = await store.takeChallenge(who.user_id, "auth");
    if (!ch || ch.purpose !== purpose) throw new Fail("EXPIRED", 400);
    // deno-lint-ignore no-explicit-any
    const resp = body.response as any;
    const cred = ctx.creds.find((c) => c.cred_id === resp?.id);   // 반드시 '이 사람'의 등록 기기여야 함
    if (!cred) throw new Fail("VERIFY", 400);
    let v;
    try {
      v = await verifyAuthenticationResponse({
        response: resp, expectedChallenge: ch.challenge, expectedOrigin: cfg.origins, expectedRPID: cfg.rpID,
        credential: { id: cred.cred_id, publicKey: isoBase64URL.toBuffer(cred.public_key), counter: Number(cred.counter), transports: cred.transports ?? undefined },
        requireUserVerification: true,
      });
    } catch (_e) { throw new Fail("VERIFY", 400); }
    if (!v.verified || !v.authenticationInfo.userVerified) throw new Fail("VERIFY", 400);
    await store.authOk(who.user_id, who.session_id, cred.cred_id, v.authenticationInfo.newCounter, purpose);
    return { ok: true };
  }

  throw new Fail("BAD_ACTION", 400);
}

// ================= 로그인: 휴대폰 지문·얼굴 로그인 / PC QR 로그인 =================
// 로그인 전이라 세션이 없다. 누구인지는 '어느 등록 기기가 서명했는가'로만 정해진다.
export const PUBLIC_ACTIONS = ["login_options", "login_verify", "qr_start", "qr_info", "qr_options", "qr_approve", "qr_poll", "qr_cancel"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const dec = new TextDecoder();

function browser(ua: string) {
  if (/Edg\//.test(ua)) return "Edge";
  if (/Whale\//.test(ua)) return "웨일";
  if (/SamsungBrowser\//.test(ua)) return "삼성 인터넷";
  if (/Firefox\//.test(ua)) return "Firefox";
  if (/Chrome\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return "";
}

// 서명한 등록 기기를 찾아 검증하고, 그 기기의 주인을 돌려준다
async function verifyBy(store: Store, cfg: Cfg, challenge: string, resp: any) {  // deno-lint-ignore-line no-explicit-any
  const cred = typeof resp?.id === "string" ? await store.credLookup(resp.id) : null;
  if (!cred) throw new Fail("NO_CRED", 409);
  const uh = resp?.response?.userHandle;
  if (typeof uh === "string" && uh) {
    let who = ""; try { who = dec.decode(isoBase64URL.toBuffer(uh)); } catch (_e) { who = ""; }
    if (who !== cred.user_id) throw new Fail("VERIFY", 400);
  }
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response: resp, expectedChallenge: challenge, expectedOrigin: cfg.origins, expectedRPID: cfg.rpID,
      credential: { id: cred.cred_id, publicKey: isoBase64URL.toBuffer(cred.public_key), counter: Number(cred.counter), transports: cred.transports ?? undefined },
      requireUserVerification: true,
    });
  } catch (_e) { throw new Fail("VERIFY", 400); }
  if (!v.verified || !v.authenticationInfo.userVerified) throw new Fail("VERIFY", 400);
  return { cred, counter: v.authenticationInfo.newCounter };
}

export async function handlePublic(store: Store, cfg: Cfg, meta: { ua: string; ip: string; mobile: boolean }, body: Record<string, unknown>) {
  const action = String(body.action ?? "");
  const rid = String(body.rid ?? "");
  const need = async (kind: "self" | "qr", pending = true) => {
    if (!UUID_RE.test(rid)) throw new Fail("EXPIRED", 400);
    const r = await store.lrGet(rid);
    if (!r || r.kind !== kind) throw new Fail("EXPIRED", 400);
    if (pending && r.status !== "pending") throw new Fail(r.status === "cancelled" ? "CANCELLED" : "EXPIRED", 400);
    return r;
  };
  const newOptions = async () => {
    const options = await generateAuthenticationOptions({ rpID: cfg.rpID, userVerification: "required" });  // 등록 기기가 스스로 계정을 밝힘
    await store.lrChallenge(rid || "", options.challenge);
    return options;
  };

  if (action === "login_options") {
    const r = await store.lrNew("self", null, label(meta.ua, meta.mobile), meta.ip);
    const options = await generateAuthenticationOptions({ rpID: cfg.rpID, userVerification: "required" });
    await store.lrChallenge(r.id, options.challenge);
    return { rid: r.id, options };
  }
  if (action === "login_verify") {
    const r = await need("self");
    if (!r.challenge) throw new Fail("EXPIRED", 400);
    const { cred, counter } = await verifyBy(store, cfg, r.challenge, body.response);
    const a = await store.lrApprove(rid, "self", cred.user_id, cred.cred_id, counter, null);
    if (a.error || !a.email) throw new Fail(a.error || "VERIFY", 400);
    return { token_hash: await store.mint(a.email), ticket: await store.loginTicket(rid), name: a.name };
  }
  if (action === "qr_start") {
    const pollKey = isoBase64URL.fromBuffer(crypto.getRandomValues(new Uint8Array(32)));
    const b = browser(meta.ua), r = await store.lrNew("qr", pollKey, label(meta.ua, meta.mobile) + (b ? " · " + b : ""), meta.ip);
    return { rid: r.id, poll_key: pollKey, code: r.code, ttl: 120 };
  }
  if (action === "qr_info") {
    const r = await need("qr", false);
    return { status: r.status, pc_label: r.pc_label, choices: r.status === "pending" ? r.choices : null };
  }
  if (action === "qr_options") {
    await need("qr");
    return { options: await newOptions() };
  }
  if (action === "qr_approve") {
    const r = await need("qr");
    if (!r.challenge) throw new Fail("EXPIRED", 400);
    const { cred, counter } = await verifyBy(store, cfg, r.challenge, body.response);
    const a = await store.lrApprove(rid, "qr", cred.user_id, cred.cred_id, counter, String(body.code ?? ""));
    if (a.error) throw new Fail(a.error, 400);
    return { ok: true, name: a.name };
  }
  if (action === "qr_poll") {
    if (!UUID_RE.test(rid) || typeof body.poll_key !== "string") return { status: "expired" };
    const t = await store.lrTake(rid, body.poll_key);
    if (t.status !== "ok" || !t.email) return { status: t.status };
    return { status: "ok", token_hash: await store.mint(t.email), ticket: await store.loginTicket(rid) };
  }
  if (action === "qr_cancel") {
    if (UUID_RE.test(rid) && typeof body.poll_key === "string") await store.lrCancel(rid, body.poll_key);
    return { ok: true };
  }
  throw new Fail("BAD_ACTION", 400);
}
