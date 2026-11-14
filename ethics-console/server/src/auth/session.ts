// 임시 인증 토큰: v1.<payload>.<HMAC-SHA256>. payload = { sub, iat, exp } (초)
// 역할은 토큰에 넣지 않고 요청마다 사용자 목록에서 다시 읽는다
import { createHmac, timingSafeEqual } from "node:crypto";

const VERSION = "v1";

export interface IssuedToken {
  token: string;
  expiresAt: string;
}

function sign(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(`${VERSION}.${payload}`).digest("base64url");
}

export function issueToken(secret: string, userId: string, ttlMinutes: number, now = Date.now()): IssuedToken {
  const iat = Math.floor(now / 1000);
  const exp = iat + ttlMinutes * 60;
  const payload = Buffer.from(JSON.stringify({ sub: userId, iat, exp })).toString("base64url");
  return { token: `${VERSION}.${payload}.${sign(secret, payload)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

/** 서명과 만료를 확인하고 사용자 ID를 돌려준다. 틀리면 null */
export function verifyToken(secret: string, token: string, now = Date.now()): string | null {
  const [version, payload, signature, extra] = token.split(".");
  if (version !== VERSION || !payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(secret, payload));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sub?: unknown; exp?: unknown };
    if (typeof claims.sub !== "string" || typeof claims.exp !== "number") return null;
    if (claims.exp * 1000 <= now) return null;
    return claims.sub;
  } catch {
    return null;
  }
}
