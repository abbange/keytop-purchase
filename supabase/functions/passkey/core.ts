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
export type Ctx = { staff_id: string; name: string; login_id: string | null; role: string; session_age: number | null; creds: Cred[] };
export type Who = { user_id: string; session_id: string; ua: string; mobile: boolean };
export type Cfg = { rpID: string; rpName: string; origins: string[] };
export type Store = {
  ctx(user: string, session: string): Promise<Ctx | null>;
  putChallenge(user: string, kind: "reg" | "auth", challenge: string, purpose: string | null): Promise<void>;
  takeChallenge(user: string, kind: "reg" | "auth"): Promise<{ challenge: string; purpose: string | null } | null>;
  addCred(user: string, session: string, c: Record<string, unknown>): Promise<void>;
  authOk(user: string, session: string, cred_id: string, counter: number, purpose: string): Promise<void>;
};
export class Fail extends Error {
  constructor(public code: string, public status = 400) { super(code); }
}

const PURPOSES = ["payslip"];           // 인증으로 열 수 있는 것
const REG_FRESH_S = 300;                // 기기 등록은 비밀번호를 방금(5분 안) 넣은 세션에서만
const maxCreds = (role: string) => (role === "owner" ? 5 : 1);
const enc = new TextEncoder();

function label(ua: string) {
  const a = /Android [\d.]+; ([^;)]+)/.exec(ua);
  if (a) return ("Android " + a[1].trim()).slice(0, 40);
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad|Macintosh/.test(ua)) return "iPad";
  return "휴대폰";
}

export async function handle(store: Store, cfg: Cfg, who: Who, body: Record<string, unknown>) {
  const ctx = await store.ctx(who.user_id, who.session_id);
  if (!ctx || ctx.session_age == null) throw new Fail("AUTH", 401);
  const action = String(body.action ?? "");

  if (action === "reg_options") {
    if (!who.mobile) throw new Fail("PHONE_ONLY", 403);
    if (ctx.creds.length >= maxCreds(ctx.role)) throw new Fail("ALREADY", 409);
    if (ctx.session_age > REG_FRESH_S) throw new Fail("PW_AGAIN", 403);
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
    if (!who.mobile) throw new Fail("PHONE_ONLY", 403);
    if (ctx.creds.length >= maxCreds(ctx.role)) throw new Fail("ALREADY", 409);
    if (ctx.session_age > REG_FRESH_S) throw new Fail("PW_AGAIN", 403);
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
      label: label(who.ua), ua: who.ua.slice(0, 200),
    });
    return { ok: true, label: label(who.ua) };
  }

  if (action === "auth_options" || action === "auth_verify") {
    const purpose = String(body.purpose ?? "");
    if (!PURPOSES.includes(purpose)) throw new Fail("BAD_PURPOSE", 400);
    if (purpose === "payslip" && !who.mobile) throw new Fail("PHONE_ONLY", 403);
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
