import crypto from 'node:crypto';
import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import {
  verifyBearer,
  verifyWebIdToken,
  randomBase64Url,
  pkceChallengeS256,
  signPayload,
  verifyPayload,
  buildWebAuthorizeUrl,
  buildWebLogoutUrl,
  exchangeCodeForTokens,
} from './oidc.mjs';

export const WEB_SESSION_COOKIE = 'podda_web_session';
export const OIDC_STATE_COOKIE = 'podda_oidc_state';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const NOT_AUTH = { error: 'Not authenticated' };
export const NOT_LINKED = { error: 'not_linked', message: 'Your account is not set up in Podda.' };

export function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cookieOpts(c, maxAgeSec) {
  const isHttps = new URL(c.req.url).protocol === 'https:';
  return {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'Lax',
    path: '/',
    maxAge: maxAgeSec,
  };
}

/**
 * Resolves identity from either:
 * 1) Authorization: Bearer <Authentik mobile JWT>
 * 2) podda_web_session HMAC-signed cookie (from Worker Authentik OIDC callback)
 */
export function createIdentityMiddleware({ verifyBearerFn = verifyBearer } = {}) {
  return async function resolveIdentity(c, next) {
    const db = c.get('db');
    const authHeader = c.req.header('authorization') || '';
    const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader)?.[1];

    let uid = null;
    let method = null;

    if (bearer) {
      const v = await verifyBearerFn(bearer, c.env);
      if (!v.ok) {
        return v.unavailable
          ? c.json({ error: 'Auth service temporarily unavailable' }, 503)
          : c.json(NOT_AUTH, 401);
      }
      uid = v.sub;
      method = 'authentik-oidc';
    } else {
      const rawCookie = getCookie(c, WEB_SESSION_COOKIE);
      if (rawCookie && c.env.SESSION_SECRET) {
        const session = verifyPayload(rawCookie, c.env.SESSION_SECRET);
        if (session?.uid) {
          uid = session.uid;
          method = 'authentik-web';
        }
      }
    }

    if (!uid) {
      c.set('auth', null);
      return next();
    }

    let user;
    try {
      const { rows } = await db.query('SELECT id, is_admin FROM users WHERE authentik_uid = $1', [uid]);
      user = rows[0] || null;
    } catch (err) {
      console.error('[auth] authentik lookup error:', err.message);
      return c.json({ error: 'Internal server error' }, 500);
    }

    if (!user) {
      // Allow /api/auth/logout so an unlinked user can always sign out cleanly.
      if (c.req.path === '/api/auth/logout') {
        c.set('auth', null);
        return next();
      }
      return c.json(NOT_LINKED, 403);
    }

    c.set('auth', {
      userId: user.id,
      isAdmin: !!user.is_admin,
      authMethod: method,
      authentikUid: uid,
    });
    return next();
  };
}

export async function requireAuth(c, next) {
  if (!c.get('auth')?.userId) {
    return c.json(NOT_AUTH, 401);
  }
  return next();
}

export async function requireAdmin(c, next) {
  const auth = c.get('auth');
  if (auth?.userId && auth.isAdmin) return next();
  const apiKey = c.req.header('x-api-key');
  if (same(apiKey, c.env?.ANNOUNCEMENTS_API_KEY)) return next();
  return c.json({ error: 'Admin access required' }, 403);
}

export function createAuthRoutes({
  exchangeCodeFn = exchangeCodeForTokens,
  verifyIdTokenFn = verifyWebIdToken,
} = {}) {
  const app = new Hono();

  // GET /api/auth/login — initiate Authentik OIDC PKCE flow for web
  app.get('/login', (c) => {
    const secret = c.env.SESSION_SECRET;
    if (!secret) return c.json({ error: 'Auth not configured' }, 500);
    const origin = (c.env.PODDA_WEB_ORIGIN || new URL(c.req.url).origin).replace(/\/+$/, '');
    const redirectUri = `${origin}/api/auth/callback`;
    const state = randomBase64Url(24);
    const codeVerifier = randomBase64Url(48);
    const codeChallenge = pkceChallengeS256(codeVerifier);

    const stateToken = signPayload(
      { state, codeVerifier, exp: Date.now() + STATE_TTL_MS },
      secret,
    );
    setCookie(c, OIDC_STATE_COOKIE, stateToken, cookieOpts(c, Math.floor(STATE_TTL_MS / 1000)));

    try {
      const authorizeUrl = buildWebAuthorizeUrl(c.env, { state, codeChallenge, redirectUri });
      return c.redirect(authorizeUrl, 302);
    } catch (err) {
      console.error('[auth] OIDC login config error:', err.message);
      return c.json({ error: 'Web OIDC not configured' }, 500);
    }
  });

  // GET /api/auth/callback — complete Authentik OIDC PKCE flow
  app.get('/callback', async (c) => {
    const secret = c.env.SESSION_SECRET;
    const code = c.req.query('code');
    const state = c.req.query('state');
    const rawStateCookie = getCookie(c, OIDC_STATE_COOKIE);
    deleteCookie(c, OIDC_STATE_COOKIE, { path: '/' });

    if (!code || !state || !rawStateCookie || !secret) {
      return c.json({ error: 'Invalid OIDC callback' }, 400);
    }

    const saved = verifyPayload(rawStateCookie, secret);
    if (!saved || !same(saved.state, state)) {
      return c.json({ error: 'Invalid or expired OIDC state' }, 400);
    }

    const origin = (c.env.PODDA_WEB_ORIGIN || new URL(c.req.url).origin).replace(/\/+$/, '');
    const redirectUri = `${origin}/api/auth/callback`;

    try {
      const tokens = await exchangeCodeFn(c.env, {
        code,
        codeVerifier: saved.codeVerifier,
        redirectUri,
      });
      if (!tokens?.id_token) {
        return c.json({ error: 'Missing id_token from OIDC provider' }, 502);
      }
      const claims = await verifyIdTokenFn(tokens.id_token, c.env);
      const sessionToken = signPayload(
        { uid: claims.sub, exp: Date.now() + SESSION_TTL_MS },
        secret,
      );
      setCookie(c, WEB_SESSION_COOKIE, sessionToken, cookieOpts(c, Math.floor(SESSION_TTL_MS / 1000)));
      return c.redirect(`${origin}/`, 302);
    } catch (err) {
      console.error('[auth] OIDC callback error:', err.message);
      return c.json({ error: 'Authentication failed' }, 401);
    }
  });

  // POST /api/auth/logout — clear signed web session cookie
  app.post('/logout', (c) => {
    deleteCookie(c, WEB_SESSION_COOKIE, { path: '/' });
    deleteCookie(c, OIDC_STATE_COOKIE, { path: '/' });
    const logoutUrl = buildWebLogoutUrl(c.env);
    return c.json({ ok: true, ...(logoutUrl ? { logoutUrl } : {}) });
  });

  // GET /api/auth/me — returns 200 null when unauthenticated
  app.get('/me', async (c) => {
    const auth = c.get('auth');
    if (!auth?.userId) return c.json(null);
    const db = c.get('db');
    try {
      const result = await db.query(
        'SELECT id, username, display_name, first_name, last_name, email, is_admin FROM users WHERE id = $1',
        [auth.userId],
      );
      const user = result.rows[0];
      if (!user) return c.json({ error: 'User not found' }, 401);
      return c.json({
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        firstName: user.first_name,
        lastName: user.last_name,
        email: user.email,
        isAdmin: user.is_admin,
        authMethod: auth.authMethod,
      });
    } catch {
      return c.json({ error: 'Internal server error' }, 500);
    }
  });

  return app;
}
