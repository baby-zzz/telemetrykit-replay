// TelemetryKit Replay: ingest (public, via reverse proxy /replay/ingest/) and player API (behind Grafana sign-in,
// via /replay/). See README.md.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { config, sampled, sampleRateForIssuer, signUploadToken, verifyUploadToken, JwtVerifier, checkChunk, corsHeaders, adminAuthorized, secretMatches, keepUntil, keepReason, deviceMeta, sdkMeta, SESSION_ID_RE } from './lib.js';

const gunzip = promisify(zlib.gunzip);

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/player.js': ['player.js', 'text/javascript; charset=utf-8'],
  '/session-logs.js': ['session-logs.js', 'text/javascript; charset=utf-8'],
};
const PLAYER_ASSETS = {
  '/assets/rrweb-player.js': ['rrweb-player.umd.cjs', 'text/javascript; charset=utf-8'],
  '/assets/rrweb-player.css': ['style.css', 'text/css; charset=utf-8'],
};
const ASSET_FILE_RE = /^[A-Za-z0-9._-]+\.(svg|png|webp)$/;
const ASSET_KEY_RE = /^[A-Za-z0-9._-]+$/;
const ASSET_CLASS_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const ASSET_ICON_RE = /^[a-z0-9_-]{1,32}$/;
const HEX_COLOR_RE = '#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})';
const RGB_COLOR_RE = 'rgba?\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*\\d{1,3}(?:\\s*,\\s*(?:0|1|0?\\.\\d+|1\\.0+))?\\s*\\)';
const COLOR_VAL_RE = new RegExp(`^(?:${HEX_COLOR_RE}|${RGB_COLOR_RE}|transparent|currentColor|inherit)$`);
const BG_VAL_RE = new RegExp(`^(?:${HEX_COLOR_RE}|${RGB_COLOR_RE}|transparent|none|currentColor|inherit)$`);
const LEN_TOKEN_RE = '(?:0|\\d{1,4}(?:\\.\\d+)?(?:px|%))';
const BORDER_RADIUS_RE = new RegExp(`^${LEN_TOKEN_RE}(?:\\s+${LEN_TOKEN_RE}){0,3}$`);
const BORDER_VAL_RE = new RegExp(`^(?:none|0|\\d{1,2}(?:\\.\\d+)?px\\s+(?:solid|dashed|dotted)\\s+(?:${HEX_COLOR_RE}|${RGB_COLOR_RE}|transparent|currentColor))$`);
const ASSET_TYPES = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
};
// Movements the player can add to an element the recording holds standing still
const ASSET_MOTIONS = new Set(['bounce']);
const ASSET_FITS = new Set(['contain', 'cover', 'fill', 'scale-down', 'none']);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const validAssetKey = key => ASSET_KEY_RE.test(key) && !RESERVED_KEYS.has(key);
// What an uploaded file must look like: the image format its extension names; an SVG without scripts, event handlers,
// foreign content or entity declarations (it is only ever drawn as an image, under a CSP without scripts, anyway)
function assetBytesOk(name, data) {
  const ext = path.extname(name);
  if (ext === '.png') return data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (ext === '.webp') return data.length > 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP';
  if (ext === '.svg') {
    const text = data.toString('utf8');
    return /<svg[\s>]/i.test(text) && !/<script|<foreignObject|javascript:|\son[a-z]+\s*=|<!ENTITY/i.test(text);
  }
  return false;
}
// A CDN instead of a file: https only, and nothing that could leave a CSS url('...') (quotes, parentheses, spaces,
// backslashes); "{ext}" stands for the extension of the recorded resource it replaces (fonts in the recording's CSS)
const ASSET_URL_RE = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9._~%/@+{}-]*$/;
export const isSafeAssetUrl = url => typeof url === 'string' && url.length <= 512 && ASSET_URL_RE.test(url);
const isSafeAssetFile = name => typeof name === 'string' && ASSET_FILE_RE.test(name) && !name.includes('..') && !name.startsWith('.');

// An entry may carry "light" and "dark" overrides (icon and style fields only), picked by the recording's theme in the player
function parseAssetEntry(entry, { themed = true } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const out = {};
  if (!themed && (entry.file !== undefined || entry.url !== undefined || entry.classes !== undefined)) return null;
  // CSS classes of blocked elements (or of their parent) the entry also stands for, for recordings without data-tk-asset
  if (entry.classes !== undefined) {
    if (!Array.isArray(entry.classes) || entry.classes.length === 0 || entry.classes.length > 16) return null;
    if (!entry.classes.every(c => typeof c === 'string' && ASSET_CLASS_RE.test(c))) return null;
    out.classes = [...new Set(entry.classes)];
  }
  if (entry.file !== undefined && entry.url !== undefined) return null;
  if (entry.url !== undefined) {
    if (!isSafeAssetUrl(entry.url)) return null;
    out.url = entry.url;
    if (entry.fit !== undefined) out.fit = typeof entry.fit === 'string' && ASSET_FITS.has(entry.fit) ? entry.fit : 'contain';
  }
  if (entry.file !== undefined) {
    if (!isSafeAssetFile(entry.file)) return null;
    out.file = entry.file;
    out.fit = typeof entry.fit === 'string' && ASSET_FITS.has(entry.fit) ? entry.fit : 'contain';
  }
  if (entry.icon !== undefined) {
    if (typeof entry.icon !== 'string' || !ASSET_ICON_RE.test(entry.icon)) return null;
    out.icon = entry.icon;
  }
  if (entry.motion !== undefined) {
    if (!themed || !ASSET_MOTIONS.has(entry.motion)) return null;
    out.motion = entry.motion;
  }
  const styleChecks = [
    ['background', BG_VAL_RE],
    ['color', COLOR_VAL_RE],
    ['border', BORDER_VAL_RE],
    ['borderRadius', BORDER_RADIUS_RE],
  ];
  for (const [field, re] of styleChecks) {
    if (entry[field] === undefined) continue;
    if (typeof entry[field] !== 'string') return null;
    const val = entry[field].trim();
    if (!val || val.length > 64 || !re.test(val)) return null;
    out[field] = val;
  }
  if (themed) {
    for (const theme of ['light', 'dark']) {
      if (entry[theme] === undefined) continue;
      const parsed = parseAssetEntry(entry[theme], { themed: false });
      if (!parsed) return null;
      out[theme] = parsed;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export class ReplayStore {
  constructor(cfg) {
    this.cfg = cfg;
    this.dir = path.join(cfg.dataDir, 'sessions');
    this.index = new Map(); // sid -> meta
  }

  async load() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    for (const sid of await fs.readdir(this.dir)) {
      if (!SESSION_ID_RE.test(sid)) continue;
      try {
        this.index.set(sid, JSON.parse(await fs.readFile(path.join(this.dir, sid, 'meta.json'), 'utf8')));
      } catch {
        await fs.rm(path.join(this.dir, sid), { recursive: true, force: true });
      }
    }
  }

  totalBytes() {
    let n = 0;
    for (const m of this.index.values()) n += m.bytes;
    return n;
  }

  /** Bytes of the sessions whose keep has not expired */
  keptBytes(now = Date.now()) {
    let n = 0;
    for (const m of this.index.values()) if (isKept(m, now)) n += m.bytes;
    return n;
  }

  sessionsOfUserSince(sub, sinceMs) {
    let n = 0;
    for (const m of this.index.values()) if (m.userId === sub && Date.parse(m.createdAt) >= sinceMs) n++;
    return n;
  }

  async saveMeta(meta) {
    const dir = path.join(this.dir, meta.sessionId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    // a name of its own per write: two writes for one session must not rename each other's file away
    const tmp = path.join(dir, `.meta.${crypto.randomUUID()}.tmp`);
    await fs.writeFile(tmp, JSON.stringify(meta));
    await fs.rename(tmp, path.join(dir, 'meta.json'));
    this.index.set(meta.sessionId, meta);
  }

  /**
   * Changes a session's metadata from its current value, one change at a time per session (parallel chunk uploads
   * would otherwise each add to the byte count they read before the other was saved, and the session's size cap
   * would count too little). @returns the saved metadata, or null when the session is gone (deleted meanwhile: it
   * is not created again)
   */
  updateMeta(sid, change) {
    this.pending ??= new Map();
    const run = (this.pending.get(sid) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const current = this.index.get(sid);
      if (!current) return null;
      const next = change(current);
      await this.saveMeta(next);
      return next;
    });
    this.pending.set(sid, run);
    run.finally(() => {
      if (this.pending.get(sid) === run) this.pending.delete(sid);
    }).catch(() => {});
    return run;
  }

  async writeChunk(sid, seq, buf) {
    const file = path.join(this.dir, sid, `${String(seq).padStart(6, '0')}.json.gz`);
    try {
      await fs.writeFile(file, buf, { flag: 'wx' });
      return true;
    } catch (err) {
      if (err.code === 'EEXIST') return false;
      // the session was deleted meanwhile (account deletion, sweep): nothing to store
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async readEvents(sid) {
    const dir = path.join(this.dir, sid);
    const files = (await fs.readdir(dir)).filter(f => f.endsWith('.json.gz')).sort();
    const events = [];
    for (const f of files) {
      try {
        events.push(...JSON.parse((await gunzip(await fs.readFile(path.join(dir, f)))).toString('utf8')));
      } catch {
        // skip a damaged chunk
      }
    }
    events.sort((a, b) => a.timestamp - b.timestamp);
    return events;
  }

  async remove(sid) {
    await fs.rm(path.join(this.dir, sid), { recursive: true, force: true });
    this.index.delete(sid);
  }

  /** Deletes every session of a user (account deletion), kept ones included. @returns {number} sessions removed */
  async removeUser(sub) {
    let removed = 0;
    for (const [sid, m] of this.index) {
      if (m.userId === sub) {
        await this.remove(sid);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Deletes sessions whose last upload is older than the retention period, unless they are kept; a session whose keep
   * expired is deleted at the next sweep. @returns {number} sessions removed
   */
  async sweep(now = Date.now()) {
    const cutoff = now - this.cfg.retentionDays * 24 * 3600 * 1000;
    let removed = 0;
    for (const [sid, m] of this.index) {
      if (Date.parse(m.updatedAt) < cutoff && !isKept(m, now)) {
        await this.remove(sid);
        removed++;
      }
    }
    return removed;
  }
}

const isKept = (m, now = Date.now()) => Boolean(m.keepUntil) && Date.parse(m.keepUntil) > now;

const parseTimeMs = v => {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
};

const sessionStartMs = m => {
  const ms = Date.parse(m.firstEventAt || m.createdAt || m.updatedAt || '');
  return Number.isFinite(ms) ? ms : NaN;
};

const compareSessionsDesc = (a, b) => {
  const ka = a.updatedAt || a.createdAt || '';
  const kb = b.updatedAt || b.createdAt || '';
  const ta = Date.parse(ka);
  const tb = Date.parse(kb);
  if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
  return kb.localeCompare(ka) || (b.firstEventAt || '').localeCompare(a.firstEventAt || '') || b.sessionId.localeCompare(a.sessionId);
};

const json = (res, status, body, headers = {}) => {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data), ...headers });
  res.end(data);
};

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) {
      const err = new Error('too large');
      err.status = 413;
      throw err;
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// '+' for versions with a build number, like 1.4.2+57
const str = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max).replace(/[^\w.\-+ /:()]/g, '') : '');
const shortId = sid => `${sid.slice(0, 4)}…`;
// for refusal logs only: issuer host, client and the first 8 characters of the key id (no token, no user)
function tokenHint(token) {
  try {
    const [h, p] = String(token).split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    let host = '';
    try {
      host = new URL(String(claims.iss)).host;
    } catch {
      host = '?';
    }
    return ` (iss=${str(host, 64)} azp=${str(String(claims.azp ?? ''), 32)} kid=${str(String(header.kid ?? ''), 8)})`;
  } catch {
    return '';
  }
}

export function createApp(cfg, { store, verifier, key = crypto.randomBytes(32), log = console } = {}) {
  verifier ??= new JwtVerifier({ issuers: cfg.issuers, allowedClients: cfg.allowedClients });

  async function startSession(req, res, cors) {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) return json(res, 401, { error: 'unauthorized' }, cors);
    let claims;
    try {
      claims = await verifier.verify(auth.slice(7));
    } catch (err) {
      log.info(`session refused: token ${err.message}${tokenHint(auth.slice(7))}`);
      return json(res, 401, { error: 'unauthorized' }, cors);
    }
    let body;
    try {
      body = JSON.parse((await readBody(req, 4096)).toString('utf8'));
    } catch (err) {
      return json(res, err.status || 400, { error: 'bad request' }, cors);
    }
    const sid = body?.sessionId;
    if (!SESSION_ID_RE.test(sid || '')) return json(res, 400, { error: 'bad session id' }, cors);

    const existing = store.index.get(sid);
    if (existing && existing.userId !== claims.sub) return json(res, 403, { error: 'forbidden' }, cors);
    if (!existing) {
      if (!sampled(sid, sampleRateForIssuer(cfg, claims.iss)) && !cfg.alwaysRecord.includes(claims.sub)) return json(res, 200, { record: false, reason: 'sampling' }, cors);
      if (store.totalBytes() >= cfg.maxTotalBytes) {
        log.warn('session refused: storage cap reached');
        return json(res, 200, { record: false, reason: 'capacity' }, cors);
      }
      if (store.sessionsOfUserSince(claims.sub, Date.now() - 24 * 3600 * 1000) >= cfg.maxSessionsPerUserPerDay) {
        return json(res, 200, { record: false, reason: 'user limit' }, cors);
      }
      const now = new Date().toISOString();
      await store.saveMeta({
        sessionId: sid,
        userId: claims.sub,
        app: str(body.app),
        version: str(body.version),
        platform: str(body.platform),
        environment: str(body.environment),
        ...deviceMeta(body),
        ...sdkMeta(body),
        createdAt: now,
        updatedAt: now,
        bytes: 0,
        chunks: 0,
        firstEventAt: null,
        lastEventAt: null,
      });
      log.info(`session ${shortId(sid)} started (${str(body.app)} ${str(body.platform)})`);
    }
    const meta = store.index.get(sid);
    if (meta.bytes >= cfg.maxSessionBytes) return json(res, 200, { record: false, reason: 'session limit' }, cors);
    const exp = Math.floor(Date.now() / 1000) + cfg.tokenTtlSec;
    return json(
      res,
      200,
      {
        record: true,
        token: signUploadToken(key, { sid, sub: claims.sub, exp }),
        expiresAt: exp,
        maxSessionBytes: cfg.maxSessionBytes,
        maxChunkBytes: cfg.maxChunkBytes,
        bytesUsed: meta.bytes,
        nextSeq: meta.chunks,
      },
      cors,
    );
  }

  async function uploadChunk(req, res, url, cors) {
    const auth = req.headers.authorization || '';
    const claims = auth.startsWith('Replay ') ? verifyUploadToken(key, auth.slice(7)) : null;
    if (!claims) return json(res, 401, { error: 'unauthorized' }, cors);
    const meta = store.index.get(claims.sid);
    if (!meta || meta.userId !== claims.sub) return json(res, 401, { error: 'unauthorized' }, cors);
    const seq = Number(url.searchParams.get('seq'));
    if (!Number.isInteger(seq) || seq < 0 || seq > 100000) return json(res, 400, { error: 'bad seq' }, cors);

    let buf;
    try {
      buf = await readBody(req, cfg.maxChunkBytes);
    } catch (err) {
      return json(res, err.status || 400, { error: 'too large' }, cors);
    }
    if (buf.length < 18 || buf[0] !== 0x1f || buf[1] !== 0x8b) return json(res, 400, { error: 'not gzip' }, cors);
    if (meta.bytes + buf.length > cfg.maxSessionBytes) return json(res, 429, { error: 'session limit' }, cors);

    let text;
    try {
      text = (await gunzip(buf, { maxOutputLength: cfg.maxChunkInflatedBytes })).toString('utf8');
    } catch {
      return json(res, 413, { error: 'bad or too large' }, cors);
    }
    const checked = checkChunk(text);
    if (checked.error) {
      log.warn(`chunk refused for ${shortId(claims.sid)}: ${checked.error}`);
      return json(res, 422, { error: checked.error }, cors);
    }
    const stored = await store.writeChunk(claims.sid, seq, buf);
    if (stored === null) return json(res, 401, { error: 'unauthorized' }, cors);
    if (!stored) {
      res.writeHead(204, cors);
      return res.end(); // retry of a chunk that was already stored
    }
    const ts = checked.events.map(e => e.timestamp);
    const first = new Date(Math.min(...ts)).toISOString();
    const last = new Date(Math.max(...ts)).toISOString();
    // from the session's metadata as it is now, not as it was before this request waited for its body
    const saved = await store.updateMeta(claims.sid, meta => ({
      ...meta,
      bytes: meta.bytes + buf.length,
      chunks: Math.max(meta.chunks, seq + 1),
      updatedAt: new Date().toISOString(),
      firstEventAt: meta.firstEventAt && meta.firstEventAt < first ? meta.firstEventAt : first,
      lastEventAt: meta.lastEventAt && meta.lastEventAt > last ? meta.lastEventAt : last,
    }));
    if (!saved) {
      // deleted while this chunk was stored (account deletion): the chunk goes too, and the session stays deleted
      await store.remove(claims.sid);
      return json(res, 401, { error: 'unauthorized' }, cors);
    }
    res.writeHead(204, cors);
    res.end();
  }

  // Brand assets: REPLAY_ASSETS_DIR (defaults, read-only) and dataDir/assets (managed from Grafana, see manage()). An
  // entry or file of the managed set replaces the default of the same key or name.
  const managedAssetsDir = path.join(cfg.dataDir, 'assets');

  async function readManifest(dir) {
    if (!dir) return {};
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(path.join(dir, 'assets.json'), 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn(`assets manifest failed: ${err.message}`);
      return {};
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const manifest = {};
    for (const [key, entry] of Object.entries(raw)) {
      if (!validAssetKey(key)) continue;
      const parsed = parseAssetEntry(entry);
      if (parsed) manifest[key] = parsed;
    }
    return manifest;
  }

  async function serveAssetsManifest(res) {
    return json(res, 200, { ...(await readManifest(cfg.assetsDir)), ...(await readManifest(managedAssetsDir)) });
  }

  // The asset file of that name: the managed copy first, then REPLAY_ASSETS_DIR (regular files only, no symlinks)
  async function findAssetFile(name) {
    if (!isSafeAssetFile(name)) return null;
    for (const dir of [managedAssetsDir, cfg.assetsDir]) {
      if (!dir) continue;
      const baseDir = path.resolve(dir);
      const target = path.resolve(baseDir, name);
      if (!target.startsWith(baseDir + path.sep)) continue;
      try {
        const stat = await fs.lstat(target);
        if (stat.isFile()) return { target, stat, managed: dir === managedAssetsDir };
      } catch {
        // not in this directory
      }
    }
    return null;
  }

  async function listAssetFiles(dir) {
    if (!dir) return [];
    let names;
    try {
      names = await fs.readdir(dir);
    } catch {
      return [];
    }
    const files = [];
    for (const name of names.sort()) {
      if (!isSafeAssetFile(name)) continue;
      try {
        const stat = await fs.lstat(path.join(dir, name));
        if (stat.isFile()) files.push({ name, size: stat.size });
      } catch {
        // removed meanwhile
      }
    }
    return files;
  }

  async function serveStaticAsset(req, res, rawName) {
    let name;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      return json(res, 404, { error: 'not found' });
    }
    const found = await findAssetFile(name);
    if (!found) return json(res, 404, { error: 'not found' });
    try {
      const data = await fs.readFile(found.target);
      // revalidated on every use: a file replaced from Grafana shows up at once
      const etag = `"${crypto.createHash('sha256').update(data).digest('base64url').slice(0, 22)}"`;
      const headers = {
        'Cache-Control': 'no-cache',
        ETag: etag,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
        'Referrer-Policy': 'no-referrer',
      };
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, headers);
        return res.end();
      }
      res.writeHead(200, { ...headers, 'Content-Type': ASSET_TYPES[path.extname(name)], 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      json(res, 404, { error: 'not found' });
    }
  }

  // ---- Brand assets managed from Grafana: only through the plugin's admin route (X-Replay-Grafana-Secret plus the
  // role the route states, which Grafana checked), and only when REPLAY_GRAFANA_SECRET is set ----
  const fromGrafana = req => secretMatches(req.headers['x-replay-grafana-secret'], cfg.grafanaSecret);
  let assetWrites = Promise.resolve();
  const serialized = fn => {
    const run = assetWrites.then(fn, fn);
    assetWrites = run.catch(() => {});
    return run;
  };
  async function writeAtomic(file, data) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o750 });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tmp, data, { mode: 0o640 });
    await fs.rename(tmp, file);
  }
  const writeManagedManifest = manifest => writeAtomic(path.join(managedAssetsDir, 'assets.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  async function manage(req, res, url) {
    if (!cfg.grafanaSecret) return json(res, 404, { error: 'not found' });
    if (!fromGrafana(req)) return json(res, 401, { error: 'unauthorized' });
    if (req.headers['x-replay-grafana-role'] !== 'Admin') return json(res, 403, { error: 'forbidden' });

    if (url.pathname === '/manage/assets') {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
      const [defaults, overrides, defaultFiles, managedFiles] = await Promise.all([
        readManifest(cfg.assetsDir),
        readManifest(managedAssetsDir),
        listAssetFiles(cfg.assetsDir),
        listAssetFiles(managedAssetsDir),
      ]);
      const managedNames = new Set(managedFiles.map(f => f.name));
      return json(res, 200, {
        defaults,
        overrides,
        files: [...managedFiles.map(f => ({ ...f, source: 'grafana' })), ...defaultFiles.filter(f => !managedNames.has(f.name)).map(f => ({ ...f, source: 'server' }))],
        limits: { maxFileBytes: cfg.maxAssetFileBytes, maxFiles: cfg.maxAssetFiles, maxBytes: cfg.maxAssetBytes },
      });
    }

    const e = /^\/manage\/assets\/entries\/([A-Za-z0-9._-]{1,64})$/.exec(url.pathname);
    if (e && validAssetKey(e[1])) {
      const key = e[1];
      if (req.method === 'PUT') {
        let body;
        try {
          body = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8'));
        } catch {
          return json(res, 400, { error: 'invalid entry' });
        }
        const entry = parseAssetEntry(body);
        if (!entry) return json(res, 400, { error: 'invalid entry' });
        if (entry.file && !(await findAssetFile(entry.file))) return json(res, 400, { error: 'unknown file' });
        await serialized(async () => {
          const overrides = await readManifest(managedAssetsDir);
          overrides[key] = entry;
          await writeManagedManifest(overrides);
        });
        log.info(`assets: entry ${key} saved from Grafana`);
        return json(res, 200, { key, entry });
      }
      if (req.method === 'DELETE') {
        const removed = await serialized(async () => {
          const overrides = await readManifest(managedAssetsDir);
          if (!Object.prototype.hasOwnProperty.call(overrides, key)) return false;
          delete overrides[key];
          await writeManagedManifest(overrides);
          return true;
        });
        if (!removed) return json(res, 404, { error: 'not found' });
        log.info(`assets: entry ${key} removed from Grafana`);
        res.writeHead(204);
        return res.end();
      }
      return json(res, 405, { error: 'method not allowed' });
    }

    const f = /^\/manage\/assets\/files\/([^/]+)$/.exec(url.pathname);
    if (f) {
      let name;
      try {
        name = decodeURIComponent(f[1]);
      } catch {
        return json(res, 404, { error: 'not found' });
      }
      if (!isSafeAssetFile(name)) return json(res, 400, { error: 'invalid file name' });
      const target = path.join(managedAssetsDir, name);
      if (req.method === 'PUT') {
        let data;
        try {
          data = await readBody(req, cfg.maxAssetFileBytes);
        } catch (err) {
          if (err.status === 413) return json(res, 413, { error: 'file too large' });
          throw err;
        }
        if (!assetBytesOk(name, data)) return json(res, 400, { error: 'not a valid file of that type' });
        const result = await serialized(async () => {
          const others = (await listAssetFiles(managedAssetsDir)).filter(x => x.name !== name);
          if (others.length + 1 > cfg.maxAssetFiles || others.reduce((n, x) => n + x.size, 0) + data.length > cfg.maxAssetBytes) return 'full';
          await writeAtomic(target, data);
          return 'ok';
        });
        if (result === 'full') return json(res, 413, { error: 'asset storage full' });
        log.info(`assets: file ${name} (${data.length} bytes) saved from Grafana`);
        return json(res, 200, { name, size: data.length });
      }
      if (req.method === 'DELETE') {
        const removed = await serialized(async () => {
          try {
            const stat = await fs.lstat(target);
            if (!stat.isFile()) return false;
            await fs.rm(target);
            return true;
          } catch {
            return false;
          }
        });
        if (!removed) return json(res, 404, { error: 'not found' });
        log.info(`assets: file ${name} removed from Grafana`);
        res.writeHead(204);
        return res.end();
      }
      return json(res, 405, { error: 'method not allowed' });
    }
    return json(res, 404, { error: 'not found' });
  }

  // the CDN origins the asset entries name (their "url"): the standalone page's CSP admits these for images and fonts
  async function assetOrigins() {
    const merged = { ...(await readManifest(cfg.assetsDir)), ...(await readManifest(managedAssetsDir)) };
    const origins = new Set();
    for (const entry of Object.values(merged)) if (entry && isSafeAssetUrl(entry.url)) origins.add(new URL(entry.url).origin);
    return [...origins].sort((a, b) => a.localeCompare(b));
  }

  async function serveFile(req, res, dir, [file, type], cdnOrigins = []) {
    const cdn = cdnOrigins.map(o => ` ${o}`).join('');
    try {
      const data = await fs.readFile(path.join(dir, file));
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': data.length,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        // Recorded DOM is replayed in rrweb's sandboxed iframe (no allow-scripts); the CSP is a second barrier
        'Content-Security-Policy':
          `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:${cdn}; font-src 'self' data:${cdn}; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'`,
        'Referrer-Policy': 'no-referrer',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      json(res, 404, { error: 'not found' });
    }
  }

  /** Marks a session as kept until `days` from now (capped at maxKeepDays and by the kept-bytes budget). */
  async function keep(res, meta, body, source) {
    const until = keepUntil(body?.days, cfg.maxKeepDays);
    if (!until) return json(res, 400, { error: 'bad days' });
    const reason = keepReason(body?.reason);
    if (!reason) return json(res, 400, { error: 'reason required' });
    if (!isKept(meta) && store.keptBytes() + meta.bytes > cfg.maxKeptBytes) {
      log.warn(`keep refused for ${shortId(meta.sessionId)}: kept storage full`);
      return json(res, 409, { error: 'kept storage full' });
    }
    // an existing longer keep is never shortened
    const keptUntil = isKept(meta) && meta.keepUntil > until ? meta.keepUntil : until;
    await store.saveMeta({ ...meta, keepUntil: keptUntil, keepReason: reason, keptBy: source, keptAt: new Date().toISOString() });
    log.info(`session ${shortId(meta.sessionId)} kept until ${keptUntil} (${source})`);
    return json(res, 200, { kept: true, keepUntil: keptUntil });
  }

  async function unkeep(res, meta) {
    const rest = { ...meta };
    for (const k of ['keepUntil', 'keepReason', 'keptBy', 'keptAt']) delete rest[k];
    await store.saveMeta(rest);
    log.info(`session ${shortId(meta.sessionId)} no longer kept`);
    return json(res, 200, { kept: false });
  }

  async function readJson(req) {
    try {
      return JSON.parse((await readBody(req, 2048)).toString('utf8') || '{}');
    } catch {
      return null;
    }
  }

  // The player's write calls must come from the player page itself (nginx passes Host; browsers always send Origin on
  // POST/DELETE), so another site cannot make a signed-in viewer keep or release a session.
  const sameOrigin = req => {
    try {
      return Boolean(req.headers.origin) && new URL(req.headers.origin).host === req.headers.host;
    } catch {
      return false;
    }
  };

  // Admin API (reverse proxy allow-list + Bearer REPLAY_ADMIN_SECRET)
  async function admin(req, res, url) {
    if (!cfg.adminSecret) return json(res, 404, { error: 'not found' });
    if (!adminAuthorized(req.headers.authorization, cfg.adminSecret)) return json(res, 401, { error: 'unauthorized' });
    const user = /^\/admin\/users\/([\w-]{1,64})$/.exec(url.pathname);
    if (user && req.method === 'DELETE') {
      const removed = await store.removeUser(user[1]);
      if (removed) log.info(`account deletion: removed ${removed} sessions`);
      return json(res, 200, { removed });
    }
    const k = /^\/admin\/sessions\/([A-Za-z0-9_-]{6,64})\/keep$/.exec(url.pathname);
    if (k && req.method === 'POST') {
      const body = await readJson(req);
      if (!body) return json(res, 400, { error: 'bad request' });
      const meta = store.index.get(k[1]);
      // only the session's own user can have it kept (the API passes the reporter's Keycloak sub)
      if (!meta || meta.chunks === 0 || meta.userId !== body.userId) return json(res, 404, { error: 'no replay' });
      return keep(res, meta, body, 'api');
    }
    return json(res, 404, { error: 'not found' });
  }

  // Player API: through the Grafana app plugin's proxy route (REPLAY_GRAFANA_SECRET set, checked in the handler), or
  // through a reverse proxy that signs viewers in (auth_request to Grafana)
  async function player(req, res, url) {
    const k = /^\/api\/sessions\/([A-Za-z0-9_-]{6,64})\/keep$/.exec(url.pathname);
    if (k && (req.method === 'POST' || req.method === 'DELETE')) {
      // through Grafana's proxy, Grafana's own CSRF check covers the write (and Host is this server's, not Grafana's)
      if (!cfg.grafanaSecret && !sameOrigin(req)) return json(res, 403, { error: 'origin' });
      const meta = store.index.get(k[1]);
      if (!meta || meta.chunks === 0) return json(res, 404, { error: 'no replay' });
      if (req.method === 'DELETE') return unkeep(res, meta);
      const body = await readJson(req);
      if (!body) return json(res, 400, { error: 'bad request' });
      return keep(res, meta, body, 'player');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
    if (STATIC[url.pathname]) return serveFile(req, res, cfg.publicDir, STATIC[url.pathname], STATIC[url.pathname][1].startsWith('text/html') ? await assetOrigins() : []);
    if (PLAYER_ASSETS[url.pathname]) return serveFile(req, res, cfg.playerDir, PLAYER_ASSETS[url.pathname]);
    if (url.pathname === '/api/assets') return serveAssetsManifest(res);
    if (url.pathname.startsWith('/static-assets/')) return serveStaticAsset(req, res, url.pathname.slice('/static-assets/'.length));
    // the plugin's configuration page checks the connection here: "verified" = the request carried the shared secret
    if (url.pathname === '/api/connection') return json(res, 200, { grafanaSecret: cfg.grafanaSecret ? 'verified' : 'off', manageAssets: Boolean(cfg.grafanaSecret) });
    if (url.pathname === '/api/sessions') {
      const user = url.searchParams.get('user') || url.searchParams.get('user_id') || '';
      const platform = url.searchParams.get('platform') || '';
      const env = url.searchParams.get('env') || url.searchParams.get('environment') || '';
      const keptOnly = url.searchParams.get('kept') === '1';
      const fromMs = parseTimeMs(url.searchParams.get('from'));
      const toMs = parseTimeMs(url.searchParams.get('to'));

      const rawPage = url.searchParams.get('page');
      const rawPageSize = url.searchParams.get('pageSize');
      const rawLimit = url.searchParams.get('limit');
      const hasPage = rawPage !== null && rawPage !== '';
      const hasPageSize = rawPageSize !== null && rawPageSize !== '';
      const hasLimit = rawLimit !== null && rawLimit !== '';

      const parsedPage = hasPage ? Math.trunc(Number(rawPage)) : 1;
      const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;
      let pageSize;
      if (!hasPage && !hasPageSize && hasLimit) {
        const parsedLimit = Math.trunc(Number(rawLimit));
        pageSize = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(parsedLimit, 500) : 100;
      } else {
        const parsedSize = hasPageSize ? Math.trunc(Number(rawPageSize)) : 25;
        pageSize = Number.isFinite(parsedSize) && parsedSize >= 1 ? Math.min(parsedSize, 200) : 25;
      }

      const allRecorded = [];
      const platformSet = new Set();
      const envSet = new Set();
      const now = Date.now();
      for (const m of store.index.values()) {
        if (m.chunks <= 0) continue;
        allRecorded.push(m);
        if (m.platform) platformSet.add(m.platform);
        if (m.environment) envSet.add(m.environment);
      }
      const platforms = [...platformSet].sort();
      const environments = [...envSet].sort();

      const filtered = allRecorded
        .filter(m => {
          if (user && m.userId !== user) return false;
          if (platform && m.platform !== platform) return false;
          if (env && m.environment !== env) return false;
          if (keptOnly && !isKept(m, now)) return false;
          if (fromMs !== null || toMs !== null) {
            const ts = sessionStartMs(m);
            if (!Number.isFinite(ts)) return false;
            if (fromMs !== null && ts < fromMs) return false;
            if (toMs !== null && ts > toMs) return false;
          }
          return true;
        })
        .sort(compareSessionsDesc);

      const total = filtered.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const offset = (page - 1) * pageSize;
      const sessions = filtered.slice(offset, offset + pageSize);
      return json(res, 200, {
        sessions,
        total,
        page,
        pageSize,
        totalPages,
        retentionDays: cfg.retentionDays,
        maxKeepDays: cfg.maxKeepDays,
        platforms,
        environments,
      });
    }
    const m = /^\/api\/sessions\/([A-Za-z0-9_-]{6,64})$/.exec(url.pathname);
    if (m) {
      const meta = store.index.get(m[1]);
      if (!meta || meta.chunks === 0) return json(res, 404, { error: 'no replay' });
      return json(res, 200, { meta, events: await store.readEvents(m[1]) });
    }
    return json(res, 404, { error: 'not found' });
  }

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://replay.local');
    try {
      if (url.pathname.startsWith('/ingest/')) {
        const cors = corsHeaders(req.headers.origin, cfg.allowedOrigins);
        if (req.headers.origin && !cors['Access-Control-Allow-Origin']) return json(res, 403, { error: 'origin' });
        if (req.method === 'OPTIONS') {
          res.writeHead(204, cors);
          return res.end();
        }
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }, cors);
        if (url.pathname === '/ingest/session') return await startSession(req, res, cors);
        if (url.pathname === '/ingest/chunk') return await uploadChunk(req, res, url, cors);
        return json(res, 404, { error: 'not found' }, cors);
      }
      if (url.pathname.startsWith('/admin/')) return await admin(req, res, url);
      if (url.pathname === '/healthz') return json(res, 200, { ok: true, sessions: store.index.size, bytes: store.totalBytes(), keptBytes: store.keptBytes() });
      if (url.pathname === '/manage' || url.pathname.startsWith('/manage/')) return await manage(req, res, url);
      if (cfg.grafanaSecret && !fromGrafana(req)) return json(res, 401, { error: 'unauthorized' });
      return await player(req, res, url);
    } catch (err) {
      log.error(`request failed: ${err.message}`);
      if (!res.headersSent) json(res, 500, { error: 'internal' });
      else res.destroy();
    }
  };
}

async function main() {
  const cfg = config();
  const store = new ReplayStore(cfg);
  await store.load();
  const sweep = async () => {
    try {
      const n = await store.sweep();
      if (n) console.info(`retention: removed ${n} sessions older than ${cfg.retentionDays} days`);
    } catch (err) {
      console.error(`retention sweep failed: ${err.message}`);
    }
  };
  await sweep();
  setInterval(sweep, 3600 * 1000).unref();
  const server = http.createServer(createApp(cfg, { store }));
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.listen(cfg.port, cfg.host, () =>
    console.info(
      `session replay listening on ${cfg.host}:${cfg.port}, ${store.index.size} sessions, sample rate ${cfg.sampleRate}, ${cfg.alwaysRecord.length} always recorded, retention ${cfg.retentionDays} days, admin API ${cfg.adminSecret ? 'on' : 'off'}, Grafana secret ${cfg.grafanaSecret ? 'on' : 'off'}`,
    ),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) main();
