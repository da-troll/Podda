import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './index.mjs';
import { WEB_SESSION_COOKIE, OIDC_STATE_COOKIE } from './auth.mjs';
import { signPayload } from './oidc.mjs';

const ENV = {
  SESSION_SECRET: 'super-secret-test-key',
  AUTHENTIK_WEB_ISSUER: 'https://auth.trollefsen.com/application/o/podda-web/',
  AUTHENTIK_WEB_CLIENT_ID: 'podda-web',
  AUTHENTIK_WEB_CLIENT_SECRET: 'web-secret',
  PODDA_WEB_ORIGIN: 'https://podda.trollefsen.com',
  ANNOUNCEMENTS_API_KEY: 'admin-api-key-123',
};

function makeFakeDb({ usersByUid = {}, episodesById = {} } = {}) {
  let closed = false;
  return {
    get closed() { return closed; },
    async query(sql, params) {
      if (sql.includes('WHERE authentik_uid = $1')) {
        const u = usersByUid[params[0]];
        return { rows: u ? [{ id: u.id, is_admin: u.is_admin }] : [] };
      }
      if (sql.includes('FROM users WHERE id = $1')) {
        const u = Object.values(usersByUid).find((x) => x.id === params[0]);
        return { rows: u ? [u] : [] };
      }
      if (sql.includes('FROM episodes WHERE id = $1')) {
        const ep = episodesById[params[0]];
        return { rows: ep ? [ep] : [] };
      }
      if (sql.includes('FROM announcements')) {
        return { rows: [{ id: 1, title: 'Hello' }] };
      }
      return { rows: [] };
    },
    async transaction(fn) { return fn(this); },
    async close() { closed = true; },
  };
}

test('Mobile Bearer auth resolves user, returns 401 on bad token, 503 on JWKS unavailable, and 403 on not_linked', async () => {
  const user = { id: 7, username: 'daniel', display_name: 'Daniel', first_name: 'Daniel', last_name: null, email: 'd@example.com', is_admin: true };
  let dbInstance;

  const app = createApp({
    createDbFn: () => { dbInstance = makeFakeDb({ usersByUid: { 'uid-daniel': user } }); return dbInstance; },
    verifyBearerFn: async (token) => {
      if (token === 'good') return { ok: true, sub: 'uid-daniel' };
      if (token === 'unlinked') return { ok: true, sub: 'uid-stranger' };
      if (token === 'down') return { ok: false, unavailable: true };
      return { ok: false, unavailable: false };
    },
  });

  const okRes = await app.request('https://podda.trollefsen.com/api/auth/me', { headers: { Authorization: 'Bearer good' } }, ENV);
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.username, 'daniel');
  assert.equal(body.authMethod, 'authentik-oidc');
  assert.equal(dbInstance.closed, true);

  const badRes = await app.request('https://podda.trollefsen.com/api/auth/me', { headers: { Authorization: 'Bearer bad' } }, ENV);
  assert.equal(badRes.status, 401);

  const downRes = await app.request('https://podda.trollefsen.com/api/auth/me', { headers: { Authorization: 'Bearer down' } }, ENV);
  assert.equal(downRes.status, 503);

  const unlinkedRes = await app.request('https://podda.trollefsen.com/api/auth/me', { headers: { Authorization: 'Bearer unlinked' } }, ENV);
  assert.equal(unlinkedRes.status, 403);
  assert.equal((await unlinkedRes.json()).error, 'not_linked');
});

test('Web OIDC PKCE login -> callback -> /me -> logout full flow', async () => {
  const user = { id: 7, username: 'daniel', display_name: 'Daniel', first_name: 'Daniel', last_name: null, email: 'd@example.com', is_admin: false };

  const app = createApp({
    createDbFn: () => makeFakeDb({ usersByUid: { 'uid-daniel': user } }),
    exchangeCodeFn: async (_env, { code, codeVerifier }) => {
      assert.equal(code, 'auth-code-123');
      assert.ok(codeVerifier.length > 20);
      return { id_token: 'mock-id-token' };
    },
    verifyIdTokenFn: async (idToken) => {
      assert.equal(idToken, 'mock-id-token');
      return { sub: 'uid-daniel' };
    },
  });

  // 1. /api/auth/login redirects to Authentik and sets state cookie
  const loginRes = await app.request('https://podda.trollefsen.com/api/auth/login', {}, ENV);
  assert.equal(loginRes.status, 302);
  const loc = new URL(loginRes.headers.get('location'));
  assert.equal(loc.origin, 'https://auth.trollefsen.com');
  assert.equal(loc.searchParams.get('code_challenge_method'), 'S256');
  const state = loc.searchParams.get('state');
  const stateCookie = loginRes.headers.get('set-cookie').split(';')[0];
  assert.ok(stateCookie.startsWith(`${OIDC_STATE_COOKIE}=`));

  // 2. /api/auth/callback validates state, sets signed session cookie, redirects to /
  const cbRes = await app.request(
    `https://podda.trollefsen.com/api/auth/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
    { headers: { Cookie: stateCookie } },
    ENV,
  );
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get('location'), 'https://podda.trollefsen.com/');
  const setCookies = cbRes.headers.getSetCookie ? cbRes.headers.getSetCookie() : [cbRes.headers.get('set-cookie')];
  const sessionCookie = setCookies.find((c) => c.startsWith(`${WEB_SESSION_COOKIE}=`)).split(';')[0];

  // 3. /api/auth/me authenticates via signed cookie
  const meRes = await app.request('https://podda.trollefsen.com/api/auth/me', { headers: { Cookie: sessionCookie } }, ENV);
  assert.equal(meRes.status, 200);
  const me = await meRes.json();
  assert.equal(me.username, 'daniel');
  assert.equal(me.authMethod, 'authentik-web');

  // 4. Tampered cookie returns 200 null on /me and 401 on protected endpoint
  const tamperedMe = await app.request('https://podda.trollefsen.com/api/auth/me', { headers: { Cookie: `${sessionCookie}x` } }, ENV);
  assert.equal(tamperedMe.status, 200);
  assert.equal(await tamperedMe.json(), null);

  const unauthPod = await app.request('https://podda.trollefsen.com/api/podcasts', { headers: { Cookie: `${sessionCookie}x` } }, ENV);
  assert.equal(unauthPod.status, 401);

  // 5. /api/auth/logout clears cookie and returns Authentik logoutUrl
  const logoutRes = await app.request('https://podda.trollefsen.com/api/auth/logout', { method: 'POST', headers: { Cookie: sessionCookie } }, ENV);
  assert.equal(logoutRes.status, 200);
  const logoutBody = await logoutRes.json();
  assert.equal(logoutBody.ok, true);
  assert.equal(logoutBody.logoutUrl, 'https://auth.trollefsen.com/application/o/podda-web/end-session/');
});

test('Admin x-api-key and fallback stream proxy work end-to-end in Hono', async () => {
  const user = { id: 7, username: 'daniel', is_admin: false };
  const sessionCookie = `${WEB_SESSION_COOKIE}=${signPayload({ uid: 'uid-daniel', exp: Date.now() + 60_000 }, ENV.SESSION_SECRET)}`;

  const app = createApp({
    createDbFn: () => makeFakeDb({
      usersByUid: { 'uid-daniel': user },
      episodesById: { 42: { id: 42, audio_url: 'https://cdn.example/ep42.mp3', audio_type: 'audio/mpeg' } },
    }),
    fetchAudioStreamFn: async (url, { rangeHeader }) => {
      assert.equal(url, 'https://cdn.example/ep42.mp3');
      assert.equal(rangeHeader, 'bytes=0-3');
      return new Response('mp3!', {
        status: 206,
        headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes 0-3/100', 'content-length': '4' },
      });
    },
  });

  // x-api-key grants admin access to /api/announcements/all
  const adminRes = await app.request('https://podda.trollefsen.com/api/announcements/all', { headers: { 'x-api-key': ENV.ANNOUNCEMENTS_API_KEY } }, ENV);
  assert.equal(adminRes.status, 200);

  // Issue stream token (authenticated) -> stream episode with token (no cookie/bearer, like Android <audio>)
  const tokRes = await app.request('https://podda.trollefsen.com/api/episodes/42/stream-token', { method: 'POST', headers: { Cookie: sessionCookie } }, ENV);
  assert.equal(tokRes.status, 200);
  const { token } = await tokRes.json();

  const streamRes = await app.request(`https://podda.trollefsen.com/api/episodes/42/stream?token=${encodeURIComponent(token)}`, { headers: { Range: 'bytes=0-3' } }, ENV);
  assert.equal(streamRes.status, 206);
  assert.equal(streamRes.headers.get('content-range'), 'bytes 0-3/100');
  assert.equal(await streamRes.text(), 'mp3!');
});

// HIVE-1959: an unreachable database is a clear 503, not a generic 500.
function downDb() {
  let unavailable = false;
  return {
    get unavailable() { return unavailable; },
    async query() {
      unavailable = true;
      throw Object.assign(new Error('Connection terminated unexpectedly'), { dbUnavailable: true });
    },
    async transaction() { return this.query(); },
    async close() {},
  };
}

test('DB unreachable: the login lookup returns 503 db_unavailable (JSON for fetch, HTML for a navigation)', async () => {
  const app = createApp({
    createDbFn: () => downDb(),
    verifyBearerFn: async () => ({ ok: true, sub: 'uid-daniel' }),
  });
  const api = await app.request('https://podda.trollefsen.com/api/auth/me', { headers: { Authorization: 'Bearer good' } }, ENV);
  assert.equal(api.status, 503);
  assert.equal(api.headers.get('Retry-After'), '300');
  const body = await api.json();
  assert.equal(body.code, 'db_unavailable');
  assert.match(body.error, /Can't reach data/);

  const nav = await app.request('https://podda.trollefsen.com/api/auth/me', { headers: { Authorization: 'Bearer good', Accept: 'text/html,application/xhtml+xml' } }, ENV);
  assert.equal(nav.status, 503);
  assert.match(nav.headers.get('Content-Type'), /text\/html/);
  assert.match(await nav.text(), /Can't reach data right now/);
});

test('control: a non-connection DB error stays a 500 (not every failure is "unavailable")', async () => {
  const app = createApp({
    createDbFn: () => ({
      unavailable: false,
      async query() { throw Object.assign(new Error('syntax error at or near "SELEC"'), { code: '42601' }); },
      async transaction() { return this.query(); },
      async close() {},
    }),
    verifyBearerFn: async () => ({ ok: true, sub: 'uid-daniel' }),
  });
  const res = await app.request('https://podda.trollefsen.com/api/auth/me', { headers: { Authorization: 'Bearer good' } }, ENV);
  assert.equal(res.status, 500);
});
