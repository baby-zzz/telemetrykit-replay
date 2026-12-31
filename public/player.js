// Session replay player page (served at /replay/ and inside Grafana at /a/telemetrykit-replay-app).
// ?session=<Faro session_id> plays one session; ?user=<Faro user_id>, ?from=..., ?to=..., ?platform=..., ?env=...,
// ?kept=1, ?page=..., ?pageSize=... filter and paginate the session list; ?refresh=30s reloads it every 30 s and
// ?from=now-24h is relative to each request, as on a Grafana dashboard (window.ReplayTime in session-logs.js).
(() => {
  // Host mode: the Grafana app plugin mounts this page's markup in a shadow root of its own page and sets
  // window.TelemetryKitReplayHost first ({ root, apiBase, grafanaBase, search(), navigate(search), onLocation(fn),
  // onDestroy(fn) }): the replay server is reached through Grafana's proxy route (apiBase) and Grafana's URL holds the
  // query. Without it this is the standalone page served by the replay server itself.
  const host = window.TelemetryKitReplayHost || null;
  const root = host ? host.root : document;
  const API = host ? host.apiBase : '';
  const $ = id => root.getElementById(id);
  const status = text => ($('status').textContent = text);
  const el = (tag, attrs = {}, ...children) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v === null || v === undefined) continue;
      if (k === 'disabled') e.disabled = Boolean(v);
      else e.setAttribute(k, String(v));
    }
    for (const c of children) e.append(c);
    return e;
  };
  const fmtBytes = n => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
  const fmtTime = iso => (iso ? new Date(iso).toLocaleString() : '');
  const duration = m => (m.firstEventAt && m.lastEventAt ? `${Math.round((Date.parse(m.lastEventAt) - Date.parse(m.firstEventAt)) / 1000)} s` : '');
  // Grafana around the player: its sub path, and the plugin settings that say where the Faro logs are (read with the
  // viewer's Grafana session when the player opens a session; the defaults outside Grafana)
  const PLUGIN_SETTINGS_PATH = '/api/plugins/telemetrykit-replay-app/settings';
  const grafana = { base: host ? host.grafanaBase : window.SessionLogs.grafanaBaseOf(location.pathname), lokiUid: undefined, logSelector: undefined };
  const faroLogsUrl = sid => window.SessionLogs.exploreUrl(sid, grafana);
  const RT = window.ReplayTime;

  const pad2 = n => String(n).padStart(2, '0');
  const parseTimeMs = v => {
    if (!v) return null;
    const s = String(v).trim();
    if (!s) return null;
    if (/^-?\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    }
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? ms : null;
  };
  const toLocalInputValue = param => {
    const ms = parseTimeMs(param);
    if (ms === null) return '';
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  };
  const fromLocalInputValue = val => {
    if (!val) return '';
    const d = new Date(val);
    return Number.isFinite(d.getTime()) ? d.toISOString() : '';
  };

  const filtersForm = $('filters');
  const fromInput = $('filter-from');
  const toInput = $('filter-to');
  const platformSelect = $('filter-platform');
  const envSelect = $('filter-env');
  const sessionInput = $('filter-session');
  const userInput = $('filter-user');
  const keptInput = $('filter-kept');
  const resetBtn = $('filter-reset');
  const refreshSelect = $('refresh-interval');
  const refreshNowBtn = $('refresh-now');
  refreshSelect.replaceChildren(el('option', { value: '' }, 'Off'), ...RT.REFRESH_INTERVALS.map(v => el('option', { value: v }, v)));
  const presetBtns = [...filtersForm.querySelectorAll('button[data-preset]')];

  function readState() {
    const p = new URLSearchParams(host ? host.search() : location.search);
    const rawPage = Math.trunc(Number(p.get('page')));
    const rawSize = Math.trunc(Number(p.get('pageSize')));
    const refresh = (p.get('refresh') || '').trim();
    return {
      session: (p.get('session') || p.get('session_id') || '').trim(),
      user: (p.get('user') || p.get('user_id') || '').trim(),
      from: (p.get('from') || '').trim(),
      to: (p.get('to') || '').trim(),
      platform: (p.get('platform') || '').trim(),
      env: (p.get('env') || p.get('environment') || '').trim(),
      kept: p.get('kept') === '1',
      page: Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1,
      pageSize: Number.isFinite(rawSize) && rawSize >= 1 ? Math.min(rawSize, 200) : 25,
      refresh: RT.refreshMs(refresh) ? refresh : '',
    };
  }

  function buildQuery(state, { includeSession = true } = {}) {
    const q = new URLSearchParams();
    if (includeSession && state.session) q.set('session', state.session);
    if (state.user) q.set('user', state.user);
    if (state.from) q.set('from', state.from);
    if (state.to) q.set('to', state.to);
    if (state.platform) q.set('platform', state.platform);
    if (state.env) q.set('env', state.env);
    if (state.kept) q.set('kept', '1');
    if (state.page > 1) q.set('page', String(state.page));
    if (state.pageSize !== 25) q.set('pageSize', String(state.pageSize));
    if (state.refresh) q.set('refresh', state.refresh);
    const s = q.toString();
    return s ? `?${s}` : './';
  }

  function resolveTimeInput(input, prevRaw) {
    const val = input.value.trim();
    if (!val) return '';
    if (prevRaw && val === input.dataset.formatted) return prevRaw;
    return fromLocalInputValue(val);
  }

  function syncForm(state) {
    // a relative time shows its current value; left unchanged, Apply keeps it relative (resolveTimeInput)
    const fromFmt = toLocalInputValue(RT.resolveTime(state.from));
    const toFmt = toLocalInputValue(RT.resolveTime(state.to));
    fromInput.value = fromFmt;
    fromInput.dataset.formatted = fromFmt;
    fromInput.dataset.raw = state.from;
    toInput.value = toFmt;
    toInput.dataset.formatted = toFmt;
    toInput.dataset.raw = state.to;
    sessionInput.value = state.session;
    userInput.value = state.user;
    keptInput.checked = state.kept;
    refreshSelect.value = state.refresh;
    setSelectOptions(platformSelect, 'All platforms', [], state.platform);
    setSelectOptions(envSelect, 'All environments', [], state.env);
    updatePresetHighlight(state);
  }

  function updatePresetHighlight(state) {
    const active = state.to ? null : { '': 'all', 'now-24h': '24h', 'now-7d': '7d' }[state.from];
    for (const b of presetBtns) b.classList.toggle('active', b.dataset.preset === active);
  }

  function setSelectOptions(select, allLabel, items, currentValue) {
    const values = new Set(items);
    if (currentValue) values.add(currentValue);
    const sorted = [...values].sort();
    select.replaceChildren(el('option', { value: '' }, allLabel), ...sorted.map(v => el('option', { value: v }, v)));
    select.value = currentValue || '';
  }

  function readFormState(prevState) {
    return {
      session: sessionInput.value.trim(),
      user: userInput.value.trim(),
      from: resolveTimeInput(fromInput, prevState.from),
      to: resolveTimeInput(toInput, prevState.to),
      platform: platformSelect.value,
      env: envSelect.value,
      kept: keptInput.checked,
      page: 1,
      pageSize: prevState.pageSize,
      refresh: prevState.refresh,
    };
  }

  // Inside the Grafana app plugin (same-origin iframe) the parent page owns the address bar: the player keeps its own
  // history flat (replaceState) and posts the query to the plugin, which puts it into Grafana's URL (refresh, links, Back).
  const embedded = (() => {
    if (host) return false;
    try {
      return window.parent !== window && window.parent.location.origin === location.origin;
    } catch {
      return false;
    }
  })();
  function navigate(href) {
    const nextUrl = new URL(href, location.href);
    if (host) {
      if (nextUrl.search === host.search()) return;
      host.navigate(nextUrl.search);
      route();
      return;
    }
    if (nextUrl.pathname === location.pathname && nextUrl.search === location.search) return;
    if (embedded) {
      history.replaceState(null, '', nextUrl.pathname + nextUrl.search);
      window.parent.postMessage({ type: 'telemetrykit-replay:navigate', search: nextUrl.search }, location.origin);
    } else {
      history.pushState(null, '', nextUrl.pathname + nextUrl.search);
    }
    route();
  }

  function spaLink(href, text, attrs = {}) {
    const a = el('a', { href, ...attrs }, text);
    a.addEventListener('click', e => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      navigate(href);
    });
    return a;
  }

  $('home-link').addEventListener('click', e => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    navigate('./');
  });

  filtersForm.addEventListener('submit', e => {
    e.preventDefault();
    const next = readFormState(readState());
    navigate(buildQuery(next));
  });

  for (const ctrl of [platformSelect, envSelect, keptInput]) {
    ctrl.addEventListener('change', () => {
      const next = readFormState(readState());
      next.session = '';
      navigate(buildQuery(next, { includeSession: false }));
    });
  }

  for (const btn of presetBtns) {
    btn.addEventListener('click', () => {
      const prev = readState();
      const next = readFormState(prev);
      next.session = '';
      const kind = btn.dataset.preset;
      if (kind === '24h') {
        next.from = 'now-24h';
        next.to = '';
      } else if (kind === '7d') {
        next.from = 'now-7d';
        next.to = '';
      } else {
        next.from = '';
        next.to = '';
      }
      navigate(buildQuery(next, { includeSession: false }));
    });
  }

  resetBtn.addEventListener('click', () => {
    // like Grafana, the refresh interval stays when the filters are cleared
    const { refresh } = readState();
    navigate(refresh ? `?refresh=${refresh}` : './');
  });

  refreshSelect.addEventListener('change', () => {
    navigate(buildQuery({ ...readState(), refresh: refreshSelect.value }));
  });
  refreshNowBtn.addEventListener('click', () => {
    if (!readState().session) refreshList(routeSeq);
  });

  if (host) host.onLocation(() => route());
  else window.addEventListener('popstate', () => route());

  let activeAbort = null;
  let routeSeq = 0;
  let playerCleanup = null;

  // Auto refresh of the session list: the next reload is planned after each load, never during playback; while the
  // page is hidden it waits and runs as soon as the page is visible again (Grafana's dashboards do the same).
  let refreshTimer = null;
  let refreshWhenVisible = null;
  let refreshing = false;
  const stopAutoRefresh = () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
    refreshWhenVisible = null;
  };
  function scheduleRefresh(state, seq) {
    stopAutoRefresh();
    const ms = RT.refreshMs(state.refresh);
    if (ms && !state.session && seq === routeSeq) refreshTimer = setTimeout(() => refreshList(seq), ms);
  }
  async function refreshList(seq) {
    refreshTimer = null;
    if (seq !== routeSeq || refreshing) return;
    if (document.hidden) {
      refreshWhenVisible = seq;
      return;
    }
    const state = readState();
    if (state.session) return;
    refreshing = true;
    refreshNowBtn.classList.add('spinning');
    try {
      await list(state, seq, activeAbort.signal, { quiet: true });
    } catch (err) {
      if (err.name === 'AbortError' || seq !== routeSeq) return;
      status(`Error: ${err.message}`);
      scheduleRefresh(state, seq);
    } finally {
      refreshing = false;
      refreshNowBtn.classList.remove('spinning');
    }
  }
  const onVisibility = () => {
    if (document.hidden || refreshWhenVisible === null) return;
    const seq = refreshWhenVisible;
    refreshWhenVisible = null;
    refreshList(seq);
  };
  document.addEventListener('visibilitychange', onVisibility);

  async function getJson(url, signal) {
    const res = await fetch(url, { credentials: 'same-origin', signal });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return res.json();
  }

  // Blocked elements (video, camera containers, images, canvas) arrive as empty boxes with rr_width/rr_height (or
  // tk-blocked): render configured static app assets (brand logos), crisp inline SVG icons (data-tk-icon or assets.json
  // icon), and safe style overrides when mapped; unmapped blocked nodes keep the hatched box.
  const BLOCKED_STYLE = 'background: repeating-linear-gradient(45deg, #d9d9e3, #d9d9e3 8px, #c4c4d4 8px, #c4c4d4 16px) !important; outline: 2px dashed #b04060;';
  const ASSET_FILE_RE = /^[A-Za-z0-9._-]+\.(svg|png|webp)$/;
  // asset files come from the replay server next to this page (through Grafana's proxy, or /replay/)
  const ASSET_BASE = host ? `${API}static-assets/` : new URL('static-assets/', location.href).pathname;
  const ASSET_FITS = new Set(['contain', 'cover', 'fill', 'scale-down', 'none']);
  const HEX_COLOR_RE = '#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})';
  const RGB_COLOR_RE = 'rgba?\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*\\d{1,3}(?:\\s*,\\s*(?:0|1|0?\\.\\d+|1\\.0+))?\\s*\\)';
  const COLOR_VAL_RE = new RegExp(`^(?:${HEX_COLOR_RE}|${RGB_COLOR_RE}|transparent|currentColor|inherit)$`);
  const BG_VAL_RE = new RegExp(`^(?:${HEX_COLOR_RE}|${RGB_COLOR_RE}|transparent|none|currentColor|inherit)$`);
  const LEN_TOKEN_RE = '(?:0|\\d{1,4}(?:\\.\\d+)?(?:px|%))';
  const BORDER_RADIUS_RE = new RegExp(`^${LEN_TOKEN_RE}(?:\\s+${LEN_TOKEN_RE}){0,3}$`);
  const BORDER_VAL_RE = new RegExp(`^(?:none|0|\\d{1,2}(?:\\.\\d+)?px\\s+(?:solid|dashed|dotted)\\s+(?:${HEX_COLOR_RE}|${RGB_COLOR_RE}|transparent|currentColor))$`);

  const ICONS = {
    back: [['path', { d: 'M19 12H5' }], ['path', { d: 'M12 19l-7-7 7-7' }]],
    close: [['path', { d: 'M18 6L6 18' }], ['path', { d: 'M6 6l12 12' }]],
    add: [['path', { d: 'M12 5v14' }], ['path', { d: 'M5 12h14' }]],
    profile: [
      ['circle', { cx: '12', cy: '12', r: '9' }],
      ['circle', { cx: '12', cy: '9.5', r: '2.75' }],
      ['path', { d: 'M7.2 18.2a5.5 5.5 0 0 1 9.6 0' }],
    ],
    settings: [
      ['circle', { cx: '12', cy: '12', r: '3' }],
      ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z' }],
    ],
    camera: [
      ['rect', { x: '2', y: '6', width: '14', height: '12', rx: '2' }],
      ['path', { d: 'M16 10l6-3v10l-6-3z' }],
    ],
    monitor: [
      ['rect', { x: '3', y: '4', width: '18', height: '13', rx: '2' }],
      ['path', { d: 'M8 21h8' }],
      ['path', { d: 'M12 17v4' }],
    ],
    delete: [
      ['path', { d: 'M3 6h18' }],
      ['path', { d: 'M8 6V4h8v2' }],
      ['path', { d: 'M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14' }],
      ['path', { d: 'M10 11v6' }],
      ['path', { d: 'M14 11v6' }],
    ],
    people: [
      ['circle', { cx: '9', cy: '7.5', r: '3.25' }],
      ['path', { d: 'M2.5 19.5c0-3 2.9-5 6.5-5s6.5 2 6.5 5' }],
      ['circle', { cx: '17', cy: '8.5', r: '2.5' }],
      ['path', { d: 'M17.5 14.8c2.4.5 4 2.1 4 4.7' }],
    ],
    info: [
      ['circle', { cx: '12', cy: '12', r: '9' }],
      ['path', { d: 'M12 16v-4' }],
      ['path', { d: 'M12 8h.01' }],
    ],
    lock: [
      ['rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' }],
      ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }],
    ],
    bell: [
      ['path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9' }],
      ['path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }],
    ],
    check: [['path', { d: 'M5 13l4 4L19 7' }]],
    'chevron-right': [['path', { d: 'M9 6l6 6-6 6' }]],
    menu: [
      ['path', { d: 'M4 6h16' }],
      ['path', { d: 'M4 12h16' }],
      ['path', { d: 'M4 18h16' }],
    ],
    wifi: [
      ['path', { d: 'M2 9a15 15 0 0 1 20 0' }],
      ['path', { d: 'M5.5 12.6a10 10 0 0 1 13 0' }],
      ['path', { d: 'M9 16.2a5 5 0 0 1 6 0' }],
      ['path', { d: 'M12 20h.01' }],
    ],
    // loading indicator: a faint track and a rotating arc (SVG animateTransform, no CSS needed in the replay document)
    spinner: [
      ['circle', { cx: '12', cy: '12', r: '9', opacity: '0.25' }],
      ['path', { d: 'M21 12a9 9 0 0 0-9-9' }, [['animateTransform', { attributeName: 'transform', type: 'rotate', from: '0 12 12', to: '360 12 12', dur: '0.9s', repeatCount: 'indefinite' }]]],
    ],
    // the same ring standing still: how far a pull to refresh has come
    'progress-ring': [
      ['circle', { cx: '12', cy: '12', r: '9', opacity: '0.25' }],
      ['path', { d: 'M21 12a9 9 0 1 1-9-9' }],
    ],
    // Material-style glyphs the native apps name for their tabs and actions (stroke versions of the filled originals)
    'play-circle': [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M10 8.5l5 3.5-5 3.5z' }]],
    'photo-camera': [
      ['path', { d: 'M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z' }],
      ['circle', { cx: '12', cy: '13.5', r: '3.5' }],
    ],
    smartphone: [['rect', { x: '7', y: '2.5', width: '10', height: '19', rx: '2' }], ['path', { d: 'M11 18.5h2' }]],
    film: [
      ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }],
      ['path', { d: 'M7 4v16' }], ['path', { d: 'M17 4v16' }], ['path', { d: 'M3 9h4' }], ['path', { d: 'M3 15h4' }], ['path', { d: 'M17 9h4' }], ['path', { d: 'M17 15h4' }],
    ],
    sparkles: [
      ['path', { d: 'M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6z' }],
      ['path', { d: 'M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z' }],
    ],
  };

  // settings and profile-panel glyphs (24x24 line icons)
  Object.assign(ICONS, {
    help: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M9.6 9.4a2.5 2.5 0 1 1 3.6 2.2c-.8.4-1.2 1-1.2 1.9' }], ['path', { d: 'M12 16.6h.01' }]],
    document: [
      ['path', { d: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z' }],
      ['path', { d: 'M14 3v5h5' }], ['path', { d: 'M9 13h6' }], ['path', { d: 'M9 17h6' }],
    ],
    bug: [
      ['rect', { x: '8', y: '8', width: '8', height: '12', rx: '4' }],
      ['path', { d: 'M9 6.5a3 3 0 0 1 6 0' }], ['path', { d: 'M8 12H4' }], ['path', { d: 'M16 12h4' }], ['path', { d: 'M8.5 16.5L5 18' }], ['path', { d: 'M15.5 16.5L19 18' }],
      ['path', { d: 'M8.5 9L5.5 7' }], ['path', { d: 'M15.5 9l3-2' }], ['path', { d: 'M12 11v9' }],
    ],
    globe: [
      ['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M3 12h18' }],
      ['path', { d: 'M12 3a14 14 0 0 1 0 18' }], ['path', { d: 'M12 3a14 14 0 0 0 0 18' }],
    ],
    shield: [['path', { d: 'M12 3l7 3v5.5c0 4.4-3 7.7-7 9.5-4-1.8-7-5.1-7-9.5V6z' }], ['path', { d: 'M9 12l2.2 2.2L15.5 10' }]],
    person: [['circle', { cx: '12', cy: '8', r: '4' }], ['path', { d: 'M4.5 20.5c0-4 3.4-6.5 7.5-6.5s7.5 2.5 7.5 6.5' }]],
    speaker: [
      ['rect', { x: '6', y: '3', width: '12', height: '18', rx: '2' }],
      ['circle', { cx: '12', cy: '14.5', r: '3' }], ['path', { d: 'M12 7h.01' }],
    ],
  });
  // glyphs of the Material icons the native apps use for rows, controls and status (24x24 line icons)
  Object.assign(ICONS, {
    headphones: [['path', { d: 'M4 15v-3a8 8 0 0 1 16 0v3' }], ['rect', { x: '3', y: '14', width: '4', height: '7', rx: '1.5' }], ['rect', { x: '17', y: '14', width: '4', height: '7', rx: '1.5' }]],
    'picture-in-picture': [['rect', { x: '3', y: '5', width: '18', height: '14', rx: '2' }], ['rect', { x: '12', y: '12', width: '7', height: '5', rx: '1' }]],
    flashlight: [['path', { d: 'M8 3h8v4l-1.5 2.5V20a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V9.5L8 7z' }], ['path', { d: 'M12 12v2.5' }]],
    'flashlight-off': [['path', { d: 'M8 3h8v4l-1.5 2.5V20a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V9.5L8 7z' }], ['path', { d: 'M3 3l18 18' }]],
    lightbulb: [['path', { d: 'M9 18h6' }], ['path', { d: 'M10 21h4' }], ['path', { d: 'M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z' }]],
    'more-vert': [['circle', { cx: '12', cy: '5', r: '1' }], ['circle', { cx: '12', cy: '12', r: '1' }], ['circle', { cx: '12', cy: '19', r: '1' }]],
    minus: [['path', { d: 'M5 12h14' }]],
    warning: [['path', { d: 'M12 3.5L2.5 20h19z' }], ['path', { d: 'M12 10v5' }], ['path', { d: 'M12 17.5h.01' }]],
    chart: [['path', { d: 'M4 20V10' }], ['path', { d: 'M10 20V4' }], ['path', { d: 'M16 20v-8' }], ['path', { d: 'M21 20H3' }]],
    'battery-alert': [['rect', { x: '7', y: '4', width: '10', height: '17', rx: '2' }], ['path', { d: 'M10 2h4' }], ['path', { d: 'M12 9v5' }], ['path', { d: 'M12 16.5h.01' }]],
    block: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M5.6 5.6l12.8 12.8' }]],
    'camera-switch': [['rect', { x: '4', y: '7', width: '16', height: '12', rx: '2' }], ['path', { d: 'M9 7l1-2h4l1 2' }], ['path', { d: 'M9.5 13a2.7 2.7 0 0 1 4.6-1.4' }], ['path', { d: 'M14.5 13a2.7 2.7 0 0 1-4.6 1.4' }]],
    'camera-off': [['rect', { x: '2', y: '6', width: '14', height: '12', rx: '2' }], ['path', { d: 'M16 10l6-3v10l-6-3z' }], ['path', { d: 'M3 3l18 18' }]],
    gift: [['rect', { x: '3', y: '8', width: '18', height: '5', rx: '1' }], ['path', { d: 'M5 13v7h14v-7' }], ['path', { d: 'M12 8v12' }], ['path', { d: 'M12 8c-1-3-5-4-5-1.5S10 8 12 8z' }], ['path', { d: 'M12 8c1-3 5-4 5-1.5S14 8 12 8z' }]],
    'credit-card': [['rect', { x: '2.5', y: '5', width: '19', height: '14', rx: '2' }], ['path', { d: 'M2.5 10h19' }], ['path', { d: 'M6 15h4' }]],
    'bell-filled': [
      ['path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9', fill: 'currentColor' }],
      ['path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }],
    ],
    'settings-filled': [['path', { d: 'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z', fill: 'currentColor', stroke: 'none' }]],
    'moon-filled': [['path', { d: 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z', fill: 'currentColor' }]],
    moon: [['path', { d: 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z' }]],
    'do-not-disturb': [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M7.5 12h9' }]],
    fullscreen: [['path', { d: 'M4 9V4h5' }], ['path', { d: 'M20 9V4h-5' }], ['path', { d: 'M4 15v5h5' }], ['path', { d: 'M20 15v5h-5' }]],
    'fullscreen-exit': [['path', { d: 'M9 4v5H4' }], ['path', { d: 'M15 4v5h5' }], ['path', { d: 'M9 20v-5H4' }], ['path', { d: 'M15 20v-5h5' }]],
    grid: [['rect', { x: '4', y: '4', width: '6.5', height: '6.5', rx: '1' }], ['rect', { x: '13.5', y: '4', width: '6.5', height: '6.5', rx: '1' }], ['rect', { x: '4', y: '13.5', width: '6.5', height: '6.5', rx: '1' }], ['rect', { x: '13.5', y: '13.5', width: '6.5', height: '6.5', rx: '1' }]],
    hearing: [['path', { d: 'M7 9a5 5 0 0 1 10 0c0 2.5-2 3.5-3 5s-.5 4-3 4.5' }], ['path', { d: 'M10.5 9a1.5 1.5 0 0 1 3 0' }]],
    'person-check': [['circle', { cx: '9', cy: '8', r: '3.5' }], ['path', { d: 'M2.5 20c0-3.5 2.9-5.5 6.5-5.5' }], ['path', { d: 'M14 17l2.5 2.5L21 15' }]],
    'person-off': [['circle', { cx: '12', cy: '8', r: '4' }], ['path', { d: 'M4.5 20.5c0-4 3.4-6.5 7.5-6.5s7.5 2.5 7.5 6.5' }], ['path', { d: 'M3 3l18 18' }]],
    image: [['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }], ['circle', { cx: '9', cy: '10', r: '1.5' }], ['path', { d: 'M21 16l-5-5-9 9' }]],
    'chevron-down': [['path', { d: 'M6 9l6 6 6-6' }]],
    'chevron-up': [['path', { d: 'M6 15l6-6 6 6' }]],
    'chevron-left': [['path', { d: 'M15 6l-6 6 6 6' }]],
    link: [['path', { d: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1' }], ['path', { d: 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1' }]],
    'link-off': [['path', { d: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1' }], ['path', { d: 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1' }], ['path', { d: 'M3 3l18 18' }]],
    mail: [['rect', { x: '3', y: '5', width: '18', height: '14', rx: '2' }], ['path', { d: 'M3.5 7l8.5 6 8.5-6' }]],
    mic: [['rect', { x: '9', y: '3', width: '6', height: '11', rx: '3' }], ['path', { d: 'M5.5 11a6.5 6.5 0 0 0 13 0' }], ['path', { d: 'M12 17.5V21' }]],
    'mic-off': [['rect', { x: '9', y: '3', width: '6', height: '11', rx: '3' }], ['path', { d: 'M5.5 11a6.5 6.5 0 0 0 13 0' }], ['path', { d: 'M12 17.5V21' }], ['path', { d: 'M3 3l18 18' }]],
    music: [['path', { d: 'M9 18V5l11-2v13' }], ['circle', { cx: '6.5', cy: '18', r: '2.5' }], ['circle', { cx: '17.5', cy: '16', r: '2.5' }]],
    'bell-off': [['path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9' }], ['path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }], ['path', { d: 'M3 3l18 18' }]],
    move: [['path', { d: 'M12 3v18' }], ['path', { d: 'M3 12h18' }], ['path', { d: 'M9 6l3-3 3 3' }], ['path', { d: 'M9 18l3 3 3-3' }], ['path', { d: 'M6 9l-3 3 3 3' }], ['path', { d: 'M18 9l3 3-3 3' }]],
    pause: [['path', { d: 'M9 5v14' }], ['path', { d: 'M15 5v14' }]],
    play: [['path', { d: 'M8 5l11 7-11 7z' }]],
    refresh: [['path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }], ['path', { d: 'M20 4v7h-7' }]],
    stop: [['rect', { x: '6', y: '6', width: '12', height: '12', rx: '1.5' }]],
    thermometer: [['path', { d: 'M10 14.5V5a2 2 0 0 1 4 0v9.5a4 4 0 1 1-4 0z' }], ['path', { d: 'M12 10v7' }]],
    'volume-up': [['path', { d: 'M4 9.5v5h4l5 4v-13l-5 4z' }], ['path', { d: 'M16.5 9a4 4 0 0 1 0 6' }], ['path', { d: 'M19 6.5a8 8 0 0 1 0 11' }]],
    'volume-off': [['path', { d: 'M4 9.5v5h4l5 4v-13l-5 4z' }], ['path', { d: 'M16 9.5l5 5' }], ['path', { d: 'M21 9.5l-5 5' }]],
    'volume-down': [['path', { d: 'M4 9.5v5h4l5 4v-13l-5 4z' }], ['path', { d: 'M16.5 9a4 4 0 0 1 0 6' }]],
    'lock-open': [['rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' }], ['path', { d: 'M8 11V7a4 4 0 0 1 7.8-1.2' }]],
    eye: [['path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' }], ['circle', { cx: '12', cy: '12', r: '3' }]],
    'eye-off': [['path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' }], ['circle', { cx: '12', cy: '12', r: '3' }], ['path', { d: 'M3 3l18 18' }]],
    'zoom-in': [['circle', { cx: '10.5', cy: '10.5', r: '6.5' }], ['path', { d: 'M15.5 15.5L21 21' }], ['path', { d: 'M10.5 8v5' }], ['path', { d: 'M8 10.5h5' }]],
    'zoom-out': [['circle', { cx: '10.5', cy: '10.5', r: '6.5' }], ['path', { d: 'M15.5 15.5L21 21' }], ['path', { d: 'M8 10.5h5' }]],
    logout: [['path', { d: 'M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h5' }], ['path', { d: 'M16 8l4 4-4 4' }], ['path', { d: 'M9 12h11' }]],
  });
  // connection quality, 0 to 4 bars: a dot and three arcs, the lit ones red, amber or green, the others faint
  for (let bars = 0; bars <= 4; bars++) {
    const lit = bars >= 3 ? '#34d399' : bars === 2 ? '#fbbf24' : '#ef4444';
    const part = bar => (bars >= bar || (bars === 0 && bar === 1) ? { stroke: lit } : { opacity: '0.3' });
    ICONS[`signal-${bars}`] = [
      ['path', { d: 'M12 19h.01', 'stroke-width': '4', ...part(1) }],
      ['path', { d: 'M8.2 13.2a5.4 5.4 0 0 1 7.6 0', ...part(2) }],
      ['path', { d: 'M5.4 10.4a9.4 9.4 0 0 1 13.2 0', ...part(3) }],
      ['path', { d: 'M2.5 7.5a13.4 13.4 0 0 1 19 0', ...part(4) }],
    ];
  }
  ICONS['camera-photo'] = ICONS['photo-camera'];
  ICONS.phone = ICONS.smartphone;
  ICONS['add-circle'] = [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M12 8v8' }], ['path', { d: 'M8 12h8' }]];
  const ICON_OVERRIDE_CSS = '.tk-icon.tk-has-icon{background:transparent!important;}.tk-icon.tk-has-icon::before{display:none!important;content:none!important;}';
  const classList = a => (typeof a?.class === 'string' ? a.class.split(/\s+/).filter(Boolean) : []);
  const maxNodeId = node => {
    if (!node || typeof node !== 'object') return 0;
    let m = typeof node.id === 'number' ? node.id : 0;
    for (const c of node.childNodes || []) m = Math.max(m, maxNodeId(c));
    return m;
  };
  // elements that cannot hold the icon's <svg> child (a blocked <img>): the icon as a data: URI background instead
  const VOID_TAGS = new Set(['img', 'input', 'video', 'audio', 'canvas', 'embed', 'object', 'iframe', 'picture']);
  const iconDataUri = (iconKey, color) => {
    const shapes = ICONS[iconKey];
    if (!shapes) return null;
    const stroke = /^#|^rgb/i.test(color || '') ? color : '#9aa0a6';
    const esc = v => String(v).replace(/[&"<>]/g, ch => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[ch]);
    const body = shapes.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${esc(v)}"`).join(' ')}/>`).join('');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${esc(stroke)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  };
  const makeIconSvgNode = (iconKey, nextId, style) => {
    const shapes = ICONS[iconKey];
    if (!shapes) return null;
    return {
      type: 2,
      id: nextId(),
      tagName: 'svg',
      isSVG: true,
      attributes: {
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        style,
      },
      childNodes: shapes.map(([tag, attrs, children = []]) => ({
        type: 2,
        id: nextId(),
        tagName: tag,
        isSVG: true,
        attributes: { ...attrs },
        childNodes: children.map(([cTag, cAttrs]) => ({ type: 2, id: nextId(), tagName: cTag, isSVG: true, attributes: { ...cAttrs }, childNodes: [] })),
      })),
    };
  };
  const findChildIconTarget = node => {
    for (const child of node.childNodes || []) {
      if (child.type !== 2 || !child.attributes) continue;
      const ca = child.attributes;
      if (ca['data-tk-id'] || ca['data-tk-asset'] || ca['data-tk-icon']) continue;
      const cls = classList(ca);
      if (cls.includes('tk-icon') || (cls.includes('tk-image') && cls.includes('tk-blocked'))) return child;
    }
    return null;
  };
  const findFirstTextColor = node => {
    for (const child of node.childNodes || []) {
      if (child.type !== 2 || !child.attributes) continue;
      if (classList(child.attributes).includes('tk-text') && typeof child.attributes.style === 'string') {
        const m = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(child.attributes.style);
        if (m && COLOR_VAL_RE.test(m[1].trim())) return m[1].trim();
      }
      const nested = findFirstTextColor(child);
      if (nested) return nested;
    }
    return null;
  };
  const hasTextChild = node => (node.childNodes || []).some(c => c.type === 2 && classList(c.attributes).includes('tk-text'));

  // Theme of the snapshot being marked: an explicit data-tk-theme="light|dark" (TelemetryKit can tag the root), else the
  // brightness of the first wireframe node's background from the root down (the screen's page background); null = unknown
  let snapshotTheme = null;
  // size of the recorded screen, from the last meta event before the snapshot
  let snapshotViewport = null;
  const parseColor = s => {
    let m = /^#([0-9a-f]{3,8})$/i.exec(s);
    if (m) {
      let h = m[1];
      if (h.length === 3 || h.length === 4) h = [...h].map(c => c + c).join('');
      if (h.length !== 6 && h.length !== 8) return null;
      return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
    }
    m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(s);
    return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
  };
  const detectTheme = root => {
    let explicit = null;
    let bg = null;
    const walk = (n, depth) => {
      if (!n || explicit || depth > 8) return;
      const a = n.type === 2 && n.attributes;
      if (a) {
        if (a['data-tk-theme'] === 'light' || a['data-tk-theme'] === 'dark') {
          explicit = a['data-tk-theme'];
          return;
        }
        // only the app's own wireframe nodes: the encoder's <body> carries a neutral canvas colour, not the app's
        if (typeof a.style === 'string' && classList(a).includes('tk-node')) {
          const m = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;!]+)/i.exec(a.style);
          const c = m && parseColor(m[1].trim());
          // the first node's background, then a full-screen opaque container inside it replaces it: the page, not the app bar's colour behind it
          if (c && c.a > 0.5 && !bg) bg = c;
          else if (c && c.a >= 0.95 && bg && window.ReplayWireframe.isFullScreen(window.ReplayWireframe.fixedBox(a.style), snapshotViewport)) bg = c;
        }
      }
      for (const c of n.childNodes || []) walk(c, depth + 1);
    };
    walk(root, 0);
    if (explicit) return explicit;
    if (!bg) return null;
    return (0.2126 * bg.r + 0.7152 * bg.g + 0.0722 * bg.b) / 255 < 0.5 ? 'dark' : 'light';
  };

  // the entry keys an element names, then the entries matching a blocked element's classes (ReplayAssets.candidateKeys)
  const candidateKeys = (a, assetMap, match) =>
    window.ReplayAssets?.candidateKeys ? window.ReplayAssets.candidateKeys(a, assetMap, match) : [a['data-tk-asset'], a['data-tk-id']].filter(Boolean);
  const resolveAsset = (a, assetMap, match = { blocked: false, classes: [], parentClasses: [] }) => {
    if (!assetMap || typeof assetMap !== 'object') return null;
    for (const key of candidateKeys(a, assetMap, match)) {
      if (!key || !Object.prototype.hasOwnProperty.call(assetMap, key)) continue;
      const base = assetMap[key];
      if (!base || typeof base !== 'object') continue;
      const themed = snapshotTheme && base[snapshotTheme] && typeof base[snapshotTheme] === 'object' ? base[snapshotTheme] : null;
      const entry = themed ? { ...base, ...themed } : base;
      const resolved = {};
      if (typeof entry.file === 'string' && ASSET_FILE_RE.test(entry.file) && !entry.file.includes('..') && !entry.file.startsWith('.')) {
        resolved.file = entry.file;
        resolved.fit = ASSET_FITS.has(entry.fit) ? entry.fit : 'contain';
      } else if (window.ReplayAssets?.validAssetUrl(entry.url) && !entry.url.includes('{ext}')) {
        // a CDN image instead of a file on the replay server
        resolved.src = entry.url;
        resolved.fit = ASSET_FITS.has(entry.fit) ? entry.fit : 'contain';
      }
      if (typeof entry.icon === 'string' && Object.prototype.hasOwnProperty.call(ICONS, entry.icon)) {
        resolved.icon = entry.icon;
      }
      if (typeof entry.background === 'string' && BG_VAL_RE.test(entry.background.trim())) resolved.background = entry.background.trim();
      if (typeof entry.color === 'string' && COLOR_VAL_RE.test(entry.color.trim())) resolved.color = entry.color.trim();
      if (typeof entry.border === 'string' && BORDER_VAL_RE.test(entry.border.trim())) resolved.border = entry.border.trim();
      if (typeof entry.borderRadius === 'string' && BORDER_RADIUS_RE.test(entry.borderRadius.trim())) resolved.borderRadius = entry.borderRadius.trim();
      if (Object.keys(resolved).length > 0) return resolved;
    }
    return null;
  };

  // nodes whose id names a loading indicator (sign-in-shield-spinner, upload-progress, ...) render as a spinner, not a box
  const SPINNER_ID_RE = /(?:^|[-_])(?:spinner|progress|loading)(?:$|[-_])/i;
  const markBlocked = (node, assetMap, nextId, parentClasses = [], inheritedBg = null) => {
    if (!node) return;
    if (node.type === 2 && node.tagName === 'style' && Array.isArray(node.childNodes)) {
      for (const c of node.childNodes) {
        if (c.type === 3 && typeof c.textContent === 'string' && !c.textContent.includes('tk-has-icon')) {
          c.textContent += ICON_OVERRIDE_CSS;
        }
        // a native wireframe recording's stylesheet: Material 3 defaults for rows, switches and buttons (inline styles still win)
        if (c.type === 3 && typeof c.textContent === 'string' && c.textContent.includes('.tk-node{') && !c.textContent.includes('/*tk-fidelity*/')) {
          c.textContent += `/*tk-fidelity*/${window.ReplayWireframe.wireframeCss(snapshotTheme)}`;
        }
      }
    }
    const a = node.type === 2 && node.attributes;
    // TelemetryKit for Swift inlines its stylesheet as rrweb does a linked one: in an attribute, not in a text node
    if (a && typeof a._cssText === 'string' && a._cssText.includes('.tk-node{') && !a._cssText.includes('/*tk-fidelity*/')) {
      a._cssText += `/*tk-fidelity*/${window.ReplayWireframe.APPLE_CSS}`;
    }
    if (a) {
      // chevron_down for chevron-down: an app may name its icons with underscores
      if (typeof a['data-tk-icon'] === 'string' && !Object.prototype.hasOwnProperty.call(ICONS, a['data-tk-icon'])) a['data-tk-icon'] = a['data-tk-icon'].replaceAll('_', '-');
      const classes = classList(a);
      const isBlocked = Boolean(a.rr_width) || classes.includes('tk-blocked');
      if (classes.includes('tk-text') && window.ReplayWireframe.isMultiline(a.style)) a.style = `${a.style};white-space: normal !important;line-height: 1.2 !important;`;
      if (classes.includes('tk-card')) {
        // a tall, narrow card is a side panel: opaque, so the screen behind it does not show through
        const cardBox = window.ReplayWireframe.fixedBox(a.style);
        if (window.ReplayWireframe.isPanel(cardBox)) a.class = [...classes, 'tk-panel'].join(' ');
      }
      if (classes.includes('tk-row') && (classes.includes('tk-checkbox') || classes.includes('tk-radio'))) {
        // an indicator is drawn at the left of a list row; a narrow one is a filter chip and has none
        const rowBox = window.ReplayWireframe.fixedBox(a.style);
        if (window.ReplayWireframe.isChipRow(rowBox, snapshotViewport)) a.class = [...classes, 'tk-chip'].join(' ');
        else {
          // the row's content (thumbnail, label) starts at its leftmost child
          const kids = (node.childNodes || []).filter(c => c.type === 2 && c.attributes).map(c => window.ReplayWireframe.fixedBox(c.attributes.style)).filter(Boolean);
          const first = kids.length ? kids.reduce((m, b) => (b.left < m.left ? b : m)) : null;
          a.style = `${a.style || ''};--tk-ind:${window.ReplayWireframe.indicatorCentre(rowBox, first)}px;`;
        }
      }
      const asset = resolveAsset(a, assetMap, { blocked: isBlocked, classes, parentClasses });
      const WF = window.ReplayWireframe;
      // a full-screen button is a dismiss target (a drawer's scrim), not a button with an icon: transparent, or the scrim colour it carries
      const scrim = !asset && classes.includes('tk-button') && WF.isFullScreen(WF.fixedBox(a.style), snapshotViewport);
      if (scrim) a.class = [...classes, 'tk-scrim'].join(' ');
      // a light page below a dark app bar the recording does not carry: draw the band the light title and buttons sit on
      if (classes.includes('tk-container') && inheritedBg) {
        const box = WF.fixedBox(a.style);
        const pageBg = WF.inlineProp(a.style, 'background');
        if (WF.isFullScreen(box, snapshotViewport) && pageBg) {
          const kinds = (node.childNodes || []).filter(c => c.type === 2 && c.attributes).map(c => {
            const cc = classList(c.attributes);
            return { box: WF.fixedBox(c.attributes.style), color: WF.inlineProp(c.attributes.style, 'color'), kind: cc.includes('tk-scroll') ? 'scroll' : cc.includes('tk-text') ? 'text' : cc.includes('tk-button') ? 'button' : 'other' };
          });
          const band = WF.headerBand(pageBg, inheritedBg, kinds);
          if (band) a.style = `${a.style};background: linear-gradient(to bottom, ${band.color} ${band.height}px, ${pageBg} ${band.height}px) !important;`;
        }
      }
      const directIcon = !scrim && typeof a['data-tk-icon'] === 'string' && Object.prototype.hasOwnProperty.call(ICONS, a['data-tk-icon']) ? a['data-tk-icon'] : null;
      const autoSpinner = !asset && !directIcon && typeof a['data-tk-id'] === 'string' && SPINNER_ID_RE.test(a['data-tk-id']);
      // a button that already holds an icon node of its own (data-tk-icon): that node draws it, the button only colours it
      const iconChild = !directIcon && classes.includes('tk-button') ? (node.childNodes || []).find(c => c.type === 2 && c.attributes && typeof c.attributes['data-tk-icon'] === 'string' && Object.prototype.hasOwnProperty.call(ICONS, c.attributes['data-tk-icon'])) : null;
      const iconKey = iconChild ? null : directIcon || asset?.icon || (autoSpinner ? 'spinner' : null);
      const isRing = iconKey === 'spinner' || iconKey === 'progress-ring';
      if (!asset && WF.isTextButton({ classes, style: a.style, hasIcon: Boolean(iconKey) })) a.class = [...classList(a), 'tk-text-btn'].join(' ');
      // an icon in a button keeps the colour the node records, else contrasts with the button's own background
      const autoIconColor = !asset?.color && (iconKey || iconChild) && !isRing ? WF.iconColor(a.style) : null;
      if (iconChild && autoIconColor) a.style = `${a.style || ''};color: ${autoIconColor} !important;`;
      // an icon node inside a button takes the button's colour, not the stylesheet's faint default, unless it records its own size and colour
      const ownSymbol = classes.includes('tk-icon') && WF.inlineProp(a.style, 'font-size') && WF.inlineProp(a.style, 'color');
      if (directIcon && !asset?.color && !ownSymbol && parentClasses.includes('tk-button')) a.style = `${a.style || ''};color: inherit !important;`;
      if (autoSpinner) a.style = `${a.style || ''};background: transparent !important; border: none !important; color: #9aa0a6 !important;`;
      if (isRing) a.style = `${a.style || ''};box-shadow: none !important; display: flex !important; align-items: center !important; justify-content: center !important;`;

      if (asset) {
        let styleExtra = '';
        if (asset.background) styleExtra += `background: ${asset.background} !important;`;
        if (asset.color) styleExtra += `color: ${asset.color} !important;`;
        if (asset.border) styleExtra += `border: ${asset.border} !important;`;
        if (asset.borderRadius) styleExtra += `border-radius: ${asset.borderRadius} !important;`;
        if (styleExtra) a.style = `${a.style || ''};${styleExtra}`;
      }

      if (asset?.file || asset?.src) {
        let extra = `background: url('${asset.file ? ASSET_BASE + asset.file : asset.src}') center / ${asset.fit} no-repeat !important; border: none !important; outline: none !important;`;
        if (classes.includes('tk-id')) a.class = classes.filter(c => c !== 'tk-id').join(' ');
        if (a.rr_width && (parseFloat(a.rr_width) === 0 || parseFloat(a.rr_height) === 0)) {
          delete a.rr_width;
          delete a.rr_height;
          extra += 'display: block !important; width: 100% !important; min-height: 160px !important;';
        }
        a.style = `${a.style || ''};${extra}`;
      } else if (iconKey && VOID_TAGS.has(String(node.tagName).toLowerCase()) && iconDataUri(iconKey, asset?.color)) {
        a.style = `${a.style || ''};background: url("${iconDataUri(iconKey, asset?.color)}") center / 100% 100% no-repeat !important; border: none !important; outline: none !important;`;
      } else if (iconKey) {
        const childTarget = findChildIconTarget(node);
        if (childTarget) {
          childTarget._tkHandled = true;
          const ca = childTarget.attributes;
          const cClasses = classList(ca);
          if (cClasses.includes('tk-icon') && !cClasses.includes('tk-has-icon')) ca.class = [...cClasses, 'tk-has-icon'].join(' ');
          delete ca.rr_width;
          delete ca.rr_height;
          ca.style = `${ca.style || ''};background: transparent !important; border: none !important; outline: none !important; display: flex !important; align-items: center !important; justify-content: center !important;${asset?.color ? ` color: ${asset.color} !important;` : autoIconColor ? ` color: ${autoIconColor} !important;` : ''}`;
          const svg = makeIconSvgNode(iconKey, nextId, 'width: 100%; height: 100%; display: block; pointer-events: none;');
          if (svg) childTarget.childNodes = [...(childTarget.childNodes || []), svg];
          if (classes.includes('tk-id') && !classes.includes('tk-tab') && !hasTextChild(node)) {
            a.class = classes.filter(c => c !== 'tk-id').join(' ');
          }
        } else {
          if (classes.includes('tk-icon') && !classes.includes('tk-has-icon')) a.class = [...classes, 'tk-has-icon'].join(' ');
          if (isBlocked) {
            delete a.rr_width;
            delete a.rr_height;
            a.style = `${a.style || ''};background: transparent !important; border: none !important; outline: none !important; display: flex !important; align-items: center !important; justify-content: center !important;`;
          }
          const isTabWithText = classes.includes('tk-tab') && hasTextChild(node);
          const tabColor = isTabWithText && !asset?.color ? findFirstTextColor(node) : null;
          // a button with a label: the icon sits beside the label, which keeps the position the app drew it at
          const textChild = classes.includes('tk-button') ? (node.childNodes || []).find(c => c.type === 2 && classList(c.attributes).includes('tk-text')) : null;
          const placed = textChild ? window.ReplayWireframe.buttonIconStyle(iconKey, window.ReplayWireframe.fixedBox(a.style), window.ReplayWireframe.fixedBox(textChild.attributes.style)) : null;
          const beside = placed?.style || null;
          if (placed?.textLeft != null) textChild.attributes.style = `${textChild.attributes.style};left: ${Math.round(window.ReplayWireframe.fixedBox(a.style).left + placed.textLeft)}px !important;`;
          // an icon node as small as an icon is the picture itself; a larger one is a touch target around it
          const iconBox = directIcon && classes.includes('tk-icon') ? window.ReplayWireframe.fixedBox(a.style) : null;
          const pictureOnly = Boolean(iconBox) && Math.max(iconBox.width, iconBox.height) <= 26;
          // an icon node that records its size as a font size is a symbol of that size
          const symbolSize = directIcon && classes.includes('tk-icon') ? parseFloat(window.ReplayWireframe.inlineProp(a.style, 'font-size')) : NaN;
          // the button's label is its own text (TelemetryKit for Swift on watchOS): the icon stands before it, as large as the text
          const beforeText = !textChild && classes.includes('tk-button') && (node.childNodes || []).some(c => c.type === 3 && c.textContent?.trim());
          const svgStyle = isRing && !(symbolSize > 0)
            ? 'width: 70%; height: 70%; display: block; flex-shrink: 0; pointer-events: none;'
            : beside
            ? beside
            : beforeText
            ? 'width: 1.2em; height: 1.2em; margin-right: .3em; display: block; flex-shrink: 0; pointer-events: none;'
            : symbolSize > 0
            ? `width: ${symbolSize}px; height: ${symbolSize}px; display: block; flex-shrink: 0; pointer-events: none;`
            : isTabWithText
            ? `position: absolute; top: 14px; left: 50%; transform: translateX(-50%); width: 24px; height: 24px; display: block; pointer-events: none;${tabColor ? ` color: ${tabColor};` : ''}`
            : pictureOnly
            ? 'width: 100%; height: 100%; display: block; flex-shrink: 0; pointer-events: none;'
            : 'width: 22px; height: 22px; max-width: 72%; max-height: 72%; display: block; flex-shrink: 0; pointer-events: none;';
          const svgColor = autoIconColor && !isTabWithText ? ` color: ${autoIconColor};` : '';
          const svg = makeIconSvgNode(iconKey, nextId, svgStyle + svgColor);
          if (svg) node.childNodes = beforeText ? [svg, ...node.childNodes] : [...(node.childNodes || []), svg];
          if (classes.includes('tk-id') && !classes.includes('tk-tab') && !hasTextChild(node)) {
            a.class = classList(a).filter(c => c !== 'tk-id').join(' ');
          }
        }
      } else if (isBlocked && !node._tkHandled) {
        let extra = BLOCKED_STYLE;
        // Elements blocked while hidden (v-show) were measured as 0×0: show a box of unknown size instead of nothing
        if (a.rr_width && (parseFloat(a.rr_width) === 0 || parseFloat(a.rr_height) === 0)) {
          delete a.rr_width;
          delete a.rr_height;
          extra += 'display: block !important; width: 100% !important; min-height: 160px !important;';
        }
        a.style = `${a.style || ''};${extra}`;
      }
    }
    const ownClasses = node.type === 2 && node.attributes ? classList(node.attributes) : [];
    const ownBg = a ? window.ReplayWireframe.inlineProp(a.style, 'background') : null;
    const ownBgColor = ownBg && window.ReplayWireframe.parseColor(ownBg);
    const childBg = ownBgColor && ownBgColor.a >= 0.95 ? ownBg : inheritedBg;
    (node.childNodes || []).forEach(child => markBlocked(child, assetMap, nextId, ownClasses, childBg));
    delete node._tkHandled;
  };
  // the recording's own CSS (inlined stylesheets, <style> text): unloadable url(...) to the CDN of an asset entry
  const rewriteNodeCss = (node, assetMap) => {
    const rewrite = window.ReplayAssets?.rewriteCssUrls;
    if (!rewrite || !node) return;
    const a = node.attributes;
    if (a && typeof a._cssText === 'string') a._cssText = rewrite(a._cssText, assetMap);
    if (node.isStyle && typeof node.textContent === 'string') node.textContent = rewrite(node.textContent, assetMap);
    (node.childNodes || []).forEach(child => rewriteNodeCss(child, assetMap));
  };
  const markBlockedEvents = (events, assetMap) => {
    let seq = 1;
    for (const e of events) {
      if (e.type === 4 && e.data?.width && e.data?.height) snapshotViewport = { width: e.data.width, height: e.data.height };
      if (e.type === 2 && e.data?.node) rewriteNodeCss(e.data.node, assetMap);
      else if (e.type === 3 && e.data?.source === 0) for (const add of e.data.adds || []) rewriteNodeCss(add.node, assetMap);
      if (e.type === 2 && e.data?.node) {
        snapshotTheme = detectTheme(e.data.node);
        seq = Math.max(seq, maxNodeId(e.data.node) + 1);
        markBlocked(e.data.node, assetMap, () => seq++);
      } else if (e.type === 3 && e.data?.source === 0) {
        for (const add of e.data.adds || []) {
          seq = Math.max(seq, maxNodeId(add.node) + 1);
          markBlocked(add.node, assetMap, () => seq++);
        }
      }
    }
    return window.ReplayWireframe.applyMotions(events, a => {
      const key = a['data-tk-id'];
      return key && Object.prototype.hasOwnProperty.call(assetMap || {}, key) ? assetMap[key]?.motion : null;
    });
  };

  const isKept = m => Boolean(m.keepUntil) && Date.parse(m.keepUntil) > Date.now();
  const keptLabel = m => (isKept(m) ? `kept until ${new Date(m.keepUntil).toLocaleDateString()} (${m.keepReason})` : '');

  // Keep: the session skips the retention sweep until the date; Unkeep: back to normal retention
  function keepControls(meta) {
    const box = el('span', {});
    const render = () => {
      box.replaceChildren();
      if (isKept(meta)) {
        const unkeep = el('button', { type: 'button' }, 'Unkeep');
        unkeep.addEventListener('click', () => send('DELETE'));
        box.append(` · ${keptLabel(meta)} `, unkeep);
      } else {
        const reason = el('input', { placeholder: 'reason, e.g. BZ-0011', size: '18', maxlength: '80' });
        const days = el('select', {}, el('option', { value: '30' }, '30 days'), el('option', { value: '90' }, '90 days'));
        const keep = el('button', { type: 'button' }, 'Keep');
        keep.addEventListener('click', () => {
          if (!reason.value.trim()) return reason.focus();
          send('POST', { reason: reason.value.trim(), days: Number(days.value) });
        });
        box.append(' · ', reason, ' ', days, ' ', keep);
      }
    };
    async function send(method, body) {
      const res = await fetch(`${API}api/sessions/${encodeURIComponent(meta.sessionId)}/keep`, {
        method,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return status(`Keep failed: ${data.error || res.status}`);
      if (data.kept) Object.assign(meta, { keepUntil: data.keepUntil, keepReason: body.reason });
      else delete meta.keepUntil;
      render();
    }
    render();
    return box;
  }

  function clearViews() {
    if (playerCleanup) {
      playerCleanup();
      playerCleanup = null;
    }
    if (window.replayPlayer) {
      try {
        window.replayPlayer.$destroy?.();
      } catch {
        // ignore player teardown errors
      }
      window.replayPlayer = null;
    }
    $('meta').replaceChildren();
    $('player').replaceChildren();
    $('list').replaceChildren();
  }

  function buildPager(state, data) {
    const total = data.total ?? 0;
    const page = data.page ?? state.page;
    const pageSize = data.pageSize ?? state.pageSize;
    const totalPages = Math.max(1, data.totalPages ?? 1);
    const count = data.sessions?.length ?? 0;

    let showing;
    if (total === 0) showing = 'Showing 0 of 0';
    else if (count === 0) showing = `Showing 0 of ${total}`;
    else {
      const start = (page - 1) * pageSize + 1;
      const end = start + count - 1;
      showing = `Showing ${start}–${end} of ${total}`;
    }

    const goPage = p => navigate(buildQuery({ ...state, page: p }, { includeSession: false }));
    const btn = (label, targetPage, disabled) => {
      const b = el('button', { type: 'button', disabled }, label);
      b.addEventListener('click', () => goPage(targetPage));
      return b;
    };

    const sizeOptions = [25, 50, 100];
    if (!sizeOptions.includes(pageSize)) sizeOptions.push(pageSize);
    sizeOptions.sort((a, b) => a - b);
    const sizeSelect = el('select', { 'aria-label': 'Rows per page' }, ...sizeOptions.map(n => el('option', { value: String(n) }, `${n} / page`)));
    sizeSelect.value = String(pageSize);
    sizeSelect.addEventListener('change', () => {
      navigate(buildQuery({ ...state, page: 1, pageSize: Number(sizeSelect.value) }, { includeSession: false }));
    });

    return el(
      'div',
      { class: 'pager' },
      el('span', { class: 'pager-info' }, showing),
      el(
        'div',
        { class: 'pager-controls' },
        btn('First', 1, page <= 1),
        btn('Prev', page - 1, page <= 1),
        el('span', { class: 'page-label' }, `Page ${page} of ${totalPages}`),
        btn('Next', page + 1, page >= totalPages),
        btn('Last', totalPages, page >= totalPages),
        sizeSelect,
      ),
    );
  }

  // Session logs panel: Faro logs of the session (Loki through Grafana's data source proxy, with the viewer's own Grafana session),
  // karaoke-highlighted by the replay's current time. Pure logic lives in session-logs.js.
  function createLogsPanel({ container, sid, events, meta, getReplayer, getPlayer, signal, isStale, getLayout, onEntries }) {
    const SL = window.SessionLogs;
    let dead = false;
    let entries = [];
    let rows = [];
    let prev = -1;
    let follow = true;
    let ro = null;
    let selected = -1;
    let anchor = -1;
    let shown = -2;
    let shownEntry = null;
    let collapsed = false;
    let layout = '';
    const toggleBtn = el('button', { type: 'button', class: 'on', title: 'Keep the current line in view' }, 'Follow');
    const keysHint = el('span', { class: 'logs-keys', title: 'Left/right arrow: previous/next line. Space: play/pause.' }, '← → · Space');
    const title = el('span', {}, 'Session logs');
    const scroll = el('div', { class: 'logs-scroll', tabindex: '0' });
    const detailTag = el('span', { class: 'log-tag k-log', hidden: true });
    const detailTime = el('span', { class: 'log-time detail-time' });
    const detailTitle = el('span', { class: 'detail-title' }, 'Details');
    const copyBtn = el('button', { type: 'button', title: 'Copy the JSON of this line' }, 'Copy');
    const collapseBtn = el('button', { type: 'button', class: 'collapse-btn' }, 'Close');
    const detailBody = el('div', { class: 'detail-body' });
    const details = el('div', { class: 'log-details' }, el('div', { class: 'logs-head detail-head' }, el('span', { class: 'detail-head-left' }, detailTitle, detailTag, detailTime), el('span', { class: 'detail-head-right' }, copyBtn, collapseBtn)), detailBody);
    const panel = el('div', { class: 'logs-panel' }, el('div', { class: 'logs-head' }, title, keysHint, toggleBtn), scroll, details);
    container.classList.add('with-logs');
    const wrap = el('div', { class: 'logs-wrap' }, panel);
    container.append(wrap);
    const note = text => scroll.replaceChildren(el('div', { class: 'logs-note' }, text));
    note('Loading logs…');

    const startTime = () => getReplayer()?.getMetaData?.()?.startTime ?? events[0].timestamp;
    const isPlaying = r => Boolean(r?.service?.state?.matches?.('playing') ?? r?.service?.state?.value === 'playing');
    // layouts: 'stacked' (replay on top, list | details below), 'cols3' (replay | list | details), 'inpanel' (replay | list with the details at its bottom;
    // below 900 px all in one column). Only classes and heights change here, the player node is never moved.
    const syncHeight = () => {
      const next = getLayout();
      container.classList.toggle('layout-stacked', next === 'stacked');
      container.classList.toggle('layout-columns', next !== 'stacked');
      if (next !== layout) {
        layout = next;
        const asColumn = next !== 'inpanel';
        if (asColumn) wrap.append(details);
        else panel.append(details);
        details.classList.toggle('as-column', asColumn);
        collapseBtn.hidden = asColumn;
        if (asColumn) setCollapsed(false);
      }
      const first = container.firstElementChild;
      const wide = window.innerWidth >= 900;
      if (layout === 'stacked') {
        const top = wrap.getBoundingClientRect().top + window.scrollY;
        wrap.style.height = `${Math.max(260, window.innerHeight - top - 12)}px`;
        panel.style.height = '';
        details.style.height = '';
        return;
      }
      wrap.style.height = '';
      const h = first && first !== wrap && wide ? `${Math.max(300, first.offsetHeight)}px` : '';
      panel.style.height = h;
      details.style.height = layout === 'cols3' ? h : '';
    };
    function setCollapsed(on) {
      collapsed = on;
      details.classList.toggle('collapsed', on);
      collapseBtn.textContent = on ? 'Open' : 'Close';
    }
    function renderDetail() {
      const i = selected >= 0 ? selected : prev;
      if (i === shown) return;
      shown = i;
      const entry = i >= 0 ? entries[i] : null;
      shownEntry = entry;
      detailBody.replaceChildren();
      detailTag.hidden = !entry;
      copyBtn.disabled = !entry;
      if (!entry) {
        detailTime.textContent = '';
        detailBody.append(el('div', { class: 'logs-note' }, 'Play the replay or click a line to see its details'));
        return;
      }
      detailTag.className = `log-tag k-${entry.kind}`;
      detailTag.textContent = entry.kind;
      detailTime.textContent = SL.formatOffset(entry.ts - startTime());
      const pre = el('pre', { class: 'json' });
      for (const t of SL.detailTokens(SL.toDetail(entry.fields, entry.ts))) {
        const span = el('span', { class: `j-${t.t}` });
        span.textContent = t.s;
        pre.append(span);
      }
      detailBody.append(pre);
      detailBody.scrollTop = 0;
    }
    function selectRow(i) {
      if (selected >= 0 && rows[selected]) rows[selected].classList.remove('selected');
      selected = i;
      if (i >= 0 && rows[i]) rows[i].classList.add('selected');
    }
    copyBtn.addEventListener('click', () => {
      if (!shownEntry) return;
      try {
        navigator.clipboard?.writeText(JSON.stringify(SL.toDetail(shownEntry.fields, shownEntry.ts), null, 2))?.catch?.(() => {});
      } catch {
        // clipboard unavailable
      }
    });
    collapseBtn.addEventListener('click', () => setCollapsed(!collapsed));

    function setFollow(on) {
      follow = on;
      toggleBtn.classList.toggle('on', on);
    }
    function centre(i) {
      const row = rows[i];
      if (!row) return;
      scroll.scrollTop = Math.max(0, row.offsetTop - (scroll.clientHeight - row.offsetHeight) / 2);
    }
    function update(force = false) {
      if (dead || !rows.length) return;
      const r = getReplayer();
      if (!r?.getMetaData) return;
      const wall = r.getMetaData().startTime + (r.getCurrentTime?.() ?? 0);
      const j = SL.currentIndex(entries, wall);
      if (j === prev && !force) return;
      // a selected line holds the details until the highlight moves to another line than the one the click seeked to
      if (selected >= 0 && !force && j !== anchor) selectRow(-1);
      if (j > prev) {
        if (prev >= 0) rows[prev].className = 'log-row played';
        for (let k = prev + 1; k < j; k++) rows[k].className = 'log-row played';
      } else if (j < prev) {
        for (let k = j + 1; k <= prev; k++) rows[k].className = 'log-row';
      }
      if (j >= 0) rows[j].className = 'log-row current';
      if (selected >= 0 && rows[selected]) rows[selected].classList.add('selected');
      prev = j;
      renderDetail();
      if (follow && j >= 0) centre(j);
    }
    function seekTo(entry) {
      const r = getReplayer();
      const p = getPlayer();
      if (!r?.getMetaData || !p) return;
      const total = r.getMetaData().totalTime ?? Infinity;
      const offset = Math.min(Math.max(0, entry.ts - startTime()), total);
      const playing = isPlaying(r);
      if (typeof p.goto === 'function') p.goto(offset, playing);
      else if (playing) r.play(offset);
      else r.pause(offset);
      selectRow(-1);
      update();
    }
    // seek to entry i, select it and show its details (row click and the arrow keys)
    function pick(i) {
      const entry = entries[i];
      if (!entry) return;
      seekTo(entry);
      selectRow(i);
      anchor = prev;
      shown = -2;
      renderDetail();
      if (follow) centre(i);
    }
    // arrow keys: dir > 0 = next line; dir < 0 = start of the current line when it began over 1 s ago, else the previous line
    function step(dir) {
      const r = getReplayer();
      if (!entries.length || !r?.getMetaData) return false;
      const now = r.getMetaData().startTime + (r.getCurrentTime?.() ?? 0);
      const i = selected >= 0 ? selected : SL.currentIndex(entries, now);
      let t;
      if (dir > 0) {
        t = i + 1;
        while (i >= 0 && t < entries.length && entries[t].ts <= entries[i].ts) t++;
      } else {
        t = i >= 0 && selected < 0 && now - entries[i].ts > 1000 ? i : i - 1;
      }
      if (t >= 0 && t < entries.length) pick(t);
      return true;
    }
    function render() {
      const t0 = startTime();
      title.textContent = `Session logs (${entries.length})`;
      const frag = document.createDocumentFragment();
      rows = entries.map(entry => {
        const row = el('div', { class: 'log-row', title: entry.line });
        const time = el('span', { class: 'log-time' });
        time.textContent = SL.formatOffset(entry.ts - t0);
        const tag = el('span', { class: `log-tag k-${entry.kind}` });
        tag.textContent = entry.kind;
        const text = el('span', { class: 'log-text' });
        text.textContent = entry.text;
        row.append(time, tag, text);
        row.addEventListener('click', () => pick(entries.indexOf(entry)));
        frag.append(row);
        return row;
      });
      scroll.replaceChildren(frag);
      if (entries.length >= SL.MAX_LINES) scroll.append(el('div', { class: 'logs-note' }, `Showing the first ${SL.MAX_LINES} lines only.`));
      prev = -1;
      shown = -2;
      update(true);
    }

    const stopFollow = e => {
      if (e.type === 'mousedown' && e.target !== scroll) return;
      setFollow(false);
    };
    for (const ev of ['wheel', 'touchmove', 'keydown', 'mousedown']) scroll.addEventListener(ev, stopFollow, { passive: true });
    toggleBtn.addEventListener('click', () => {
      setFollow(!follow);
      if (follow) centre(prev);
    });
    const onResize = () => syncHeight();
    window.addEventListener('resize', onResize);
    if (typeof ResizeObserver === 'function' && container.firstElementChild) {
      ro = new ResizeObserver(syncHeight);
      ro.observe(container.firstElementChild);
    }
    syncHeight();
    renderDetail();

    const lastTs = events[events.length - 1].timestamp;
    const startMs = Math.min(events[0].timestamp, Date.parse(meta.firstEventAt) || Infinity) - SL.PAD_MS;
    const endMs = Math.max(lastTs, Date.parse(meta.lastEventAt) || 0) + SL.PAD_MS;
    const url = SL.buildLokiUrl(sid, startMs, endMs, SL.MAX_LINES, grafana);
    if (!url) {
      note('Could not load logs');
      details.hidden = true;
    }
    else {
      fetch(url, { credentials: 'same-origin', signal })
        .then(res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then(json => {
          if (dead || isStale()) return;
          entries = SL.toEntries(json);
          onEntries?.(entries);
          if (!entries.length) {
            title.textContent = 'Session logs (0)';
            note('No Faro logs for this session');
            details.hidden = true;
          } else render();
        })
        .catch(err => {
          if (dead || err.name === 'AbortError' || isStale()) return;
          note('Could not load logs');
          details.hidden = true;
        });
    }

    return {
      update,
      step,
      relayout: syncHeight,
      cleanup() {
        dead = true;
        window.removeEventListener('resize', onResize);
        ro?.disconnect();
        panel.remove();
        details.remove();
        wrap.remove();
        container.classList.remove('layout-stacked', 'layout-columns');
        container.classList.remove('with-logs');
      },
    };
  }

  async function play(state, seq, signal) {
    filtersForm.hidden = true;
    const backHref = buildQuery(state, { includeSession: false });
    status('Loading…');
    const [data, assetMap, pluginSettings] = await Promise.all([
      getJson(`${API}api/sessions/${encodeURIComponent(state.session)}`, signal),
      getJson(`${API}api/assets`, signal).catch(() => ({})),
      getJson(`${grafana.base}${PLUGIN_SETTINGS_PATH}`, signal).catch(() => null),
    ]);
    if (seq !== routeSeq) return;
    const pluginData = (pluginSettings && pluginSettings.jsonData) || {};
    grafana.lokiUid = pluginData.lokiUid;
    grafana.logSelector = pluginData.logSelector;
    if (!data) {
      status('');
      $('meta').append(
        el(
          'div',
          { class: 'player-meta' },
          spaLink(backHref, '← Back to sessions', { class: 'back-link' }),
          el('span', {}, `No replay for session ${state.session} (not sampled, opted out, camera mode only, or older than the retention period).`),
          el('a', { href: faroLogsUrl(state.session), target: '_top' }, 'Faro logs of this session'),
        ),
      );
      return;
    }
    const { meta } = data;
    // media interaction events of blocked <video> elements (recorded before the app dropped them) break the replayer
    const events = markBlockedEvents(
      data.events.filter(e => !(e.type === 3 && e.data && e.data.source === 7)),
      assetMap || {},
    );
    $('meta').append(
      el(
        'div',
        { class: 'player-meta' },
        spaLink(backHref, '← Back to sessions', { class: 'back-link' }),
        el(
          'span',
          {},
          `Session ${meta.sessionId} · user `,
          spaLink(`?user=${encodeURIComponent(meta.userId)}`, meta.userId),
          ` · ${meta.app} ${meta.version} · ${window.SessionLogs.sdkLabel(meta, true)}${meta.platform} · ${meta.environment} · ${fmtTime(meta.firstEventAt || meta.createdAt)} · ${duration(meta)} · ${fmtBytes(meta.bytes)} · `,
          el('a', { href: faroLogsUrl(meta.sessionId), target: '_top' }, 'Faro logs'),
          keepControls(meta),
        ),
      ),
    );
    if (events.length < 2) {
      status('Not enough events to play yet.');
      return;
    }
    status(`${events.length} events`);
    const Player = window.rrwebPlayer.default || window.rrwebPlayer;
    const meta0 = events.find(e => e.type === 4)?.data || { width: 412, height: 915 };
    const device = window.ReplayDevice.deviceFrame(meta, meta0);
    const isMobile = device !== null;
    const isWatch = isMobile && device.startsWith('watch-');
    // phones and watches have no mouse pointer: the replayer would leave its own in the corner until the first touch
    $('player').classList.toggle('no-pointer', isMobile);
    let landscape = (meta0.width || 412) > (meta0.height || 915);
    const stackedLayout = () => !isMobile && landscape && window.innerWidth >= 900;
    const threeColumns = () => !stackedLayout() && window.innerWidth >= 1200;
    const logsLayout = () => (stackedLayout() ? 'stacked' : threeColumns() ? 'cols3' : 'inpanel');
    const computeScale = (rawW, rawH) => {
      const playerTop = Math.max(0, $('player').getBoundingClientRect().top);
      const overheadH = isMobile ? 140 : 100;
      let availH = Math.max(240, window.innerHeight - playerTop - overheadH);
      // stacked: the replay (frame + controller) leaves room for the logs row (min 260 px + gaps) without scrolling the page
      if (stackedLayout()) availH = Math.max(240, Math.min(availH, 0.6 * window.innerHeight, window.innerHeight - playerTop - overheadH - 284));
      const logsReserve = window.innerWidth < 900 || stackedLayout() ? 0 : threeColumns() ? 392 + 332 : 392;
      const availW = Math.max(240, window.innerWidth - (isMobile ? 80 : 40) - logsReserve);
      if (isWatch) return window.ReplayDevice.watchScale(device, { width: rawW, height: rawH }, availW, availH);
      return Math.min(1, availH / rawH, availW / rawW);
    };
    const rimPx = s => Math.max(1, 0.004 * s);
    const bandPx = s => Math.max(1, 0.011 * s);
    const bezelPx = s => Math.max(3, 0.023 * s);
    const solvePhoneFrame = (scaledW, scaledH) => {
      const shortScreen = Math.min(scaledW, scaledH);
      let shortDevice = shortScreen / 0.924;
      for (let i = 0; i < 4; i++) {
        shortDevice = shortScreen + 2 * (rimPx(shortDevice) + bandPx(shortDevice) + bezelPx(shortDevice));
      }
      const chrome = 2 * (rimPx(shortDevice) + bandPx(shortDevice) + bezelPx(shortDevice));
      return {
        deviceW: Math.round(scaledW + chrome),
        shortDevice: Math.round(shortDevice),
        landscape: scaledW > scaledH,
      };
    };

    let currentRawW = meta0.width || 412;
    let currentRawH = meta0.height || 915;
    let currentScale = computeScale(currentRawW, currentRawH);
    const initW = Math.round(currentRawW * currentScale);
    const initH = Math.round(currentRawH * currentScale);

    // Mount rrweb-player directly inside .phone-screen when mobile so the player's sandboxed <iframe> is never
    // reparented (reparenting an iframe resets its document and breaks rrweb-snapshot's sandbox WeakSet check).
    let phoneDevice = null;
    let watchDevice = null;
    let mobileWrap = null;
    let playerTarget = $('player');
    if (isWatch) {
      const watchScreen = el('div', { class: 'watch-screen' });
      watchDevice = el(
        'div',
        { class: device === 'watch-square' ? 'watch-device watch-device-square' : 'watch-device' },
        el('span', { class: 'watch-band', 'aria-hidden': 'true' }),
        el('span', { class: 'watch-crown', 'aria-hidden': 'true' }),
        el('span', { class: 'watch-button', 'aria-hidden': 'true' }),
        el('span', { class: 'watch-stem watch-stem-1', 'aria-hidden': 'true' }),
        el('span', { class: 'watch-stem watch-stem-2', 'aria-hidden': 'true' }),
        el('div', { class: 'watch-frame' }, watchScreen),
      );
      mobileWrap = el('div', { class: 'mobile-player' }, watchDevice);
      $('player').append(mobileWrap);
      playerTarget = watchScreen;
    } else if (isMobile) {
      const phoneScreen = el('div', { class: 'phone-screen' });
      const phoneFrame = el('div', { class: 'phone-frame' }, phoneScreen);
      phoneDevice = el(
        'div',
        { class: 'phone-device' },
        el('span', { class: 'phone-button phone-button-action', 'aria-hidden': 'true' }),
        el('span', { class: 'phone-button phone-button-volume-up', 'aria-hidden': 'true' }),
        el('span', { class: 'phone-button phone-button-volume-down', 'aria-hidden': 'true' }),
        el('span', { class: 'phone-button phone-button-power', 'aria-hidden': 'true' }),
        phoneFrame,
      );
      mobileWrap = el('div', { class: 'mobile-player' }, phoneDevice);
      $('player').append(mobileWrap);
      playerTarget = phoneScreen;
    }

    window.replayPlayer = new Player({
      target: playerTarget,
      // maxScale 0: no limit (a watch's small screen is enlarged)
      props: { events, width: initW, height: initH, ...(isWatch ? { maxScale: 0 } : {}), autoPlay: false, skipInactive: true, inactivePeriodThreshold: 3000, showController: true, mouseTail: false },
    });

    const logs = createLogsPanel({
      container: $('player'),
      sid: meta.sessionId,
      events,
      meta,
      getReplayer: () => window.replayPlayer?.getReplayer?.(),
      getPlayer: () => window.replayPlayer,
      signal,
      isStale: () => seq !== routeSeq,
      getLayout: logsLayout,
      onEntries: entries => setPresses(entries),
    });
    const playerRoot = playerTarget.querySelector('.rr-player');
    const frameEl = playerRoot?.querySelector('.rr-player__frame');
    const controllerEl = playerRoot?.querySelector('.rr-controller');
    const tapOverlay = el('div', { class: 'tk-tap-overlay', 'aria-hidden': 'true' });
    if (frameEl) frameEl.append(tapOverlay);
    if (mobileWrap && controllerEl) mobileWrap.append(controllerEl);

    function applyDeviceDims(scaledW, scaledH) {
      if (watchDevice) watchDevice.style.setProperty('--watch-width', `${window.ReplayDevice.watchDevice(device, scaledW).width.toFixed(2)}px`);
      if (!phoneDevice) return;
      const { deviceW, shortDevice, landscape } = solvePhoneFrame(scaledW, scaledH);
      phoneDevice.style.setProperty('--phone-width', `${deviceW}px`);
      phoneDevice.style.setProperty('--phone-short', `${shortDevice}px`);
      phoneDevice.classList.toggle('phone-landscape', landscape);
    }

    function applyViewport(rawW, rawH, { force = false } = {}) {
      if (!rawW || !rawH) return;
      if (!force && rawW === currentRawW && rawH === currentRawH) return;
      currentRawW = rawW;
      currentRawH = rawH;
      landscape = rawW > rawH;
      logs.relayout();
      currentScale = computeScale(rawW, rawH);
      const scaledW = Math.round(rawW * currentScale);
      const scaledH = Math.round(rawH * currentScale);
      applyDeviceDims(scaledW, scaledH);
      if (window.replayPlayer) {
        window.replayPlayer.$set({ width: scaledW, height: scaledH });
        Promise.resolve().then(() => {
          if (seq !== routeSeq || !window.replayPlayer) return;
          window.replayPlayer.triggerResize();
        });
      }
    }

    applyDeviceDims(initW, initH);

    // Swipes, drags, long presses and several fingers: drawn from the replay clock, so they also stand still and go back
    const { gestures, covered } = window.ReplayGestures.readGestures(events);
    const SVG = 'http://www.w3.org/2000/svg';
    const trails = document.createElementNS(SVG, 'svg');
    trails.setAttribute('class', 'tk-trails');
    let fingerMarks = [];
    tapOverlay.append(trails);
    function syncGestures() {
      const metaData = replayer?.getMetaData?.();
      if (!gestures.length || typeof metaData?.startTime !== 'number') return;
      const fingers = window.ReplayGestures.fingersAt(gestures, metaData.startTime + (replayer.getCurrentTime?.() ?? 0));
      if (!fingers.length && !fingerMarks.length) return;
      for (const mark of fingerMarks) mark.remove();
      fingerMarks = [];
      if (!fingers.length || !tapOverlay.isConnected) return;
      const at = screenToOverlay();
      for (const finger of fingers) {
        const { px, py } = at(finger.x, finger.y);
        if (finger.trail.length > 1) {
          const line = document.createElementNS(SVG, 'polyline');
          const path = finger.trail.map(p => at(p.x, p.y));
          line.setAttribute('points', path.map(p => `${p.px.toFixed(1)},${p.py.toFixed(1)}`).join(' '));
          line.setAttribute('opacity', (finger.opacity * 0.75).toFixed(2));
          trails.append(line);
          fingerMarks.push(line);
        }
        const style = `left:${px.toFixed(1)}px;top:${py.toFixed(1)}px;opacity:${finger.opacity.toFixed(2)};--tk-held:${finger.held.toFixed(2)};`;
        const dot = el('span', { class: 'tk-finger', style });
        tapOverlay.append(dot);
        fingerMarks.push(dot);
      }
    }

    let lastTap = null;
    // From a point on the recorded screen to one on the overlay
    function screenToOverlay() {
      const replayer = window.replayPlayer?.getReplayer?.();
      const iframe = replayer?.iframe;
      const or = tapOverlay.getBoundingClientRect();
      const ir = iframe?.getBoundingClientRect?.();
      const sx = ir && ir.width > 0 ? ir.width / (iframe.offsetWidth || currentRawW) : currentScale;
      const sy = ir && ir.height > 0 ? ir.height / (iframe.offsetHeight || currentRawH) : currentScale;
      const offX = ir && ir.width > 0 ? ir.left - or.left : 0;
      const offY = ir && ir.height > 0 ? ir.top - or.top : 0;
      return (x, y) => ({ px: offX + x * sx, py: offY + y * sy });
    }
    function showTap(x, y) {
      if (!tapOverlay.isConnected) return;
      const { px, py } = screenToOverlay()(x, y);
      const dot = el('span', { class: 'tk-tap', style: `left:${px.toFixed(1)}px;top:${py.toFixed(1)}px;` });
      dot.addEventListener('animationend', () => dot.remove(), { once: true });
      setTimeout(() => dot.remove(), 700);
      tapOverlay.append(dot);
    }

    // The device's own buttons, from the session's logs: the same dot over the drawn button, held for a long press, and
    // a moving ridge over the crown
    let presses = [];
    let pressClock = null;
    const deviceEl = phoneDevice || watchDevice;
    function setPresses(entries) {
      if (!deviceEl) return;
      presses = window.ReplayButtons.buttonPresses(entries).filter(p => window.ReplayButtons.buttonClass(device, p.button));
      // most round watches have one button, above the crown; the one below is drawn only when the watch has it
      deviceEl.classList.toggle('has-stem-2', presses.some(p => p.button === 'stem_2'));
      scheduleInactiveSkip();
    }
    function showPress(press) {
      const button = deviceEl.querySelector(`.${window.ReplayButtons.buttonClass(device, press.button)}`);
      if (!button) return;
      const br = button.getBoundingClientRect();
      const dr = deviceEl.getBoundingClientRect();
      if (!br.width || !br.height) return;
      const at = `left:${(br.left - dr.left + br.width / 2).toFixed(1)}px;top:${(br.top - dr.top + br.height / 2).toFixed(1)}px;`;
      const mark =
        press.kind === 'turn'
          ? el('span', {
              class: press.down ? 'tk-turn tk-turn-down' : 'tk-turn',
              style: `${at}width:${Math.max(10, br.width * 1.4).toFixed(1)}px;height:${Math.max(24, br.height * 1.25).toFixed(1)}px;`,
            })
          : el('span', { class: press.kind === 'hold' ? 'tk-tap tk-button-tap tk-hold' : 'tk-tap tk-button-tap', style: `${at}--tk-hold:${press.ms}ms;` });
      mark.setAttribute('aria-hidden', 'true');
      // a held dot runs two animations: gone after the second
      mark.addEventListener('animationend', e => {
        if (e.animationName !== 'tk-hold-press') mark.remove();
      });
      setTimeout(() => mark.remove(), press.ms + 1200);
      deviceEl.append(mark);
    }
    function syncPresses() {
      const metaData = replayer?.getMetaData?.();
      if (!presses.length || typeof metaData?.startTime !== 'number') return;
      const now = metaData.startTime + (replayer.getCurrentTime?.() ?? 0);
      const from = pressClock;
      pressClock = now;
      if (from === null || !isPlayingNow()) return;
      window.ReplayButtons.pressesBetween(presses, from, now, replayer.speedService?.state?.matches?.('skipping') === true).forEach(showPress);
    }

    const replayer = window.replayPlayer.getReplayer?.();
    const isPlayingNow = () => replayer.service?.state?.matches?.('playing') ?? replayer.service?.state?.value === 'playing';
    const INACTIVE_GAP_MS = 3000;
    const LEAD_IN_MS = 250;
    let skipTimer = null;
    function scheduleInactiveSkip(fromTs) {
      if (skipTimer) {
        clearTimeout(skipTimer);
        skipTimer = null;
      }
      if (!replayer || !replayer.config?.skipInactive) return;
      const metaData = replayer.getMetaData?.();
      if (!metaData || typeof metaData.startTime !== 'number') return;
      const curOffset = replayer.getCurrentTime?.() ?? 0;
      const playTs = typeof fromTs === 'number' ? Math.max(fromTs, metaData.startTime + curOffset) : metaData.startTime + curOffset;
      const nextEvent = events.find(ev => ev.timestamp > playTs + 50);
      if (!nextEvent) return;
      // a button press on an idle screen is worth stopping for, too
      const nextPress = presses.find(p => p.ts > playTs + 50);
      const nextTs = nextPress ? Math.min(nextEvent.timestamp, nextPress.ts) : nextEvent.timestamp;
      const gap = nextTs - playTs;
      if (gap <= INACTIVE_GAP_MS) return;
      const targetOffset = Math.max(0, nextTs - metaData.startTime - LEAD_IN_MS);
      if (targetOffset <= curOffset + 100) return;
      skipTimer = setTimeout(() => {
        skipTimer = null;
        if (seq !== routeSeq || !replayer || !replayer.config?.skipInactive) return;
        if (!isPlayingNow()) return;
        const nowOffset = replayer.getCurrentTime?.() ?? 0;
        if (targetOffset > nowOffset + 100) {
          replayer.play(targetOffset);
        }
      }, 300);
    }

    if (replayer?.on) {
      replayer.on('skip-start', () => scheduleInactiveSkip());
      replayer.on('start', () => scheduleInactiveSkip());
      replayer.on('resume', () => scheduleInactiveSkip());
      replayer.on('pause', () => {
        if (skipTimer) {
          clearTimeout(skipTimer);
          skipTimer = null;
        }
      });
      replayer.on('event-cast', event => {
        if (seq !== routeSeq || !event) return;
        if (event.type === 4 && event.data?.width && event.data?.height) {
          applyViewport(event.data.width, event.data.height);
        }
        const metaData = replayer.getMetaData?.();
        const isLiveEvent =
          !metaData || typeof metaData.startTime !== 'number' || Math.abs(metaData.startTime + replayer.getCurrentTime() - event.timestamp) <= 500;
        if (isLiveEvent) {
          scheduleInactiveSkip(event.timestamp);
        }
        if (event.type !== 3 || event.data?.source !== 2) return;
        if (event.data.type !== 7 && event.data.type !== 2) return;
        const { x, y } = event.data;
        if (typeof x !== 'number' || typeof y !== 'number') return;
        if (!isLiveEvent || covered.has(window.ReplayGestures.eventKey(event))) return;
        const wallNow = performance.now();
        const evTs = Number(event.timestamp) || 0;
        if (
          lastTap &&
          Math.abs(evTs - lastTap.evTs) <= 60 &&
          wallNow - lastTap.wallTs <= 300 &&
          Math.abs(x - lastTap.x) <= 4 &&
          Math.abs(y - lastTap.y) <= 4
        ) {
          return;
        }
        lastTap = { evTs, wallTs: wallNow, x, y };
        showTap(x, y);
      });
    }

    // karaoke sync: the logs panel follows the replay clock
    const syncLogs = () => {
      logs.update();
      syncPresses();
      syncGestures();
    };
    window.replayPlayer.addEventListener?.('ui-update-current-time', syncLogs);
    if (replayer?.on) for (const ev of ['start', 'pause', 'resume', 'skip-start', 'skip-end']) replayer.on(ev, syncLogs);
    // hot keys while the player page has focus: Space play/pause, left/right arrow previous/next log line
    // the element itself, also inside the plugin's shadow root (where window listeners see the host element)
    const origin = e => (e.composedPath && e.composedPath()[0]) || e.target;
    const isTyping = t => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    const isSpace = e => e.key === ' ' || e.code === 'Space';
    const onKeyDown = e => {
      if (seq !== routeSeq || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTyping(origin(e))) return;
      if (isSpace(e)) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) {
          window.replayPlayer?.toggle?.();
          setTimeout(syncLogs, 50);
        }
      } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !e.shiftKey) {
        if (logs.step(e.key === 'ArrowRight' ? 1 : -1)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
    };
    // a focused controller button would also "click" on the Space keyup
    const onKeyUp = e => {
      if (isSpace(e) && !isTyping(origin(e))) e.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    try {
      window.focus();
    } catch {
      // focus is best effort
    }
    const onControllerChange = () => {
      setTimeout(() => scheduleInactiveSkip(), 50);
      setTimeout(syncLogs, 50);
    };
    controllerEl?.addEventListener('change', onControllerChange);
    const onResize = () => applyViewport(currentRawW, currentRawH, { force: true });
    window.addEventListener('resize', onResize);
    playerCleanup = () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      logs.cleanup();
      if (skipTimer) {
        clearTimeout(skipTimer);
        skipTimer = null;
      }
      controllerEl?.removeEventListener('change', onControllerChange);
      window.removeEventListener('resize', onResize);
    };
  }

  // the TelemetryKit version that recorded the session
  function sdkCell(m) {
    const label = window.SessionLogs.sdkLabel(m);
    return el('td', { title: label ? `${m.sdkName} ${m.sdkVersion}` : 'This client did not send its TelemetryKit version' }, label || '–');
  }

  // quiet: an auto refresh, which leaves the form alone and swaps the table only once the new page has arrived
  async function list(state, seq, signal, { quiet = false } = {}) {
    if (!quiet) {
      filtersForm.hidden = false;
      syncForm(state);
      status('Loading…');
    }

    const apiParams = new URLSearchParams({
      page: String(state.page),
      pageSize: String(state.pageSize),
    });
    if (state.user) apiParams.set('user', state.user);
    if (state.from) apiParams.set('from', RT.resolveTime(state.from));
    if (state.to) apiParams.set('to', RT.resolveTime(state.to));
    if (state.platform) apiParams.set('platform', state.platform);
    if (state.env) apiParams.set('env', state.env);
    if (state.kept) apiParams.set('kept', '1');

    const data = await getJson(`${API}api/sessions?${apiParams.toString()}`, signal);
    if (seq !== routeSeq || !data) return;

    setSelectOptions(platformSelect, 'All platforms', data.platforms || [], state.platform);
    setSelectOptions(envSelect, 'All environments', data.environments || [], state.env);

    const sessions = data.sessions || [];
    const total = data.total ?? sessions.length;
    status(
      `${total} ${state.kept ? 'kept' : 'recorded'} session${total === 1 ? '' : 's'}${state.user ? ` for user ${state.user}` : ''} (deleted after ${data.retentionDays ?? '?'} days unless kept, up to ${data.maxKeepDays ?? '?'} days)`,
    );

    const head = el('tr', {}, ...['Started', 'Session', 'User', 'App', 'TelemetryKit', 'Platform', 'Env', 'Duration', 'Size', 'Kept'].map(h => el('th', {}, h)));
    let bodyRows;
    if (sessions.length > 0) {
      bodyRows = sessions.map(m =>
        el(
          'tr',
          {},
          el('td', { class: 'num' }, fmtTime(m.firstEventAt || m.createdAt)),
          el('td', { class: 'mono' }, spaLink(buildQuery({ ...state, session: m.sessionId }), m.sessionId)),
          el('td', { class: 'mono' }, spaLink(`?user=${encodeURIComponent(m.userId)}`, m.userId)),
          el('td', {}, `${m.app || ''} ${m.version || ''}`.trim()),
          sdkCell(m),
          el('td', {}, m.platform || ''),
          el('td', {}, m.environment || ''),
          el('td', { class: 'num' }, duration(m)),
          el('td', { class: 'num' }, fmtBytes(m.bytes)),
          el('td', {}, keptLabel(m)),
        ),
      );
    } else if (total > 0 && state.page > data.totalPages) {
      bodyRows = [
        el(
          'tr',
          {},
          el(
            'td',
            { colspan: '10', class: 'empty-cell' },
            `Page ${state.page} is past the end (${data.totalPages} page${data.totalPages === 1 ? '' : 's'}). `,
            spaLink(buildQuery({ ...state, page: data.totalPages }, { includeSession: false }), `Go to page ${data.totalPages}`),
          ),
        ),
      ];
    } else {
      bodyRows = [el('tr', {}, el('td', { colspan: '10', class: 'empty-cell' }, 'No recorded sessions match the current filters.'))];
    }

    $('list').replaceChildren(
      buildPager(state, data),
      el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, head), el('tbody', {}, ...bodyRows))),
      buildPager(state, data),
    );
    scheduleRefresh(state, seq);
  }

  function route() {
    stopAutoRefresh();
    if (activeAbort) activeAbort.abort();
    activeAbort = new AbortController();
    const seq = ++routeSeq;
    const state = readState();
    clearViews();
    const run = state.session ? play(state, seq, activeAbort.signal) : list(state, seq, activeAbort.signal);
    run.catch(err => {
      if (err.name === 'AbortError' || seq !== routeSeq) return;
      status(`Error: ${err.message}`);
    });
  }

  if (host) {
    host.onDestroy(() => {
      stopAutoRefresh();
      document.removeEventListener('visibilitychange', onVisibility);
      if (activeAbort) activeAbort.abort();
      routeSeq += 1;
      clearViews();
    });
  }
  route();
})();
