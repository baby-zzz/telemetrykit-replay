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

  // ---- The device's own buttons: `device_button` and `app_left` events of the TelemetryKit libraries ----
  const BUTTON_NAMES = {
    volume_up: 'Volume up',
    volume_down: 'Volume down',
    stem_primary: 'Main button',
    stem_1: 'Button 1',
    stem_2: 'Button 2',
    stem_3: 'Button 3',
    crown: 'Crown',
  };
  const MAX_HOLD_MS = 10000;
  const heldMs = f => {
    const ms = Number(f.event_data_duration_ms);
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_HOLD_MS) : 0;
  };

  // The log line of such an event in words, or null for any other line
  function describeButton(f) {
    if (f.event_name === 'app_left') return f.event_data_reason === 'screen_off' ? 'App left (screen off)' : 'App left';
    if (f.event_name !== 'device_button') return null;
    const name = Object.hasOwn(BUTTON_NAMES, f.event_data_button) ? BUTTON_NAMES[f.event_data_button] : null;
    if (!name) return null;
    switch (f.event_data_action) {
      case 'press':
        return `${name}: pressed`;
      case 'long_press':
        return `${name}: long press${heldMs(f) ? ` (${(heldMs(f) / 1000).toFixed(1)} s)` : ''}`;
      case 'turn':
        return `${name}: turned ${f.event_data_direction === 'down' ? 'down' : 'up'}`;
      // an iPhone tells an app only that the volume changed, by a button or in Control Center
      case 'volume_changed':
        return `${name}: volume changed`;
      case 'volume_changing':
        return `${name}: volume still changing`;
      default:
        return null;
    }
  }

  // The presses to show on the drawn device, by the time they began: { ts, button, kind: tap|hold|turn, ms, down }
  function buttonPresses(entries) {
    const out = [];
    for (const { ts, fields: f } of entries) {
      if (f.event_name !== 'device_button' || !describeButton(f)) continue;
      const action = f.event_data_action;
      const kind = action === 'turn' ? 'turn' : action === 'long_press' || action === 'volume_changing' ? 'hold' : 'tap';
      // Android reports a press when the button is let go
      const ms = heldMs(f);
      out.push({ ts: ts - ms, button: f.event_data_button, kind, ms: kind === 'hold' ? ms || 1000 : 0, down: f.event_data_direction === 'down' });
    }
    return out.sort((a, b) => a.ts - b.ts);
  }

  // Those the replay clock passed going from one moment to the next. A longer step is a seek, except while the player
  // hurries through an idle stretch: then the last one is still shown.
  const MAX_STEP_MS = 1000;
  function pressesBetween(presses, from, to, skipping = false) {
    if (!(to > from) || (to - from > MAX_STEP_MS && !skipping)) return [];
    const passed = presses.filter(p => p.ts > from && p.ts <= to);
    return to - from > MAX_STEP_MS ? passed.slice(-1) : passed;
  }

  // The class of the drawn button, or null when the frame has none for it (no guessing)
  function buttonClass(device, button) {
    if (device === 'phone') return { volume_up: 'phone-button-volume-up', volume_down: 'phone-button-volume-down' }[button] ?? null;
    if (device !== 'watch-round' && device !== 'watch-square') return null;
    if (button === 'crown' || button === 'stem_primary') return 'watch-crown';
    if (device === 'watch-round') return { stem_1: 'watch-stem-1', stem_2: 'watch-stem-2' }[button] ?? null;
    return button === 'stem_1' ? 'watch-button' : null;
  }

  function summarize(category, f) {
    const extra = (prefix, max) =>
      Object.keys(f)
        .filter(k => k.startsWith(prefix) && f[k] !== '')
        .slice(0, max)
        .map(k => `${k.slice(prefix.length)}=${short(f[k], 40)}`);
    if (category === 'error' && f.kind === 'exception') return short([f.type, f.value].filter(Boolean).join(': ') || f.message || 'exception', 300);
    if (f.kind === 'log' || (category === 'error' && f.message)) return short(f.message || '', 300);
    const button = describeButton(f);
    if (button) return button;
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

  root.ReplayButtons = { buttonPresses, pressesBetween, buttonClass };

  // the recording library of a session: a TelemetryKit client's version, another library with its name, '' when not sent;
  // inline: the piece of the player's header, with the name and a separator
  function sdkLabel(meta, inline = false) {
    if (!meta?.sdkName || !meta.sdkVersion) return '';
    if (inline) return `${meta.sdkName} ${meta.sdkVersion} · `;
    return meta.sdkName.startsWith('telemetrykit-') ? meta.sdkVersion : `${meta.sdkName} ${meta.sdkVersion}`;
  }

  root.SessionLogs = { sdkLabel, parseLogfmt, parseFaroTimestamp, toEntries, currentIndex, buildLokiUrl, buildQuery, exploreUrl, lokiUidOf, logSelectorOf, grafanaBaseOf, DEFAULT_LOKI_UID, DEFAULT_LOG_SELECTOR, validSessionId, formatOffset, typeValue, toDetail, detailTokens, DETAIL_PREFIXES, MAX_LINES, PAD_MS };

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

  // ---- Native wireframe fidelity (window.ReplayWireframe) ----
  // The wireframe encoder's own stylesheet draws rows, buttons and switches generically. These defaults, appended to that
  // stylesheet by the player, make a recording look like the Material 3 app it came from: checkbox and radio indicators,
  // filter chips, filled pill buttons, and M3 switches. They are plain selectors, so any inline style the recording carries
  // still wins, and they only match `.tk-*` wireframe nodes, never a web (rrweb DOM) recording.
  const WF_TOKENS = {
    dark: { out: '#cac4d0', pri: '#d8c9fe', onp: '#2e063d', row: 'rgba(255,255,255,.04)', rowBorder: 'rgba(255,255,255,.10)', rowOn: 'rgba(216,201,254,.10)', rowOnBorder: 'rgba(216,201,254,.32)', panel: '#1f0a2a', track: 'rgba(255,255,255,.06)', thumb: '#938f99', tonal: 'rgba(216,201,254,.14)' },
    light: { out: '#49454f', pri: '#2e063d', onp: '#ffffff', row: 'rgba(46,6,61,.03)', rowBorder: 'rgba(46,6,61,.14)', rowOn: 'rgba(46,6,61,.08)', rowOnBorder: 'rgba(46,6,61,.40)', panel: '#fbf7ff', track: '#e7e0ec', thumb: '#79747e', tonal: 'rgba(46,6,61,.08)' },
  };
  /** CSS appended to a wireframe recording's stylesheet; `theme` is 'dark' or 'light' (anything else: light, like the encoder's defaults). */
  function wireframeCss(theme) {
    const t = WF_TOKENS[theme === 'dark' ? 'dark' : 'light'];
    const rowOn = suffix => ['.tk-checked', '.tk-selected'].map(c => `.tk-node.tk-row${c}:not(.tk-chip)${suffix}`).join(',');
    const sw = c => `.tk-node.tk-switch:not(.tk-row)${c}`;
    return [
      // rows: flat tonal surface instead of the encoder's slate box with a blue selection border
      `.tk-node.tk-row:not(.tk-chip){background:${t.row};border-color:${t.rowBorder};}`,
      `${rowOn('')}{background:${t.rowOn};border-color:${t.rowOnBorder};}`,
      // filter chips (a checkbox/radio row narrower than a list row): 8px radius, tonal when selected
      `.tk-node.tk-row.tk-chip{border-radius:8px;background:transparent;border:1px solid ${t.rowBorder};}`,
      `.tk-node.tk-row.tk-chip.tk-checked,.tk-node.tk-row.tk-chip.tk-selected{background:${t.rowOn};border-color:${t.rowOnBorder};}`,
      // indicator: --tk-ind is the indicator's centre from the row's left edge (the player sets it from the label's position)
      '.tk-node.tk-checkbox.tk-row:not(.tk-chip)::before,.tk-node.tk-radio.tk-row:not(.tk-chip)::before{content:"";position:absolute;box-sizing:border-box;top:50%;left:calc(var(--tk-ind,14px) - 10px);width:20px;height:20px;margin-top:-10px;}',
      `.tk-node.tk-checkbox.tk-row:not(.tk-chip)::before{width:18px;height:18px;margin-top:-9px;left:calc(var(--tk-ind,14px) - 9px);border:2px solid ${t.out};border-radius:2px;}`,
      `.tk-node.tk-radio.tk-row:not(.tk-chip)::before{border:2px solid ${t.out};border-radius:50%;}`,
      `${rowOn('::before')}{border-color:${t.pri};}`,
      `.tk-node.tk-checkbox.tk-checked.tk-row:not(.tk-chip)::before,.tk-node.tk-checkbox.tk-selected.tk-row:not(.tk-chip)::before{background:${t.pri};}`,
      `.tk-node.tk-checkbox.tk-row:not(.tk-chip)::after,.tk-node.tk-radio.tk-row:not(.tk-chip)::after{content:"";position:absolute;display:none;box-sizing:border-box;}`,
      `.tk-node.tk-checkbox.tk-row:not(.tk-chip)::after{top:50%;left:calc(var(--tk-ind,14px) - 3px);width:6px;height:11px;margin-top:-7px;border:solid ${t.onp};border-width:0 2px 2px 0;transform:rotate(45deg);}`,
      `.tk-node.tk-radio.tk-row:not(.tk-chip)::after{top:50%;left:calc(var(--tk-ind,14px) - 5px);width:10px;height:10px;margin-top:-5px;border-radius:50%;background:${t.pri};}`,
      `${rowOn('::after')}{display:block;}`,
      // M3 switch: 52x32 track, outlined small thumb when off, filled track and large thumb when on
      `${sw('')}{background:${t.track};border:2px solid ${t.thumb};padding:0 6px;}`,
      `${sw('::before')}{width:16px;height:16px;background:${t.thumb};box-shadow:none;}`,
      `${sw('.tk-checked')}{background:${t.pri};border-color:${t.pri};padding:0 4px;}`,
      `${sw('.tk-checked::before')}{width:24px;height:24px;background:${t.onp};margin-left:auto;}`,
      `.tk-node.tk-container.tk-card.tk-panel{background:${t.panel};border:none;border-radius:0;box-shadow:-6px 0 24px rgba(0,0,0,.35);}`,
      // buttons: filled "light" buttons are the app's yellow container with a full radius; tonal otherwise; disabled keeps its hue at low strength
      `.tk-node.tk-button{background:${t.tonal};border:none;box-shadow:none;}`,
      '.tk-node.tk-button.tk-btn-light{background:#fffbb9;color:#1a0422;border:none;border-radius:999px;box-shadow:none;}',
      '.tk-node.tk-button.tk-disabled{opacity:1;}',
      // a dismiss target (a full-screen button): never a tonal pill; an inline rgba background stays as the dimming scrim
      '.tk-node.tk-button.tk-scrim{background:transparent;border:none;box-shadow:none;border-radius:0;}',
      // a button the app draws as plain text: no captured background, no filled style
      '.tk-node.tk-button.tk-text-btn{background:transparent;border:none;box-shadow:none;}',
      `.tk-node.tk-button.tk-disabled{background:${t.tonal};}`,
      '.tk-node.tk-button.tk-btn-light.tk-disabled{background:rgba(255,251,185,.38);border:none;}',
      '.tk-node.tk-button.tk-btn-light.tk-disabled>.tk-text{opacity:.6;}',
      // an icon the player has no glyph for: a soft filled disc. Never an outline: an outlined square reads as a checkbox, a ring as a radio button
      `.tk-node.tk-icon.tk-has-icon{background:transparent}.tk-node.tk-icon:not(.tk-has-icon){background:${t.out};border:none;border-radius:999px;opacity:.22;}`,
      '.tk-node.tk-icon:not(.tk-has-icon)::before{display:none;}',
    ].join('');
  }

  /** The `left`, `top`, `width` and `height` (px) of a wireframe node's inline `position:fixed` style, or null. */
  function fixedBox(style) {
    if (typeof style !== 'string') return null;
    const box = {};
    for (const k of ['left', 'top', 'width', 'height']) {
      const m = new RegExp(`(?:^|;)\\s*${k}\\s*:\\s*(-?[\\d.]+)px`, 'i').exec(style);
      if (!m) return null;
      box[k] = Number(m[1]);
    }
    return box;
  }

  /** A checkbox/radio "row" as wide as a chip, not a list row. */
  function isChipRow(box, viewport) {
    // on a watch a list row is itself narrower than a phone's chip limit
    const limit = viewport?.width ? Math.min(150, viewport.width * 0.6) : 150;
    return Boolean(box) && box.width < limit && box.height <= 40;
  }

  /** A tall, narrow card (a drawer such as the profile panel), not a list card. */
  function isPanel(box) {
    return Boolean(box) && box.height >= 560 && box.width <= 360;
  }

  /** Icons that point onward and so follow the label (a "Next" button), unlike a leading icon. */
  const TRAILING_ICONS = new Set(['chevron-right']);
  const ICON_SIZE = 20;
  const ICON_GAP = 8;

  /**
   * Where a button's icon goes when the button also has a label: `{ style, textLeft }`. The label keeps the position the
   * app recorded (it is `position:fixed`), so the icon goes beside it: before it, after it for a trailing icon. When
   * there is no room before the label, the icon moves to the button's left edge and `textLeft` (px from the button's
   * left edge) says where the label must start; otherwise `textLeft` is null. No label: null (the caller centres the icon).
   */
  function buttonIconStyle(iconKey, button, text) {
    if (!button || !text) return null;
    const textLeft = text.left - button.left;
    let size = ICON_SIZE;
    let gap = ICON_GAP;
    let left;
    let shiftTo = null;
    if (TRAILING_ICONS.has(iconKey)) {
      left = Math.min(textLeft + text.width + 4, button.width - size - 4);
    } else if (textLeft - gap - size >= 4) {
      left = textLeft - gap - size;
    } else {
      // tight (the label fills the button): a smaller icon at the edge and the label moved right of it
      size = 16;
      gap = 6;
      left = 10;
      shiftTo = left + size + gap;
    }
    const top = Math.round((button.height - size) / 2);
    return { style: `position: absolute; left: ${Math.round(left)}px; top: ${top}px; width: ${size}px; height: ${size}px; display: block; flex-shrink: 0; pointer-events: none;`, textLeft: shiftTo };
  }

  /** The row's indicator centre (px from its left edge): a fixed gap before the label, never inside the row's edge. */
  function indicatorCentre(row, text) {
    if (!row || !text) return 14;
    return Math.max(14, Math.round(text.left - row.left - 24));
  }

  /** A colour string (#rgb, #rrggbb, #rrggbbaa, rgb[a]()) as { r, g, b, a }, or null. */
  function parseColor(s) {
    if (typeof s !== 'string') return null;
    s = s.trim();
    let m = /^#([0-9a-f]{3,8})$/i.exec(s);
    if (m) {
      let h = m[1];
      if (h.length === 3 || h.length === 4) h = [...h].map(c => c + c).join('');
      if (h.length !== 6 && h.length !== 8) return null;
      return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
    }
    m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(s);
    return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
  }

  /** Relative brightness 0..1 of a parsed colour. */
  const luminance = c => (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;

  /** The value of one inline style property (`color`, `background`) as written, or null. `background` also reads `background-color`. */
  function inlineProp(style, prop) {
    if (typeof style !== 'string') return null;
    const names = prop === 'background' ? '(?:background-color|background)' : prop;
    const m = new RegExp(`(?:^|;)\\s*${names}\\s*:\\s*([^;!]+)`, 'i').exec(style);
    return m ? m[1].trim() : null;
  }

  /**
   * Whether a text node's box is at least two lines high for its font: the encoder keeps texts on one line, which would cut
   * a text the app showed over several. Without a recorded font size there is nothing to tell by.
   */
  function isMultiline(style) {
    const box = fixedBox(style);
    const size = parseFloat(inlineProp(style, 'font-size'));
    return Boolean(box) && size > 0 && box.height >= size * 2;
  }

  /**
   * The colour for an icon drawn in a button: the node's own inline `color` when it records one, else white-ish on a dark
   * background and dark on a light one (an opaque-enough inline background), else null (the caller keeps inheriting).
   */
  function iconColor(style) {
    const own = parseColor(inlineProp(style, 'color'));
    if (own && own.a > 0.5) return inlineProp(style, 'color');
    const bg = parseColor(inlineProp(style, 'background'));
    if (!bg || bg.a < 0.5) return null;
    return luminance(bg) < 0.55 ? '#ffffff' : '#1a0422';
  }

  /** A box that covers (nearly) the whole screen: a dismiss target or scrim, never a button with a centred icon. */
  function isFullScreen(box, viewport) {
    // a screen smaller than a phone's (a watch): nearly all of it
    const minWidth = viewport?.width ? Math.min(300, viewport.width * 0.95) : 300;
    const minHeight = viewport?.height ? Math.min(500, viewport.height * 0.95) : 500;
    return Boolean(box) && box.width >= minWidth && box.height >= minHeight;
  }

  // ---- Device frame around a native recording (window.ReplayDevice) ----
  // The watch frame's proportions, in % of the device's width (index.html .watch-device; the screen is what is left of
  // the case after its rim and bezel)
  const WATCH = {
    round: { screen: 78.8, height: 150 },
    square: { screen: 72, height: 165 },
  };
  const WATCH_MAX_SCALE = 2;

  /**
   * The frame to draw: `watch-round`, `watch-square`, `phone` or null (no frame). Only a session that says it comes from a
   * watch gets a watch: a phone app in a small window has a small screen too. A watch that does not name its screen's shape
   * is round when the screen is as wide as it is high.
   */
  function deviceFrame(meta, viewport) {
    if (meta?.formFactor === 'watch') {
      const { width = 0, height = 0 } = viewport || {};
      const round = meta.screenShape ? meta.screenShape === 'round' : Math.abs(width - height) <= 0.08 * Math.max(width, height);
      return round ? 'watch-round' : 'watch-square';
    }
    const native = meta?.platform === 'ios' || meta?.platform === 'android';
    return native || meta?.formFactor === 'phone' || meta?.formFactor === 'tablet' ? 'phone' : null;
  }

  /** The watch device's outer size (px) around a screen of that width. */
  function watchDevice(frame, screenWidth) {
    const w = WATCH[frame === 'watch-round' ? 'round' : 'square'];
    const width = screenWidth / (w.screen / 100);
    return { width, height: (width * w.height) / 100 };
  }

  /** The scale at which the whole watch fits the space; a watch's screen is small, so it is enlarged up to twice. */
  function watchScale(frame, viewport, availW, availH) {
    const device = watchDevice(frame, viewport.width);
    return Math.min(WATCH_MAX_SCALE, availW / device.width, availH / device.height);
  }

  root.ReplayDevice = { deviceFrame, watchDevice, watchScale };

  /**
   * A light-on-dark app bar the recording does not carry: a full-screen page container with a light opaque background
   * inside a dark ancestor background, whose scroll area starts below a band that holds light text or buttons. Returns
   * `{ height, color }` (the band's height in px and the ancestor's colour string) or null.
   * `children` are `{ box, color, kind }` for the container's direct children (`kind`: scroll | text | button | other).
   */
  function headerBand(pageBg, ancestorBg, children) {
    const page = parseColor(pageBg);
    const behind = parseColor(ancestorBg);
    if (!page || !behind || page.a < 0.95 || behind.a < 0.95) return null;
    if (luminance(page) < 0.6 || luminance(behind) > 0.35) return null;
    const scroll = children.filter(c => c.kind === 'scroll' && c.box && c.box.top >= 48 && c.box.top <= 160).sort((a, b) => a.box.top - b.box.top)[0];
    if (!scroll) return null;
    const height = Math.round(scroll.box.top);
    const light = children.some(c => {
      if (!c.box || c.kind === 'scroll' || c.box.top + c.box.height > height + 4) return false;
      const col = parseColor(c.color);
      return Boolean(col) && col.a > 0.5 && luminance(col) > 0.85;
    });
    return light ? { height, color: ancestorBg.trim() } : null;
  }

  /** A button the app draws as plain text: no icon, no inline background and no filled `tk-btn-` style except the light one. */
  function isTextButton({ classes = [], style, hasIcon = false }) {
    if (!classes.includes('tk-button') || hasIcon) return false;
    if (parseColor(inlineProp(style, 'background')) && parseColor(inlineProp(style, 'background')).a > 0.05) return false;
    return !classes.some(c => c.startsWith('tk-btn-') && c !== 'tk-btn-light');
  }

  /**
   * For recordings of TelemetryKit for Swift: no outline around a button that recorded its own background, none behind an
   * icon the player draws, no grey dot over an app's own picture. A button without a recorded background gets a faint
   * neutral one: the encoder's blue is in no app. Apple's switches and rows are not Material's, so `wireframeCss` is not for them.
   */
  const APPLE_CSS =
    '.tk-node.tk-button:not([style*="background:"]){background:rgba(148,163,184,.18);}.tk-node.tk-button:not([style*="border:"]){border:none;}' +
    '.tk-node.tk-button:not([style*=";color:"]){color:inherit;}' +
    '.tk-node.tk-icon.tk-has-icon{background:transparent;}.tk-node.tk-icon::before{display:none;}';

  // Three hops, the last one half as high; the distances are the element's own height, so it fits any size
  const HOP_EASE = 'animation-timing-function:cubic-bezier(.4,0,.2,1);';
  const MOTION_CSS = `@keyframes tk-bounce{0%,33.33%,66.67%,100%{transform:none;${HOP_EASE}}16.67%,50%{transform:translateY(-89%);${HOP_EASE}}83.33%{transform:translateY(-44.5%);${HOP_EASE}}}`;
  const MOTIONS = { bounce: 'tk-bounce 1680ms' };
  // An element that moves while it shows (motionOf(attributes) names the movement) is recorded at a few odd moments of it.
  // Its movement starts at the first snapshot that has it, goes on through the next ones, and starts anew after one without
  // it. It stands where it was lowest: the others caught it in the air.
  function applyMotions(events, motionOf) {
    const running = new Map();
    const settle = run => {
      const rest = Math.max(...run.map(r => r.top));
      for (const r of run) {
        r.attributes.style = `${r.attributes.style.replace(/(^|;)(\s*top\s*:\s*)-?[\d.]+px/i, `$1$2${rest}px`)};animation: ${MOTIONS[r.motion]} ${run[0].at - r.at}ms both;`;
      }
    };
    for (const e of events) {
      if (e.type !== 2 || !e.data?.node) continue;
      const seen = new Map();
      let sheet = null;
      const walk = n => {
        const a = n.type === 2 ? n.attributes : null;
        if (a?._cssText?.includes?.('.tk-node{')) sheet = { get: () => a._cssText, set: v => (a._cssText = v) };
        if (n.type === 3 && n.textContent?.includes?.('.tk-node{')) sheet = { get: () => n.textContent, set: v => (n.textContent = v) };
        const motion = a && motionOf(a);
        const top = a && Object.hasOwn(MOTIONS, motion || '') ? parseFloat(/(?:^|;)\s*top\s*:\s*(-?[\d.]+)px/i.exec(a.style || '')?.[1]) : NaN;
        if (Number.isFinite(top) && !seen.has(a['data-tk-id'])) seen.set(a['data-tk-id'], { attributes: a, motion, top, at: e.timestamp });
        for (const c of n.childNodes || []) walk(c);
      };
      walk(e.data.node);
      if (seen.size && sheet) sheet.set(sheet.get() + MOTION_CSS);
      for (const [id, run] of running) {
        if (seen.has(id)) continue;
        settle(run);
        running.delete(id);
      }
      for (const [id, r] of seen) running.set(id, [...(running.get(id) || []), r]);
    }
    for (const run of running.values()) settle(run);
    return events;
  }

  root.ReplayWireframe = { applyMotions, wireframeCss, APPLE_CSS, fixedBox, isChipRow, isPanel, buttonIconStyle, indicatorCentre, parseColor, luminance, inlineProp, isMultiline, iconColor, isFullScreen, headerBand, isTextButton };

  // ---- Gestures on the screen (window.ReplayGestures): from rrweb's touch events to moving fingers ----
  // A gesture lasts from the first finger down until none is left. `pointer` tells the fingers apart; recordings from
  // before the libraries sent paths have only where a finger came down and where it was lifted: a straight line then.
  const TAP_TOLERANCE = 10;
  // with several fingers down nothing is a tap, and a pinch may be small
  const PINCH_TOLERANCE = 2;
  const HOLD_MS = 500;
  const TRAIL_MS = 450;
  const FADE_MS = 350;
  const LONGEST_MS = 120000;
  const isTouch = e => e?.type === 3 && e.data?.source === 2 && e.data.pointerType === 2;
  const eventKey = e => `${e.timestamp}/${e.data.type}/${e.data.x}/${e.data.y}/${e.data.pointer ?? 0}`;
  const finite = (...values) => values.every(v => typeof v === 'number' && Number.isFinite(v));

  function finishGesture(g) {
    const tolerance = g.fingers.length > 1 ? PINCH_TOLERANCE : TAP_TOLERANCE;
    for (const f of g.fingers) {
      f.points.sort((a, b) => a.t - b.t);
      f.end = Math.max(f.end ?? 0, f.points[f.points.length - 1].t);
      f.moved = f.points.some(p => Math.hypot(p.x - f.points[0].x, p.y - f.points[0].y) > tolerance);
    }
    g.end = Math.max(...g.fingers.map(f => f.end));
    g.kind = g.fingers.length > 1 ? 'multi' : g.fingers[0].moved ? 'drag' : g.end - g.start >= HOLD_MS ? 'hold' : 'tap';
    delete g.down;
    return g;
  }

  // { gestures (without plain taps), covered: the touch events that must not show a tap of their own }
  function readGestures(events) {
    const all = [];
    let g = null;
    const close = () => {
      if (g) all.push(finishGesture(g));
      g = null;
    };
    for (const e of events) {
      const t = e?.timestamp;
      const d = e?.data;
      if (g && t - g.start > LONGEST_MS) close();
      if (isTouch(e) && finite(t, d.x, d.y)) {
        const pointer = d.pointer ?? 0;
        if (d.type === 7) {
          // the finger's end is missing
          if (g?.down.has(pointer)) close();
          g ??= { start: t, fingers: [], down: new Map(), events: [] };
          const finger = { points: [{ t, x: d.x, y: d.y }] };
          g.fingers.push(finger);
          g.down.set(pointer, finger);
          g.events.push(eventKey(e));
        } else if (d.type === 9 || d.type === 10) {
          const finger = g?.down.get(pointer);
          if (!finger) continue;
          finger.points.push({ t, x: d.x, y: d.y });
          finger.end = t;
          g.down.delete(pointer);
          if (!g.down.size) close();
        } else if (d.type === 2) {
          // the click comes with the end, before or after it
          const last = g ?? all[all.length - 1];
          if (last && t >= last.start && (g || t - last.end <= 100)) last.events.push(eventKey(e));
        }
      } else if (e?.type === 3 && d?.source === 6 && Array.isArray(d.positions)) {
        const finger = g?.down.get(d.pointer ?? 0);
        if (!finger) continue;
        for (const p of d.positions) if (finite(p?.x, p?.y, p?.timeOffset)) finger.points.push({ t: t + p.timeOffset, x: p.x, y: p.y });
      }
    }
    close();
    const covered = new Set();
    // a tap shows once, where the finger came down
    for (const one of all) for (const key of one.kind === 'tap' ? one.events.slice(1) : one.events) covered.add(key);
    return { gestures: all.filter(one => one.kind !== 'tap'), covered };
  }

  function positionAt(points, t) {
    if (t <= points[0].t) return points[0];
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1], points[i]];
      if (t > b.t) continue;
      const part = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
      return { t, x: a.x + (b.x - a.x) * part, y: a.y + (b.y - a.y) * part };
    }
    return points[points.length - 1];
  }

  // The fingers to draw at a moment: { x, y, trail: [{x, y}], held: 0..1, opacity }; a lifted finger fades
  function fingersAt(gestures, t) {
    const out = [];
    for (const g of gestures) {
      if (t < g.start || t > g.end + FADE_MS) continue;
      for (const f of g.fingers) {
        if (t < f.points[0].t || t > f.end + FADE_MS) continue;
        const at = positionAt(f.points, t);
        const from = t - TRAIL_MS;
        const trail = f.moved && from < f.end ? [positionAt(f.points, from), ...f.points.filter(p => p.t > from && p.t < t), at] : [];
        out.push({
          x: at.x,
          y: at.y,
          trail: trail.map(({ x, y }) => ({ x, y })),
          held: f.moved ? 0 : Math.min(1, (Math.min(t, f.end) - f.points[0].t) / 1000),
          opacity: t <= f.end ? 1 : 1 - (t - f.end) / FADE_MS,
        });
      }
    }
    return out;
  }

  root.ReplayGestures = { readGestures, fingersAt, eventKey };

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
