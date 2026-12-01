import crypto from 'node:crypto';

const WRITE_EVERY_MS = 60 * 1000;
const lastWrite = new Map();

export function versionFromCode(code) {
  const n = Number(code);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n >= 10000 ? `${Math.floor(n / 10000)}.${Math.floor(n / 100) % 100}.${n % 100}` : `1.0.${n}`;
}

const clip = (v, n) => (typeof v === 'string' && v.length ? v.slice(0, n) : null);

export function describeClient(headers, sessionId) {
  const get = (k) => (typeof headers?.get === 'function' ? headers.get(k) : headers?.[k]) || '';
  const ua = clip(get('user-agent'), 300) || '';
  const app = /^android\/(\d{1,7})$/.exec(get('x-podda-app'));
  const device = get('x-podda-device');
  const check = /^([0-9T:.\-Z]{10,30});([a-z-]{1,20});?(.{0,200})$/.exec(get('x-podda-update-check'));
  return {
    deviceId: /^[A-Za-z0-9-]{8,64}$/.test(device)
      ? device
      : `session-${crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 16)}`,
    platform: app || /; wv\)|Dalvik\//.test(ua) ? 'android-app' : 'web',
    appVersion: app ? versionFromCode(app[1]) : null,
    webVersion: /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(get('x-podda-web')) ? get('x-podda-web') : null,
    userAgent: ua || null,
    updateCheck: check && !Number.isNaN(Date.parse(check[1]))
      ? { at: new Date(check[1]), result: check[2], detail: check[3] || null }
      : null,
  };
}

export async function recordClient(db, headers, auth) {
  const userId = auth?.userId;
  if (!userId) return;
  const ua = typeof headers?.get === 'function' ? headers.get('user-agent') || '' : headers?.['user-agent'] || '';
  const c = describeClient(headers, `authentik:${auth.authentikUid || userId}:${ua}`);
  const key = `${userId}:${c.deviceId}`;
  const prev = lastWrite.get(key);
  const checkSig = c.updateCheck ? `${c.updateCheck.at.toISOString()};${c.updateCheck.result}` : '';
  if (prev && Date.now() - prev.at < WRITE_EVERY_MS && prev.check === checkSig) return;
  lastWrite.set(key, { at: Date.now(), check: checkSig });
  await db.query(
    `INSERT INTO client_devices (user_id, device_id, platform, app_version, web_version, user_agent,
       update_check_at, update_check_result, update_check_detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (user_id, device_id) DO UPDATE SET
       platform = $3, app_version = COALESCE($4, client_devices.app_version),
       web_version = COALESCE($5, client_devices.web_version), user_agent = $6,
       update_check_at = COALESCE($7, client_devices.update_check_at),
       update_check_result = COALESCE($8, client_devices.update_check_result),
       update_check_detail = CASE WHEN $8::text IS NULL THEN client_devices.update_check_detail ELSE $9 END,
       last_seen = NOW()`,
    [userId, c.deviceId, c.platform, c.appVersion, c.webVersion, c.userAgent,
      c.updateCheck?.at ?? null, c.updateCheck?.result ?? null, c.updateCheck?.detail ?? null],
  ).catch((err) => console.error('[clients] track error:', err.message));
}
