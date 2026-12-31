// Pure helpers of the session replay service (no I/O except the JWKS fetch), unit-tested in test/lib.test.js
import crypto from 'node:crypto';

export const SESSION_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

const b64url = buf => Buffer.from(buf).toString('base64url');
const fromB64url = str => Buffer.from(str, 'base64url');

export function config(env = process.env) {
  const num = (name, def) => {
    const v = env[name];
    if (v === undefined || v === '') return def;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
    return n;
  };
  const list = (name, def) => (env[name] ?? def).split(',').map(s => s.trim()).filter(Boolean);
  const sampleRates = {};
  for (const entry of list('REPLAY_SAMPLE_RATES', '')) {
    const eq = entry.lastIndexOf('=');
    if (eq <= 0) throw new Error(`REPLAY_SAMPLE_RATES entry must be <issuer>=<rate>: ${entry}`);
    const issuer = entry.slice(0, eq).trim();
    const rate = Number(entry.slice(eq + 1).trim());
    if (!issuer || !Number.isFinite(rate)) throw new Error(`REPLAY_SAMPLE_RATES invalid rate for ${issuer}`);
    sampleRates[issuer] = Math.min(1, Math.max(0, rate));
  }
  return {
    host: env.REPLAY_LISTEN_HOST || '127.0.0.1',
    port: num('REPLAY_PORT', 12350),
    dataDir: env.REPLAY_DATA_DIR || '/var/lib/telemetrykit-replay',
    playerDir: env.REPLAY_PLAYER_DIR || new URL('./node_modules/rrweb-player/dist/', import.meta.url).pathname,
    publicDir: env.REPLAY_PUBLIC_DIR || new URL('./public/', import.meta.url).pathname,
    assetsDir: env.REPLAY_ASSETS_DIR || new URL('./static-assets/', import.meta.url).pathname,
    issuers: list('REPLAY_ISSUERS', ''),
    allowedClients: list('REPLAY_ALLOWED_CLIENTS', ''),
    allowedOrigins: list('REPLAY_ALLOWED_ORIGINS', ''),
    sampleRate: Math.min(1, Math.max(0, num('REPLAY_SAMPLE_RATE', 1))),
    // Per-issuer sample rate overrides (cryptographically verified via claims.iss), e.g. dev realm = 1 while prod = 0.1
    sampleRates,
    // Subject IDs whose sessions are recorded whatever the sample rate (internal testers)
    alwaysRecord: list('REPLAY_ALWAYS_RECORD', ''),
    retentionDays: num('REPLAY_RETENTION_DAYS', 7),
    // Kept sessions (player "Keep", bug reports) skip the retention sweep until keepUntil
    maxKeepDays: num('REPLAY_MAX_KEEP_DAYS', 90),
    maxKeptBytes: num('REPLAY_MAX_KEPT_BYTES', 500 * 1024 * 1024),
    // Bearer secret of the admin API (empty = admin API off)
    adminSecret: env.REPLAY_ADMIN_SECRET || '',
    // Shared secret of the Grafana app plugin's proxy routes (the plugin sends it in X-Replay-Grafana-Secret). Set: the
    // player API answers only requests that carry it, and brand assets can be managed from Grafana. Empty: the
    // player API trusts the reverse proxy in front of it (sign-in by auth_request), and assets are read-only.
    grafanaSecret: env.REPLAY_GRAFANA_SECRET || '',
    // Brand assets managed from Grafana (stored under dataDir/assets), on top of REPLAY_ASSETS_DIR
    maxAssetFileBytes: num('REPLAY_MAX_ASSET_FILE_BYTES', 256 * 1024),
    maxAssetFiles: num('REPLAY_MAX_ASSET_FILES', 100),
    maxAssetBytes: num('REPLAY_MAX_ASSET_BYTES', 10 * 1024 * 1024),
    tokenTtlSec: num('REPLAY_TOKEN_TTL_SEC', 3600),
    maxChunkBytes: num('REPLAY_MAX_CHUNK_BYTES', 256 * 1024),
    maxChunkInflatedBytes: num('REPLAY_MAX_CHUNK_INFLATED_BYTES', 4 * 1024 * 1024),
    maxSessionBytes: num('REPLAY_MAX_SESSION_BYTES', 5 * 1024 * 1024),
    maxSessionsPerUserPerDay: num('REPLAY_MAX_SESSIONS_PER_USER_PER_DAY', 30),
    maxTotalBytes: num('REPLAY_MAX_TOTAL_BYTES', 2 * 1024 * 1024 * 1024),
  };
}

/** Effective sample rate for a verified token issuer (per-issuer override if configured, else default sampleRate). */
export function sampleRateForIssuer(cfg, issuer) {
  if (issuer && cfg.sampleRates && Object.prototype.hasOwnProperty.call(cfg.sampleRates, issuer)) {
    return cfg.sampleRates[issuer];
  }
  return cfg.sampleRate;
}

const FORM_FACTORS = new Set(['phone', 'tablet', 'watch', 'desktop']);
const SCREEN_SHAPES = new Set(['round', 'square']);

/** The optional `sdkName` and `sdkVersion` of a session request: the library that made the recording. Bad values are left out. */
export function sdkMeta(body) {
  const ok = v => typeof v === 'string' && /^[\w@][\w.\-+/@]{0,63}$/.test(v);
  return ok(body?.sdkName) && ok(body?.sdkVersion) ? { sdkName: body.sdkName, sdkVersion: body.sdkVersion } : {};
}

/** The recording device's optional `formFactor` and `screenShape` of a session request; unknown values are left out. */
export function deviceMeta(body) {
  const out = {};
  if (FORM_FACTORS.has(body?.formFactor)) out.formFactor = body.formFactor;
  if (SCREEN_SHAPES.has(body?.screenShape)) out.screenShape = body.screenShape;
  return out;
}

/** Deterministic sampling per session id (FNV-1a), so a session is either fully recorded or not at all. */
export function sampled(sessionId, rate) {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  let h = 0x811c9dc5;
  for (let i = 0; i < sessionId.length; i++) {
    h ^= sessionId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h / 0xffffffff < rate;
}

/** Constant-time comparison of a header value with a configured secret; false when no secret is configured. */
export function secretMatches(given, secret) {
  if (!secret || typeof given !== 'string' || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Constant-time check of `Authorization: Bearer <secret>`; false when no secret is configured. */
export function adminAuthorized(header, secret) {
  if (!secret || typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const given = crypto.createHash('sha256').update(header.slice(7)).digest();
  const expected = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(given, expected);
}

/** keepUntil for a keep request of `days` (1..maxDays, default 30), as an ISO string. */
export function keepUntil(days, maxDays, now = Date.now()) {
  const d = Number(days ?? 30);
  if (!Number.isInteger(d) || d < 1) return null;
  return new Date(now + Math.min(d, maxDays) * 24 * 3600 * 1000).toISOString();
}

/** Keep reasons are short labels (a ticket or bug report id), never free text from users. */
export const keepReason = v => (typeof v === 'string' ? v.slice(0, 80).replace(/[^\w.\-:# ]/g, '') : '');

// ---- upload tokens: HMAC-SHA256 over { sid, sub, exp } ----
export function signUploadToken(key, { sid, sub, exp }) {
  const body = b64url(JSON.stringify({ sid, sub, exp }));
  const mac = b64url(crypto.createHmac('sha256', key).update(body).digest());
  return `${body}.${mac}`;
}

export function verifyUploadToken(key, token, now = Date.now() / 1000) {
  if (typeof token !== 'string' || token.length > 1024) return null;
  const [body, mac, extra] = token.split('.');
  if (!body || !mac || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', key).update(body).digest();
  const given = fromB64url(mac);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let claims;
  try {
    claims = JSON.parse(fromB64url(body).toString('utf8'));
  } catch {
    return null;
  }
  if (!claims || typeof claims.exp !== 'number' || claims.exp < now || !SESSION_ID_RE.test(claims.sid || '')) return null;
  return claims;
}

// ---- Keycloak access token verification (same rules as server/util/keycloak.js verifyToken) ----
export class JwtVerifier {
  constructor({ issuers, allowedClients, fetchImpl = globalThis.fetch, cacheMs = 3600 * 1000 }) {
    this.issuers = new Set(issuers);
    this.allowedClients = new Set(allowedClients);
    this.fetch = fetchImpl;
    this.cacheMs = cacheMs;
    this.keys = new Map(); // issuer -> { at, keys: Map(kid -> KeyObject) }
  }

  async keyFor(iss, kid, retry = true) {
    let entry = this.keys.get(iss);
    if (!entry || Date.now() - entry.at > this.cacheMs || (!entry.keys.has(kid) && retry && Date.now() - entry.at > 60 * 1000)) {
      const res = await this.fetch(`${iss}/protocol/openid-connect/certs`);
      if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
      const { keys = [] } = await res.json();
      entry = { at: Date.now(), keys: new Map() };
      for (const jwk of keys) {
        if (jwk.use && jwk.use !== 'sig') continue;
        if (jwk.kty !== 'RSA') continue;
        entry.keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
      }
      this.keys.set(iss, entry);
    }
    return entry.keys.get(kid) || null;
  }

  /** @returns {Promise<object>} the verified claims; throws on any failure */
  async verify(token, now = Date.now() / 1000) {
    if (typeof token !== 'string' || token.length > 8192) throw new Error('malformed');
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('malformed');
    let header, claims;
    try {
      header = JSON.parse(fromB64url(parts[0]).toString('utf8'));
      claims = JSON.parse(fromB64url(parts[1]).toString('utf8'));
    } catch {
      throw new Error('malformed');
    }
    if (header.alg !== 'RS256') throw new Error('alg');
    if (!this.issuers.has(claims.iss)) throw new Error('issuer');
    const key = await this.keyFor(claims.iss, header.kid);
    if (!key) throw new Error('kid');
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, fromB64url(parts[2]));
    if (!ok) throw new Error('signature');
    if (typeof claims.exp !== 'number' || claims.exp < now) throw new Error('expired');
    if (typeof claims.nbf === 'number' && claims.nbf > now + 60) throw new Error('nbf');
    if (claims.typ !== 'Bearer') throw new Error('typ');
    if (!this.allowedClients.has(claims.azp)) throw new Error('azp');
    if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('sub');
    return claims;
  }
}

// ---- chunk content checks ----
// Last line of defence behind the app's sanitizer: never store anything that looks like a token or a raster image.
const TRIPWIRES = [
  /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}/, // JWT (access / refresh / ID token)
  /data:image\/(?:png|jpe?g|webp|gif|bmp|avif);base64,[A-Za-z0-9+/]{200}/i, // inline raster image (camera preview, avatar)
  /data:(?:video|audio)\//i,
];

/** Validates a decompressed chunk; returns { events } or { error } */
export function checkChunk(text) {
  for (const re of TRIPWIRES) if (re.test(text)) return { error: 'forbidden content' };
  let events;
  try {
    events = JSON.parse(text);
  } catch {
    return { error: 'not json' };
  }
  if (!Array.isArray(events) || events.length === 0 || events.length > 20000) return { error: 'not an event array' };
  for (const e of events) {
    if (!e || typeof e !== 'object' || typeof e.type !== 'number' || typeof e.timestamp !== 'number') return { error: 'bad event' };
    if (e.type === 5 || e.type === 6) return { error: 'custom or plugin event' };
  }
  return { events };
}

export function corsHeaders(origin, allowedOrigins) {
  if (!origin || !allowedOrigins.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}
