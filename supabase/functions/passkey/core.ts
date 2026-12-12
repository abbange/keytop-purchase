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

const PURPOSES = ["payslip", "vault"];  // 인증으로 열 수 있는 것: 직원 급여명세서(휴대폰만), 원장 금고(원장 기기)
const REG_FRESH_S = 300;                // 직원 기기 등록은 비밀번호를 방금(5분 안) 넣은 세션에서만
// 원장 기기는 금고용이다. 금고는 서버가 아니라 금고 비밀번호·기기 비밀값으로 잠겨 있어(등록할 때 금고 비밀번호 필요)
// 등록만으로는 아무것도 열리지 않으므로, 휴대폰 전용·세션 신선도 조건을 두지 않는다.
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

  if (action === "reg_options") {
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
