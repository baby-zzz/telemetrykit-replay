define(['@grafana/data', '@grafana/runtime', '@grafana/ui', 'react'], function (data, runtime, ui, React) {
  'use strict';

  // TelemetryKit Replay app plugin. Grafana reaches the replay server through the plugin's proxy routes (plugin.json):
  //   player  Viewer  the player page, its scripts, the session API and asset files
  //   manage  Admin   brand assets managed from the Assets page
  // Both add the shared secret (secureJsonData.replaySecret, as X-Replay-Grafana-Secret) and the route's role, so the
  // replay server (REPLAY_GRAFANA_SECRET) answers only Grafana. The player is mounted in a shadow root of the app page
  // (Grafana answers its proxy with X-Frame-Options: deny, so no iframe), and its query lives in Grafana's URL.

  var AppPlugin = data.AppPlugin || (data.default && data.default.AppPlugin);
  var RT = runtime.locationService ? runtime : runtime.default || runtime;
  var locationService = RT.locationService;
  var R = React.createElement ? React : React.default;
  var UI = ui && ui.Button ? ui : (ui && ui.default) || {};
  var h = function () {
    return R.createElement.apply(R, arguments);
  };

  var PLUGIN_ID = 'telemetrykit-replay-app';
  var DEFAULT_LOG_SELECTOR = '{source="faro"}';

  function grafanaBase() {
    var sub = RT.config && typeof RT.config.appSubUrl === 'string' ? RT.config.appSubUrl : '';
    return sub.replace(/\/+$/, '');
  }
  function playerBase() {
    return grafanaBase() + '/api/plugin-proxy/' + PLUGIN_ID + '/player/';
  }
  function manageBase() {
    return grafanaBase() + '/api/plugin-proxy/' + PLUGIN_ID + '/manage/';
  }
  function settingsUrl() {
    return grafanaBase() + '/api/plugins/' + PLUGIN_ID + '/settings';
  }
  function configPageUrl(page) {
    return grafanaBase() + '/plugins/' + PLUGIN_ID + '?page=' + page;
  }
  function isObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  }

  // ---- pure helpers (exported for the tests) ----

  // The player page's CSS, for a shadow root: :root -> :host, body -> the wrapper the markup goes in
  function scopeCss(css) {
    return String(css)
      .replace(/:root\b/g, ':host')
      .replace(/(^|[\s,}])body(?=\s*[{,])/g, '$1.tk-replay-body');
  }

  // The replay server URL as saved: http(s), no credentials, query or fragment, no trailing slash; null when unusable
  function cleanReplayUrl(value) {
    var s = String(value || '').trim();
    if (!s) return null;
    var u;
    try {
      u = new URL(s);
    } catch (e) {
      return null;
    }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash) return null;
    return (u.origin + u.pathname).replace(/\/+$/, '');
  }

  function cleanLogSelector(value) {
    var s = String(value || '').trim();
    if (!s) return DEFAULT_LOG_SELECTOR;
    return s.length <= 200 && /^\{[^{}\n\r`]*\}$/.test(s) ? s : null;
  }

  // The body of POST /api/plugins/<id>/settings: the other jsonData fields kept, the secret only when it was changed
  function settingsBody(meta, form) {
    var jsonData = {};
    var prev = isObject(meta.jsonData) ? meta.jsonData : {};
    Object.keys(prev).forEach(function (k) {
      jsonData[k] = prev[k];
    });
    jsonData.replayUrl = form.replayUrl;
    if (form.lokiUid) jsonData.lokiUid = form.lokiUid;
    else delete jsonData.lokiUid;
    jsonData.logSelector = form.logSelector;
    var body = { enabled: true, pinned: meta.pinned !== false, jsonData: jsonData };
    if (form.secretChanged) body.secureJsonData = { replaySecret: form.secret };
    return body;
  }

  // What the connection test found: { severity, title, text }
  function connectionResult(status, body) {
    if (status === 200 && isObject(body) && body.grafanaSecret === 'verified') {
      return { severity: 'success', title: 'Connected. The replay server checks the shared secret.' };
    }
    if (status === 200 && isObject(body) && body.grafanaSecret === 'off') {
      return {
        severity: 'warning',
        title: 'Connected, but the replay server does not check a secret.',
        text: 'Anyone who can reach the replay server can read the sessions, and assets cannot be managed here. Set REPLAY_GRAFANA_SECRET on the replay server to the shared secret saved here.',
      };
    }
    if (status === 401) return { severity: 'error', title: 'The replay server refused the shared secret.', text: 'Save the same value as REPLAY_GRAFANA_SECRET on the replay server.' };
    if (status === 404) return { severity: 'error', title: 'This server does not look like a TelemetryKit Replay server (or it is older than 0.3.0).' };
    if (status === 502 || status === 503 || status === 504 || status === 0) {
      return { severity: 'error', title: 'Grafana could not reach the replay server.', text: 'Check the URL from the Grafana server’s point of view (for example http://127.0.0.1:12350 when both run on one host).' };
    }
    return { severity: 'error', title: 'Unexpected answer from the replay server (HTTP ' + status + ').' };
  }

  // How an entry stands: saved in Grafana, a default of the replay server, or both
  function entryRows(defaults, overrides) {
    var keys = {};
    Object.keys(defaults || {}).forEach(function (k) {
      keys[k] = true;
    });
    Object.keys(overrides || {}).forEach(function (k) {
      keys[k] = true;
    });
    return Object.keys(keys)
      .sort()
      .map(function (key) {
        var inDefaults = Object.prototype.hasOwnProperty.call(defaults || {}, key);
        var inOverrides = Object.prototype.hasOwnProperty.call(overrides || {}, key);
        return { key: key, source: inOverrides ? (inDefaults ? 'replaces' : 'grafana') : 'server', entry: inOverrides ? overrides[key] : defaults[key], fallback: inDefaults ? defaults[key] : null };
      });
  }

  // A file name the replay server accepts, from an uploaded file's name (null for another type)
  function sanitizeFileName(name) {
    var m = /^(.*)\.(svg|png|webp)$/i.exec(String(name || ''));
    if (!m) return null;
    var base = m[1].replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[.-]+/, '') || 'asset';
    return base.slice(0, 80) + '.' + m[2].toLowerCase();
  }

  // ---- small UI pieces (Grafana's components when present) ----

  function Btn(props, label) {
    if (UI.Button) return h(UI.Button, props, label);
    var p = {};
    Object.keys(props).forEach(function (k) {
      if (k !== 'variant' && k !== 'size' && k !== 'icon' && k !== 'fill') p[k] = props[k];
    });
    return h('button', p, label);
  }
  function Note(severity, title, children) {
    if (UI.Alert) return h(UI.Alert, { severity: severity, title: title }, children || null);
    return h('div', { role: 'status', style: { margin: '8px 0', padding: '8px 12px', border: '1px solid currentColor', borderRadius: 4 } }, h('strong', null, title), children ? h('div', null, children) : null);
  }
  function TextInput(props) {
    if (UI.Input) return h(UI.Input, props);
    return h('input', Object.assign({ style: { width: '100%', padding: 6 } }, props));
  }
  function Field(label, description, child) {
    if (UI.Field) return h(UI.Field, { label: label, description: description }, child);
    return h('label', { style: { display: 'block', margin: '12px 0' } }, h('div', { style: { fontWeight: 500 } }, label), description ? h('div', { style: { opacity: 0.7, fontSize: 12 } }, description) : null, child);
  }
  var mono = { fontFamily: 'monospace', fontSize: 12 };
  var cell = { padding: '6px 8px', borderBottom: '1px solid rgba(128,128,128,0.3)', verticalAlign: 'top', textAlign: 'left' };
  var tableStyle = { borderCollapse: 'collapse', width: '100%', maxWidth: 1100 };
  var areaStyle = Object.assign({ width: '100%', minWidth: 300, background: 'transparent', color: 'inherit', border: '1px solid rgba(128,128,128,0.5)', borderRadius: 2, padding: 6 }, mono);

  function errorText(res, body) {
    return 'HTTP ' + res.status + (isObject(body) && body.error ? ': ' + body.error : isObject(body) && body.message ? ': ' + body.message : '');
  }
  function request(method, url, body, type) {
    var opts = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) {
      opts.body = body;
      if (type) opts.headers['Content-Type'] = type;
    }
    return fetch(url, opts).then(function (res) {
      return res
        .json()
        .catch(function () {
          return null;
        })
        .then(function (json) {
          return { res: res, body: json };
        });
    });
  }

  // ---- the app page: the player ----

  var scripts = {};
  function scriptText(url) {
    if (!scripts[url]) {
      scripts[url] = fetch(url, { credentials: 'same-origin' }).then(function (res) {
        if (!res.ok) throw Object.assign(new Error(url + ': HTTP ' + res.status), { status: res.status });
        return res.text();
      });
      scripts[url].catch(function () {
        delete scripts[url];
      });
    }
    return scripts[url];
  }
  // rrweb-player is a UMD bundle: run it with a CommonJS module object, so it never meets Grafana's AMD loader
  function loadRrwebPlayer(base) {
    if (window.rrwebPlayer) return Promise.resolve();
    return scriptText(base + 'assets/rrweb-player.js').then(function (code) {
      var mod = { exports: {} };
      new Function('module', 'exports', 'define', code)(mod, mod.exports, undefined); // eslint-disable-line no-new-func
      window.rrwebPlayer = mod.exports;
    });
  }
  function loadSessionLogs(base) {
    if (window.SessionLogs) return Promise.resolve();
    return scriptText(base + 'session-logs.js').then(function (code) {
      new Function(code)(); // eslint-disable-line no-new-func
    });
  }

  function currentSearch() {
    var loc = locationService && locationService.getLocation ? locationService.getLocation() : window.location;
    return (loc && loc.search) || '';
  }

  function PlayerMount() {
    var hostRef = R.useRef(null);
    var errState = R.useState(null);
    var error = errState[0];
    var setError = errState[1];

    R.useEffect(function () {
      var el = hostRef.current;
      var destroyed = false;
      var destroyers = [];
      var listeners = [];
      var lastSearch = currentSearch();
      var base = playerBase();
      var shadow = el.shadowRoot || el.attachShadow({ mode: 'open' });

      var unlisten = null;
      var hist = locationService && locationService.getHistory && locationService.getHistory();
      if (hist && hist.listen) {
        unlisten = hist.listen(function (loc) {
          var search = ((loc && loc.location ? loc.location : loc) || {}).search || '';
          if (search === lastSearch) return;
          lastSearch = search;
          listeners.forEach(function (fn) {
            fn();
          });
        });
      }

      // index.html, not the bare base: Grafana's route pattern player/* needs something after the slash
      Promise.all([scriptText(base + 'index.html'), loadRrwebPlayer(base), loadSessionLogs(base), scriptText(base + 'player.js')])
        .then(function (results) {
          if (destroyed) return;
          var doc = new DOMParser().parseFromString(results[0], 'text/html');
          var css = Array.prototype.map
            .call(doc.querySelectorAll('style'), function (s) {
              return s.textContent;
            })
            .join('\n');
          Array.prototype.forEach.call(doc.body.querySelectorAll('script'), function (s) {
            s.remove();
          });
          shadow.replaceChildren();
          var link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = base + 'assets/rrweb-player.css';
          var style = document.createElement('style');
          style.textContent = scopeCss(css) + '\n.tk-replay-body { min-height: 100%; }';
          var wrap = document.createElement('div');
          wrap.className = 'tk-replay-body';
          Array.prototype.slice.call(doc.body.childNodes).forEach(function (n) {
            wrap.appendChild(document.importNode(n, true));
          });
          shadow.append(link, style, wrap);
          window.TelemetryKitReplayHost = {
            root: shadow,
            apiBase: base,
            grafanaBase: grafanaBase(),
            search: currentSearch,
            navigate: function (search) {
              lastSearch = search || '';
              if (locationService) locationService.push({ pathname: locationService.getLocation().pathname, search: lastSearch });
              else window.history.pushState(null, '', window.location.pathname + lastSearch);
            },
            onLocation: function (fn) {
              listeners.push(fn);
            },
            onDestroy: function (fn) {
              destroyers.push(fn);
            },
          };
          try {
            new Function(results[3])(); // eslint-disable-line no-new-func
          } finally {
            delete window.TelemetryKitReplayHost;
          }
        })
        .catch(function (e) {
          if (!destroyed) setError(e);
        });

      return function () {
        destroyed = true;
        destroyers.forEach(function (fn) {
          try {
            fn();
          } catch (e) {
            // teardown is best effort
          }
        });
        if (unlisten) unlisten();
        shadow.replaceChildren();
      };
    }, []);

    if (error) {
      if (error.status === 401) return h('div', { style: { padding: 16 } }, Note('error', 'The replay server refused Grafana’s shared secret.', 'Check the shared secret on the plugin’s Configuration page.'));
      var r = connectionResult(error.status || 0, null);
      return h('div', { style: { padding: 16 } }, Note('error', 'The player could not load: ' + (error.status ? r.title : error.message), r.text || null));
    }
    return h('div', { ref: hostRef, style: { minHeight: 'calc(100vh - 56px)' } });
  }

  // Grafana shows its header and menu only once a page has rendered its page component: without PluginPage they were
  // missing when the player's address was opened directly (they stayed when coming from another Grafana page). Custom: no
  // title, padding or tabs around the player.
  function ReplayPage(props) {
    var PluginPage = RT.PluginPage;
    var content = h(ReplayContent, props);
    if (!PluginPage) return content;
    return h(PluginPage, { layout: ((data.PageLayoutType || (data.default && data.default.PageLayoutType)) || {}).Custom }, content);
  }

  function ReplayContent(props) {
    var meta = (props && props.meta) || {};
    var jsonData = isObject(meta.jsonData) ? meta.jsonData : {};
    if (!jsonData.replayUrl) {
      return h(
        'div',
        { style: { padding: 16, maxWidth: 800 } },
        Note('info', 'TelemetryKit Replay is not connected to a replay server yet.', h('span', null, 'An organization admin sets the replay server’s URL and shared secret on the ', h('a', { href: configPageUrl('configuration') }, 'Configuration page'), '.')),
      );
    }
    return h(PlayerMount);
  }

  // ---- configuration page "Configuration": where the replay server and the logs are ----

  function ConfigurationPage(props) {
    var meta = (props.plugin && props.plugin.meta) || {};
    var jd = isObject(meta.jsonData) ? meta.jsonData : {};
    var secretSet = Boolean(meta.secureJsonFields && meta.secureJsonFields.replaySecret);
    var formState = R.useState({ replayUrl: jd.replayUrl || '', lokiUid: jd.lokiUid || '', logSelector: jd.logSelector || DEFAULT_LOG_SELECTOR, secret: '', secretChanged: !secretSet });
    var form = formState[0];
    var setForm = formState[1];
    var msgState = R.useState(null);
    var msg = msgState[0];
    var setMsg = msgState[1];
    var busyState = R.useState(false);
    var busy = busyState[0];
    var setBusy = busyState[1];

    function set(patch) {
      setForm(function (prev) {
        return Object.assign({}, prev, patch);
      });
    }
    var url = cleanReplayUrl(form.replayUrl);
    var selector = cleanLogSelector(form.logSelector);
    var problems = [];
    if (!url) problems.push('The replay server URL must be an http or https URL.');
    if (!selector) problems.push('The log selector must be a LogQL stream selector like {source="faro"}.');
    if (form.secretChanged && form.secret.length < 16) problems.push('The shared secret must be at least 16 characters (use a random one).');

    function test() {
      setBusy(true);
      return request('GET', playerBase() + 'api/connection')
        .then(function (r) {
          setMsg(connectionResult(r.res.status, r.body));
        })
        .catch(function () {
          setMsg(connectionResult(0, null));
        })
        .then(function () {
          setBusy(false);
        });
    }

    function save() {
      if (problems.length) return;
      var body = settingsBody(meta, { replayUrl: url, lokiUid: form.lokiUid, logSelector: selector, secret: form.secret, secretChanged: form.secretChanged });
      setBusy(true);
      request('POST', settingsUrl(), JSON.stringify(body), 'application/json')
        .then(function (r) {
          if (!r.res.ok) throw new Error(errorText(r.res, r.body));
          meta.jsonData = body.jsonData;
          meta.enabled = true;
          if (form.secretChanged) {
            meta.secureJsonFields = Object.assign({}, meta.secureJsonFields, { replaySecret: true });
            set({ secret: '', secretChanged: false });
          }
          setMsg({ severity: 'success', title: 'Saved. Testing the connection…' });
          // Grafana may take a moment to use new settings for its proxy routes
          return new Promise(function (resolve) {
            setTimeout(resolve, 1500);
          }).then(test);
        })
        .catch(function (e) {
          setMsg({ severity: 'error', title: 'Saving failed', text: String(e && e.message) });
          setBusy(false);
        });
    }

    var picker = RT.DataSourcePicker
      ? h(RT.DataSourcePicker, {
          current: form.lokiUid || null,
          noDefault: true,
          filter: function (ds) {
            return ds.type === 'loki';
          },
          onChange: function (ds) {
            set({ lokiUid: ds && ds.uid ? ds.uid : '' });
          },
        })
      : h(TextInput, { value: form.lokiUid, placeholder: 'loki', onChange: function (e) {
          set({ lokiUid: e.target.value.trim() });
        } });

    return h(
      'div',
      { style: { maxWidth: 720 } },
      msg ? Note(msg.severity, msg.title, msg.text || null) : null,
      Field(
        'Replay server URL',
        'Where the Grafana server reaches the TelemetryKit Replay server, e.g. http://127.0.0.1:12350. Viewers never call it directly: Grafana proxies the player and checks who may see it.',
        h(TextInput, { value: form.replayUrl, placeholder: 'http://127.0.0.1:12350', 'aria-label': 'Replay server URL', onChange: function (e) {
          set({ replayUrl: e.target.value });
        } }),
      ),
      Field(
        'Shared secret',
        'The same value as REPLAY_GRAFANA_SECRET on the replay server. Grafana stores it encrypted and sends it only to the replay server.',
        form.secretChanged
          ? h(TextInput, { type: 'password', value: form.secret, autoComplete: 'new-password', 'aria-label': 'Shared secret', onChange: function (e) {
              set({ secret: e.target.value });
            } })
          : h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } }, h('span', null, 'Configured'), Btn({ variant: 'secondary', size: 'sm', onClick: function () {
              set({ secretChanged: true, secret: '' });
            } }, 'Reset')),
      ),
      Field('Loki data source', 'Where the apps’ Faro logs are, for the logs panel beside the replay. Viewers need access to it.', picker),
      Field(
        'Faro log selector',
        'The LogQL stream selector of the Faro log lines in that data source.',
        h(TextInput, { value: form.logSelector, 'aria-label': 'Faro log selector', style: mono, onChange: function (e) {
          set({ logSelector: e.target.value });
        } }),
      ),
      problems.length ? h('ul', { style: { color: '#e02f44', paddingLeft: 18 } }, problems.map(function (p) {
        return h('li', { key: p }, p);
      })) : null,
      h(
        'div',
        { style: { display: 'flex', gap: 8, margin: '16px 0' } },
        Btn({ variant: 'primary', disabled: busy || problems.length > 0, onClick: save }, busy ? 'Working…' : 'Save and test'),
        Btn({ variant: 'secondary', disabled: busy || !jd.replayUrl, onClick: test }, 'Test connection'),
      ),
      h(
        'p',
        { style: { opacity: 0.8, fontSize: 12 } },
        'Grafana provisioning can set these too: jsonData.replayUrl, jsonData.lokiUid, jsonData.logSelector and secureJsonData.replaySecret. Brand assets are kept on the replay server (Assets page), so provisioning never overwrites them.',
      ),
    );
  }

  // ---- configuration page "Assets": brand assets on the replay server ----

  function Preview(props) {
    var entry = props.entry;
    if (!isObject(entry)) return null;
    var themes = [['', entry]];
    ['light', 'dark'].forEach(function (t) {
      if (isObject(entry[t])) themes.push([t, Object.assign({}, entry, entry[t])]);
    });
    return h(
      'div',
      { style: { display: 'flex', gap: 8 } },
      themes.map(function (pair) {
        var e = pair[1];
        var style = { width: 40, height: 40, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, overflow: 'hidden', border: '1px dashed rgba(128,128,128,0.5)' };
        if (typeof e.background === 'string') style.background = e.background;
        if (typeof e.color === 'string') style.color = e.color;
        if (typeof e.border === 'string') style.border = e.border;
        if (typeof e.borderRadius === 'string') style.borderRadius = e.borderRadius;
        var img =
          typeof e.file === 'string' && /^[A-Za-z0-9._-]+\.(svg|png|webp)$/.test(e.file)
            ? h('img', { src: playerBase() + 'static-assets/' + encodeURIComponent(e.file) + '?r=' + props.rev, alt: '', style: { width: '100%', height: '100%', objectFit: e.fit || 'contain' } })
            : null;
        // a CDN url is named, not loaded: the preview never makes the admin's browser contact a third-party host
        var cdn = !img && typeof e.url === 'string' && /^https:\/\/([A-Za-z0-9.-]+)/.exec(e.url);
        var label = cdn ? cdn[1] : typeof e.icon === 'string' ? e.icon : '';
        return h('div', { key: pair[0] || 'base', style: { textAlign: 'center', fontSize: 10 } }, h('div', { style: style, title: cdn ? e.url : undefined }, img || label), pair[0] || 'default');
      }),
    );
  }

  var SOURCE_LABEL = { grafana: 'Saved here', replaces: 'Saved here (replaces the server default)', server: 'Replay server default', new: 'New' };

  function AssetsPage() {
    var st = R.useState({ loading: true, error: null, defaults: {}, overrides: {}, files: [], limits: null });
    var state = st[0];
    var setState = st[1];
    var draftsState = R.useState({});
    var drafts = draftsState[0];
    var setDrafts = draftsState[1];
    var msgState = R.useState(null);
    var msg = msgState[0];
    var setMsg = msgState[1];
    var busyState = R.useState(false);
    var busy = busyState[0];
    var setBusy = busyState[1];
    var newKeyState = R.useState('');
    var newKey = newKeyState[0];
    var setNewKey = newKeyState[1];
    var revState = R.useState(Date.now());
    var rev = revState[0];
    var setRev = revState[1];

    function setDraft(key, value) {
      setDrafts(function (prev) {
        var next = Object.assign({}, prev);
        if (value === null) delete next[key];
        else next[key] = value;
        return next;
      });
    }

    function load() {
      return request('GET', manageBase() + 'assets')
        .then(function (r) {
          if (r.res.status === 404) throw new Error('Managing assets needs REPLAY_GRAFANA_SECRET on the replay server, the same shared secret on the Configuration page, and TelemetryKit Replay 0.3.0 or later.');
          if (r.res.status === 401) throw new Error('The replay server refused Grafana’s shared secret. Check it on the Configuration page.');
          if (r.res.status === 403) throw new Error('Only organization admins manage assets.');
          if (r.res.status >= 500) throw new Error('Grafana could not reach the replay server (HTTP ' + r.res.status + '). Check the Configuration page.');
          if (!r.res.ok || !isObject(r.body)) throw new Error(errorText(r.res, r.body));
          setState({ loading: false, error: null, defaults: r.body.defaults || {}, overrides: r.body.overrides || {}, files: r.body.files || [], limits: r.body.limits || null });
          setRev(Date.now());
        })
        .catch(function (e) {
          setState(function (prev) {
            return Object.assign({}, prev, { loading: false, error: e.message });
          });
        });
    }
    R.useEffect(function () {
      load();
    }, []);

    function run(promise, done) {
      setBusy(true);
      return promise
        .then(function (r) {
          if (r && r.res && !r.res.ok) throw new Error(errorText(r.res, r.body));
          if (done) setMsg({ severity: 'success', title: done });
          return load();
        })
        .catch(function (e) {
          setMsg({ severity: 'error', title: 'That did not work', text: e.message });
        })
        .then(function () {
          setBusy(false);
        });
    }

    function upload(list) {
      var picked = Array.prototype.slice.call(list || []);
      if (!picked.length) return;
      var errors = [];
      var chain = Promise.resolve();
      picked.forEach(function (file) {
        chain = chain.then(function () {
          var name = sanitizeFileName(file.name);
          if (!name) {
            errors.push(file.name + ': only SVG, PNG and WebP files');
            return null;
          }
          return request('PUT', manageBase() + 'assets/files/' + encodeURIComponent(name), file, file.type || 'application/octet-stream').then(function (r) {
            if (!r.res.ok) errors.push(file.name + ': ' + errorText(r.res, r.body));
          });
        });
      });
      setBusy(true);
      chain
        .catch(function (e) {
          errors.push(String(e && e.message));
        })
        .then(function () {
          setMsg(errors.length ? { severity: 'error', title: 'Some files were not uploaded', text: errors.join('\n') } : { severity: 'success', title: 'Uploaded. The player uses them from the next session it opens.' });
          return load();
        })
        .then(function () {
          setBusy(false);
        });
    }

    function saveEntry(key) {
      var entry;
      try {
        entry = JSON.parse(drafts[key]);
      } catch (e) {
        setMsg({ severity: 'error', title: key + ': not valid JSON', text: e.message });
        return;
      }
      run(
        request('PUT', manageBase() + 'assets/entries/' + encodeURIComponent(key), JSON.stringify(entry), 'application/json').then(function (r) {
          if (r.res.status === 400) {
            throw new Error(key + ': ' + (r.body && r.body.error === 'unknown file' ? 'that file is not uploaded and the replay server has none of that name' : 'the replay server refused the entry (check the field names and values)'));
          }
          if (r.res.ok) setDraft(key, null);
          return r;
        }),
        key + ' saved. The player uses it from the next session it opens.',
      );
    }

    function download() {
      var merged = Object.assign({}, state.defaults, state.overrides);
      var url = URL.createObjectURL(new Blob([JSON.stringify(merged, null, 2) + '\n'], { type: 'application/json' }));
      var a = document.createElement('a');
      a.href = url;
      a.download = 'assets.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () {
        URL.revokeObjectURL(url);
      }, 1000);
    }

    if (state.loading) return h('p', null, 'Loading…');
    if (state.error) return Note('warning', 'Assets are not available', state.error);

    var rows = entryRows(state.defaults, state.overrides);
    Object.keys(drafts).forEach(function (key) {
      if (
        !rows.some(function (r) {
          return r.key === key;
        })
      ) {
        rows.push({ key: key, source: 'new', entry: null, fallback: null });
      }
    });
    var limits = state.limits || {};
    var used = state.files
      .filter(function (f) {
        return f.source === 'grafana';
      })
      .reduce(function (n, f) {
        return n + f.size;
      }, 0);

    function fileRow(f) {
      return h(
        'tr',
        { key: f.name + f.source },
        h('td', { style: cell }, h('img', { src: playerBase() + 'static-assets/' + encodeURIComponent(f.name) + '?r=' + rev, alt: f.name, style: { width: 48, height: 48, objectFit: 'contain', background: 'repeating-conic-gradient(#8884 0 25%, transparent 0 50%) 0 / 12px 12px' } })),
        h('td', { style: Object.assign({}, cell, mono) }, f.name),
        h('td', { style: cell }, Math.max(1, Math.round(f.size / 1024)) + ' KB'),
        h('td', { style: cell }, f.source === 'grafana' ? 'Uploaded here' : 'Replay server default'),
        h(
          'td',
          { style: cell },
          f.source === 'grafana'
            ? Btn({ variant: 'destructive', size: 'sm', fill: 'text', disabled: busy, onClick: function () {
                run(request('DELETE', manageBase() + 'assets/files/' + encodeURIComponent(f.name)), f.name + ' removed.');
              } }, 'Remove')
            : null,
        ),
      );
    }

    function entryRow(row) {
      var editing = Object.prototype.hasOwnProperty.call(drafts, row.key);
      var previewEntry = row.entry;
      if (editing) {
        try {
          previewEntry = JSON.parse(drafts[row.key]);
        } catch (e) {
          previewEntry = null;
        }
      }
      var actions = editing
        ? [
            Btn({ key: 'save', variant: 'primary', size: 'sm', disabled: busy, onClick: function () {
              saveEntry(row.key);
            } }, 'Save'),
            Btn({ key: 'cancel', variant: 'secondary', size: 'sm', fill: 'text', disabled: busy, onClick: function () {
              setDraft(row.key, null);
            } }, 'Cancel'),
          ]
        : [
            Btn({ key: 'edit', variant: 'secondary', size: 'sm', disabled: busy, onClick: function () {
              setDraft(row.key, JSON.stringify(row.entry, null, 2));
            } }, row.source === 'server' ? 'Override' : 'Edit'),
            row.source !== 'server'
              ? Btn({ key: 'remove', variant: 'destructive', size: 'sm', fill: 'text', disabled: busy, onClick: function () {
                  run(request('DELETE', manageBase() + 'assets/entries/' + encodeURIComponent(row.key)), row.source === 'replaces' ? row.key + ' removed: the server default applies again.' : row.key + ' removed.');
                } }, 'Remove')
              : null,
          ];
      return h(
        'tr',
        { key: row.key },
        h('td', { style: Object.assign({ width: 220 }, cell) }, h('div', { style: mono }, row.key), h('div', { style: { fontSize: 11, opacity: 0.75, margin: '4px 0 8px' } }, SOURCE_LABEL[row.source]), h(Preview, { entry: previewEntry, rev: rev })),
        h(
          'td',
          { style: cell },
          editing
            ? h('textarea', { value: drafts[row.key], rows: Math.min(12, drafts[row.key].split('\n').length + 1), spellCheck: false, 'aria-label': 'Entry ' + row.key, style: areaStyle, onChange: function (e) {
                setDraft(row.key, e.target.value);
              } })
            : h('pre', { style: Object.assign({ margin: 0, whiteSpace: 'pre-wrap' }, mono) }, JSON.stringify(row.entry, null, 2)),
        ),
        h('td', { style: Object.assign({ whiteSpace: 'nowrap' }, cell) }, h('div', { style: { display: 'flex', gap: 4 } }, actions)),
      );
    }

    return h(
      'div',
      { style: { maxWidth: 1100 } },
      h(
        'p',
        null,
        'Brand assets the player draws in place of the parts the apps leave out of a recording (logos, icon buttons, colours). They are stored on the replay server. What you save here replaces the replay server’s defaults (REPLAY_ASSETS_DIR) of the same key or file name, and removing it brings the default back.',
      ),
      msg ? Note(msg.severity, msg.title, msg.text ? h('pre', { style: Object.assign({ whiteSpace: 'pre-wrap', margin: 0 }, mono) }, msg.text) : null) : null,
      h('h3', { style: { margin: '24px 0 8px' } }, 'Files'),
      h(
        'p',
        null,
        'SVG, PNG or WebP' +
          (limits.maxFileBytes ? ', at most ' + Math.round(limits.maxFileBytes / 1024) + ' KB each' : '') +
          (limits.maxBytes ? ' and ' + Math.round(limits.maxBytes / 1024 / 1024) + ' MB in all (' + Math.round(used / 1024) + ' KB used)' : '') +
          '. An entry uses one with "file": "<name>".',
      ),
      h('input', { type: 'file', multiple: true, disabled: busy, accept: '.svg,.png,.webp,image/svg+xml,image/png,image/webp', 'aria-label': 'Upload asset files', style: { display: 'block', margin: '8px 0' }, onChange: function (e) {
        upload(e.target.files);
        e.target.value = '';
      } }),
      state.files.length ? h('table', { style: tableStyle }, h('tbody', null, state.files.map(fileRow))) : h('p', { style: { opacity: 0.7 } }, 'No files yet.'),
      h('h3', { style: { margin: '24px 0 8px' } }, 'Entries'),
      h(
        'p',
        null,
        'Each key is the data-tk-asset or data-tk-id of an element in the app. Fields: file and fit (contain, cover, fill, scale-down, none), icon, background, color, border, borderRadius, motion (bounce). Instead of a file, url names an https address (a CDN); "{ext}" in it stands for the extension of the recorded resource it replaces (fonts in the recording\'s CSS, looked up by file name without the build hash). classes (a list of CSS class names) also matches blocked elements with one of those classes, or whose parent has one. "light" and "dark" change the icon and styles for recordings in that theme.',
      ),
      rows.length ? h('table', { style: tableStyle }, h('tbody', null, rows.map(entryRow))) : h('p', { style: { opacity: 0.7 } }, 'No entries yet.'),
      h(
        'div',
        { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '8px 0' } },
        h('div', { style: { width: 280 } }, h(TextInput, { value: newKey, placeholder: 'new key, e.g. brand-logo', 'aria-label': 'New entry key', onChange: function (e) {
          setNewKey(e.target.value.trim());
        } })),
        Btn({ variant: 'secondary', disabled: busy || !/^[A-Za-z0-9._-]{1,64}$/.test(newKey) || rows.some(function (r) {
          return r.key === newKey;
        }), onClick: function () {
          setDraft(newKey, '{\n  "icon": "add"\n}');
          setNewKey('');
        } }, 'Add entry'),
      ),
      h('div', { style: { margin: '24px 0' } }, Btn({ variant: 'secondary', disabled: busy, onClick: download }, 'Download assets.json'), h('span', { style: { marginLeft: 8, fontSize: 12, opacity: 0.8 } }, 'The entries in use (defaults and saved here), for REPLAY_ASSETS_DIR.')),
    );
  }

  var plugin = new AppPlugin().setRootPage(ReplayPage);
  if (plugin.addConfigPage) {
    plugin.addConfigPage({ title: 'Configuration', icon: 'cog', id: 'configuration', body: ConfigurationPage });
    plugin.addConfigPage({ title: 'Assets', icon: 'palette', id: 'assets', body: AssetsPage });
  }
  return {
    plugin: plugin,
    // pure helpers, for the tests
    helpers: {
      scopeCss: scopeCss,
      cleanReplayUrl: cleanReplayUrl,
      cleanLogSelector: cleanLogSelector,
      settingsBody: settingsBody,
      connectionResult: connectionResult,
      entryRows: entryRows,
      sanitizeFileName: sanitizeFileName,
    },
  };
});
