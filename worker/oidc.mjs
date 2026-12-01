import crypto from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const DEFAULT_MOBILE_ISSUER = 'https://auth.trollefsen.com/application/o/podda-mobile/';
const DEFAULT_MOBILE_AUDIENCE = 'podda-mobile';
const UNAVAILABLE = new Set(['ERR_JWKS_TIMEOUT', 'ERR_JOSE_GENERIC']);
const jwksCache = new Map();

function getRemoteJwks(issuer) {
  const normalized = issuer.endsWith('/') ? issuer : `${issuer}/`;
  let hit = jwksCache.get(normalized);
  if (!hit) {
    hit = createRemoteJWKSet(new URL('jwks/', normalized));
    jwksCache.set(normalized, hit);
  }
  return hit;
}

/**
 * Verifies Podda Mobile's Authentik Bearer access token (RS256 via JWKS).
 * Resolves to { ok: true, sub } | { ok: false, unavailable }.
 */
export async function verifyBearer(token, env = {}, { jwks } = {}) {
  if (!token || token.split('.').length !== 3) return { ok: false, unavailable: false };
  const issuer = env.PODDA_OIDC_ISSUER || DEFAULT_MOBILE_ISSUER;
  const audience = env.PODDA_OIDC_AUDIENCE || DEFAULT_MOBILE_AUDIENCE;
  const keys = jwks || getRemoteJwks(issuer);
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      audience,
      algorithms: ['RS256'],
      clockTolerance: 30,
      requiredClaims: ['exp', 'sub'],
    });
    return { ok: true, sub: payload.sub };
  } catch (e) {
    return {
      ok: false,
      unavailable: !(typeof e?.code === 'string' && e.code.startsWith('ERR_') && !UNAVAILABLE.has(e.code)),
    };
  }
}

/**
 * Verifies an Authentik Web OIDC ID token (RS256 via JWKS).
 */
export async function verifyWebIdToken(idToken, env = {}, { jwks } = {}) {
  const issuer = env.AUTHENTIK_WEB_ISSUER || env.AUTHENTIK_ISSUER;
  const audience = env.AUTHENTIK_WEB_CLIENT_ID;
  if (!issuer || !audience) throw new Error('Web OIDC issuer/client ID not configured');
  const keys = jwks || getRemoteJwks(issuer);
  const { payload } = await jwtVerify(idToken, keys, {
    issuer: issuer.endsWith('/') ? issuer : `${issuer}/`,
    audience,
    algorithms: ['RS256'],
    clockTolerance: 30,
    requiredClaims: ['exp', 'sub'],
  });
  return payload;
}

// ── PKCE & Signed Cookie helpers ──────────────────────────

export function randomBase64Url(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function pkceChallengeS256(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export function signPayload(obj, secret) {
  if (!secret) throw new Error('SESSION_SECRET is not configured');
  const body = Buffer.from(JSON.stringify(obj)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyPayload(token, secret, now = Date.now()) {
  if (!secret || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (parsed.exp && Number(parsed.exp) < now) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function buildWebAuthorizeUrl(env, { state, codeChallenge, redirectUri }) {
  const issuer = (env.AUTHENTIK_WEB_ISSUER || env.AUTHENTIK_ISSUER || '').replace(/\/+$/, '');
  const clientId = env.AUTHENTIK_WEB_CLIENT_ID;
  if (!issuer || !clientId) throw new Error('Authentik web OIDC is not configured');
  // Authentik authorize endpoint is at /application/o/authorize/ (shared across apps)
  const origin = new URL(issuer).origin;
  const url = new URL('/application/o/authorize/', origin);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', 'openid profile email');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export function buildWebLogoutUrl(env) {
  const issuer = env.AUTHENTIK_WEB_ISSUER || env.AUTHENTIK_ISSUER;
  if (!issuer) return null;
  const normalized = issuer.endsWith('/') ? issuer : `${issuer}/`;
  return new URL('end-session/', normalized).toString();
}

export async function exchangeCodeForTokens(env, { code, codeVerifier, redirectUri }, fetchImpl = fetch) {
  const issuer = (env.AUTHENTIK_WEB_ISSUER || env.AUTHENTIK_ISSUER || '').replace(/\/+$/, '');
  const clientId = env.AUTHENTIK_WEB_CLIENT_ID;
  const clientSecret = env.AUTHENTIK_WEB_CLIENT_SECRET;
  if (!issuer || !clientId) throw new Error('Authentik web OIDC is not configured');
  const origin = new URL(issuer).origin;
  const tokenUrl = new URL('/application/o/token/', origin).toString();

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: codeVerifier,
  });
  if (clientSecret) body.set('client_secret', clientSecret);

  const res = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`OIDC token exchange failed (${res.status}): ${detail.slice(0, 120)}`);
  }
  return res.json();
}
