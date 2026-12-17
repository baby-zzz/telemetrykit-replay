// Pure logic of the session logs panel (Faro logs of a session, read from Loki through Grafana's data source proxy).
// Runs in the browser as a classic script (window.SessionLogs) and in node tests (globalThis.SessionLogs). It also holds
// the player's pure asset logic (window.ReplayAssets) and the session list's refresh and time logic (window.ReplayTime),
// since the Grafana plugin loads only this script beside player.js.
(function (root) {
  const SESSION_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
  const MAX_LINES = 5000;
  const PAD_MS = 5 * 60 * 1000;
  const NOISY_PREFIXES = ['sdk_', 'app_', 'browser_', 'user_', 'session_', 'page_', 'view_', 'event_domain', 'trace_', 'span_'];
  const NOISY_KEYS = new Set(['timestamp', 'kind', 'level', 'message', 'type', 'value', 'stacktrace', 'event_name', 'session_id', 'page_url', 'view_name', 'service_name', 'env', 'source']);

  function parseLogfmt(line) {
    const out = {};
    const s = String(line ?? '');
    const n = s.length;
    let i = 0;
    while (i < n) {
      while (i < n && /\s/.test(s[i])) i++;
      if (i >= n) break;
      const ks = i;
      while (i < n && s[i] !== '=' && !/\s/.test(s[i])) i++;
      const key = s.slice(ks, i);
      if (!key) {
        i++;
        continue;
      }
      if (s[i] !== '=') {
        out[key] = '';
        continue;
      }
      i++;
      let value = '';
      if (s[i] === '"') {
        i++;
        while (i < n && s[i] !== '"') {
          if (s[i] === '\\' && i + 1 < n) {
            const c = s[i + 1];
            value += c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : c;
            i += 2;
          } else {
            value += s[i++];
          }
        }
        i++;
      } else {
        const vs = i;
        while (i < n && !/\s/.test(s[i])) i++;
        value = s.slice(vs, i);
      }
      out[key] = value;
    }
    return out;
  }

  // "2026-12-14 00:00:00.016 +0000 UTC" -> ms since epoch, or null
  function parseFaroTimestamp(str) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?\s*(?:([+-])(\d{2}):?(\d{2}))?(?:\s*(?:UTC|Z))?$/.exec(String(str ?? '').trim());
    if (!m) return null;
    const frac = m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000 + 1e-6) : 0;
    let ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], frac);
    if (!Number.isFinite(ms)) return null;
    if (m[8]) ms -= (m[8] === '-' ? -1 : 1) * (+m[9] * 60 + +m[10]) * 60000;
    return ms;
  }

  const short = (v, max = 80) => {
    const s = String(v ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };
  const isNoisy = k => NOISY_KEYS.has(k) || NOISY_PREFIXES.some(p => k.startsWith(p) && !k.startsWith('event_data_'));

  function summarize(category, f) {
    const extra = (prefix, max) =>
      Object.keys(f)
        .filter(k => k.startsWith(prefix) && f[k] !== '')
        .slice(0, max)
        .map(k => `${k.slice(prefix.length)}=${short(f[k], 40)}`);
    if (category === 'error' && f.kind === 'exception') return short([f.type, f.value].filter(Boolean).join(': ') || f.message || 'exception', 300);
    if (f.kind === 'log' || (category === 'error' && f.message)) return short(f.message || '', 300);
    if (f.kind === 'event' || f.event_name) {
      return short([f.event_name || 'event', ...extra('event_data_', 3)].join(' '), 300);
    }
    if (f.kind === 'measurement') {
      const vals = Object.keys(f)
        .filter(k => k.startsWith('value_') || k.startsWith('values_'))
        .slice(0, 4)
        .map(k => `${k.replace(/^values?_/, '')}=${short(f[k], 20)}`);
      if (f.value && !vals.length) vals.push(short(f.value, 20));
      return short([f.type || 'measurement', ...vals].join(' '), 300);
    }
    const rest = Object.keys(f)
      .filter(k => !isNoisy(k) && f[k] !== '')
      .slice(0, 4)
      .map(k => `${k}=${short(f[k], 40)}`);
    return short(rest.join(' ') || f.view_name || f.message || f.kind || '', 300);
  }

  function categoryOf(f) {
    const level = String(f.level || '').toLowerCase();
    if (f.kind === 'exception' || level === 'error' || level === 'critical' || level === 'fatal') return 'error';
    if (f.kind === 'measurement') return 'measurement';
    if (f.kind === 'view' || f.kind === 'page' || f.event_name === 'view_changed') return 'view';
    if (f.kind === 'event') return 'event';
    return 'log';
  }

  // Loki query_range response -> entries sorted by time (stable); ts in ms of the device clock
  function toEntries(resp) {
    const result = resp?.data?.result;
    const entries = [];
    if (!Array.isArray(result)) return entries;
    for (const stream of result) {
      for (const pair of stream?.values || []) {
        const [ns, line] = pair;
        const fields = parseLogfmt(line);
        let ts = parseFaroTimestamp(fields.timestamp);
        if (ts === null) {
          const lokiMs = Math.floor(Number(ns) / 1e6);
          ts = Number.isFinite(lokiMs) ? lokiMs : 0;
        }
        const kind = categoryOf(fields);
        entries.push({ ts, kind, level: String(fields.level || ''), text: summarize(kind, fields), fields, seq: entries.length, line: String(line ?? '') });
      }
    }
    entries.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    return entries;
  }

  // index of the last entry with ts <= tsMs, or -1
  function currentIndex(entries, tsMs) {
    let lo = 0;
    let hi = entries.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (entries[mid].ts <= tsMs) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  const validSessionId = sid => typeof sid === 'string' && SESSION_ID_RE.test(sid);

  // Where the logs are: the Loki data source (uid) and the stream selector of the Faro lines, from the Grafana app
  // plugin's settings (lokiUid, logSelector); these defaults when unset or not usable
  const DEFAULT_LOKI_UID = 'loki';
  const DEFAULT_LOG_SELECTOR = '{source="faro"}';
  const lokiUidOf = v => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : DEFAULT_LOKI_UID);
  const logSelectorOf = v => (typeof v === 'string' && v.length <= 200 && /^\{[^{}\n\r`]*\}$/.test(v.trim()) ? v.trim() : DEFAULT_LOG_SELECTOR);
  // Grafana's sub path ('' at the root): the part before /api/plugin-proxy/ when the player runs through the plugin
  const grafanaBaseOf = pathname => {
    const i = String(pathname || '').indexOf('/api/plugin-proxy/');
    return i > 0 ? pathname.slice(0, i) : '';
  };

  function buildQuery(sid, selector) {
    return validSessionId(sid) ? `${logSelectorOf(selector)} |= "session_id=${sid}" | logfmt | session_id="${sid}"` : null;
  }

  function buildLokiUrl(sid, startMs, endMs, limit = MAX_LINES, { base = '', lokiUid, logSelector } = {}) {
    const query = buildQuery(sid, logSelector);
    if (!query || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
    const p = new URLSearchParams({ query, start: `${Math.floor(startMs)}000000`, end: `${Math.ceil(endMs)}000000`, limit: String(limit), direction: 'forward' });
    return `${base}/api/datasources/proxy/uid/${lokiUidOf(lokiUid)}/loki/api/v1/query_range?${p.toString()}`;
  }

  // Grafana Explore with the session's Faro logs
  function exploreUrl(sid, { base = '', lokiUid, logSelector } = {}) {
    const panes = { a: { datasource: lokiUidOf(lokiUid), queries: [{ refId: 'A', expr: `${logSelectorOf(logSelector)} | logfmt | session_id="${sid}"` }], range: { from: 'now-30d', to: 'now' } } };
    return `${base}/explore?schemaVersion=1&panes=${encodeURIComponent(JSON.stringify(panes))}`;
  }

  // "m:ss.s" offset from the replay start, negative allowed
  function formatOffset(ms) {
    const neg = ms < 0;
    const tenths = Math.round(Math.abs(ms) / 100);
    const m = Math.floor(tenths / 600);
    const s = (tenths % 600) / 10;
    return `${neg ? '-' : ''}${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
  }

  // "true"/"false" -> boolean, plain decimals that round-trip -> number, everything else stays a string
  function typeValue(v) {
    if (typeof v !== 'string') return v;
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^-?\d+(\.\d+)?$/.test(v) && v.length <= 15 && String(Number(v)) === v) return Number(v);
    return v;
  }

  const DETAIL_PREFIXES = ['event_data_', 'session_attr_', 'context_', 'values_', 'value_', 'app_', 'browser_', 'session_', 'user_', 'sdk_', 'page_', 'view_', 'trace_', 'span_'];

  // fields of one log line -> nested object for the details view
  function toDetail(fields, fallbackTs) {
    const f = fields || {};
    const used = new Set();
    const out = {};
    const get = k => {
      used.add(k);
      return typeValue(f[k]);
    };
    const has = k => Object.prototype.hasOwnProperty.call(f, k) && f[k] !== '';
    const take = (prefix, into = {}) => {
      for (const k of Object.keys(f)) {
        if (used.has(k) || !k.startsWith(prefix) || k === prefix) continue;
        used.add(k);
        into[k.slice(prefix.length)] = typeValue(f[k]);
      }
      return into;
    };
    const put = (key, obj) => {
      if (Object.keys(obj).length) out[key] = obj;
    };
    if (has('kind')) out.kind = get('kind');
    const ms = parseFaroTimestamp(f.timestamp) ?? (Number.isFinite(fallbackTs) ? fallbackTs : null);
    if (ms !== null) out.time = new Date(ms).toISOString();
    used.add('timestamp');
    for (const k of ['message', 'level', 'type', 'value']) if (has(k)) out[k] = get(k);
    if (has('stacktrace')) {
      used.add('stacktrace');
      out.stacktrace = f.stacktrace.includes('\n') ? f.stacktrace.split('\n').filter(l => l.trim() !== '') : f.stacktrace;
    }
    const event = {};
    if (has('event_name')) event.name = get('event_name');
    if (has('event_domain')) event.domain = get('event_domain');
    const data = take('event_data_');
    if (Object.keys(data).length) event.data = data;
    put('event', event);
    const values = take('values_', take('value_'));
    put('values', values);
    put('context', take('context_'));
    put('view', take('view_'));
    put('page', take('page_'));
    put('app', take('app_'));
    put('browser', take('browser_'));
    const session = {};
    if (has('session_id')) session.id = get('session_id');
    const attr = take('session_attr_');
    take('session_', session);
    if (Object.keys(attr).length) session.attr = attr;
    put('session', session);
    const user = {};
    if (has('user_id')) user.id = get('user_id');
    take('user_', user);
    put('user', user);
    put('sdk', take('sdk_'));
    put('trace', take('trace_'));
    put('span', take('span_'));
    for (const k of Object.keys(f)) if (!used.has(k)) out[k] = typeValue(f[k]);
    return out;
  }

  // pretty JSON (2 spaces) as tokens {t: key|string|number|boolean|null|punct, s} for DOM rendering without innerHTML
  function detailTokens(value) {
    const toks = [];
    const push = (t, s) => toks.push({ t, s });
    const walk = (v, depth) => {
      const pad = '  '.repeat(depth);
      if (Array.isArray(v) || (v && typeof v === 'object')) {
        const isArr = Array.isArray(v);
        const keys = isArr ? v.map((_, i) => i) : Object.keys(v);
        const [open, close] = isArr ? ['[', ']'] : ['{', '}'];
        if (!keys.length) return push('punct', open + close);
        push('punct', `${open}\n`);
        keys.forEach((k, i) => {
          push('punct', `${pad}  `);
          if (!isArr) {
            push('key', JSON.stringify(k));
            push('punct', ': ');
          }
          walk(v[k], depth + 1);
          push('punct', i < keys.length - 1 ? ',\n' : '\n');
        });
        return push('punct', pad + close);
      }
      if (v === null || v === undefined) return push('null', 'null');
      if (typeof v === 'number') return push('number', String(v));
      if (typeof v === 'boolean') return push('boolean', String(v));
      return push('string', JSON.stringify(String(v)));
    };
    walk(value, 0);
    return toks;
  }

  root.SessionLogs = { parseLogfmt, parseFaroTimestamp, toEntries, currentIndex, buildLokiUrl, buildQuery, exploreUrl, lokiUidOf, logSelectorOf, grafanaBaseOf, DEFAULT_LOKI_UID, DEFAULT_LOG_SELECTOR, validSessionId, formatOffset, typeValue, toDetail, detailTokens, DETAIL_PREFIXES, MAX_LINES, PAD_MS };

  // ---- Brand asset matching and CDN assets for the recording's own CSS (window.ReplayAssets) ----
  // An asset entry may give an https "url" (a CDN) instead of a file. The recording's CSS can name resources a browser
  // cannot load (an Electron window's custom scheme: url(app://bundle/assets/Icons-Regular-Db9RwDq_.woff2)); such a URL
  // is looked up by its file name without the build hash ("Icons-Regular") and, when an entry with a "url" has that key,
  // replaced by it, "{ext}" standing for the recorded file's extension.
  const ASSET_URL_RE = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9._~%/@+{}-]*$/;
  const LOADABLE_SCHEME_RE = /^(?:https?|data|blob):/i;
  const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
  const CSS_URL_RE = /url\(\s*(['"]?)([^'")\s]+)\1\s*\)/g;
  const BUILD_HASH_RE = /-[A-Za-z0-9_-]{8}$/;

  const validAssetUrl = url => typeof url === 'string' && url.length <= 512 && ASSET_URL_RE.test(url);

  /** The asset key of an unloadable resource URL (file name, no extension, no build hash), or null. */
  function cssResourceKey(url) {
    if (typeof url !== 'string' || !SCHEME_RE.test(url) || LOADABLE_SCHEME_RE.test(url)) return null;
    const name = url.split(/[?#]/)[0].split('/').pop() || '';
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return null;
    const ext = name.slice(dot + 1);
    if (!/^[A-Za-z0-9]{1,8}$/.test(ext)) return null;
    return { key: name.slice(0, dot).replace(BUILD_HASH_RE, ''), ext };
  }

  /** cssText with every unloadable url(...) that an asset entry's "url" covers pointed at that URL. */
  function rewriteCssUrls(cssText, assetMap) {
    if (typeof cssText !== 'string' || !cssText.includes('url(') || !assetMap || typeof assetMap !== 'object') return cssText;
    return cssText.replace(CSS_URL_RE, (whole, _q, url) => {
      const res = cssResourceKey(url);
      if (!res || !Object.prototype.hasOwnProperty.call(assetMap, res.key)) return whole;
      const target = assetMap[res.key]?.url;
      if (!validAssetUrl(target)) return whole;
      return `url('${target.replaceAll('{ext}', res.ext)}')`;
    });
  }

  /**
   * The asset keys an element's attributes name (data-tk-asset, then data-tk-id) and, for a blocked element only, the
   * keys of the entries whose "classes" list one of the element's own or its parent's CSS classes (recordings made
   * before the app tagged its images). Entries are tried in this order.
   */
  function candidateKeys(attrs, assetMap, { blocked = false, classes = [], parentClasses = [] } = {}) {
    const keys = ['data-tk-asset', 'data-tk-id'].map(attr => attrs?.[attr]).filter(k => typeof k === 'string' && k);
    if (blocked && assetMap && typeof assetMap === 'object') {
      const own = new Set([...classes, ...parentClasses]);
      for (const [key, entry] of Object.entries(assetMap)) {
        if (Array.isArray(entry?.classes) && entry.classes.some(c => own.has(c)) && !keys.includes(key)) keys.push(key);
      }
    }
    return keys;
  }

  root.ReplayAssets = { rewriteCssUrls, cssResourceKey, validAssetUrl, candidateKeys, ASSET_URL_RE };

  // ---- Session list: auto refresh and relative time ranges, as on a Grafana dashboard (window.ReplayTime) ----
  // ?refresh=<interval> reloads the list every interval (Grafana's picker values); ?from=now-24h is a range relative to
  // the time of each request, so the list keeps moving with the clock.
  const REFRESH_INTERVALS = ['5s', '10s', '30s', '1m', '5m', '15m', '30m', '1h', '2h', '1d'];
  const UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
  const RELATIVE_RE = /^now(?:-(\d{1,4})([mhdw]))?$/;

  /** Milliseconds of a refresh interval from the picker, or 0 (off) for anything else. */
  function refreshMs(value) {
    if (!REFRESH_INTERVALS.includes(value)) return 0;
    return Number(value.slice(0, -1)) * UNIT_MS[value.slice(-1)];
  }

  /** True for a relative time such as now, now-15m, now-24h, now-7d or now-2w. */
  const isRelativeTime = value => typeof value === 'string' && RELATIVE_RE.test(value.trim());

  /** An ISO time for the API: a relative time resolved against nowMs, anything else unchanged ('' for empty). */
  function resolveTime(value, nowMs = Date.now()) {
    const v = typeof value === 'string' ? value.trim() : '';
    const m = RELATIVE_RE.exec(v);
    if (!m) return v;
    const offset = m[1] ? Number(m[1]) * UNIT_MS[m[2]] : 0;
    return new Date(nowMs - offset).toISOString();
  }

  root.ReplayTime = { REFRESH_INTERVALS, refreshMs, isRelativeTime, resolveTime };
})(typeof globalThis !== 'undefined' ? globalThis : window);
