define(['@grafana/data', '@grafana/runtime', '@grafana/ui', 'react'], function (data, runtime, ui, React) {
  'use strict';

  var AppPlugin = data.AppPlugin || (data.default && data.default.AppPlugin);
  var locationService = runtime.locationService || (runtime.default && runtime.default.locationService);
  var R = React.createElement ? React : React.default;
  var UI = ui && ui.Button ? ui : (ui && ui.default) || {};
  var MESSAGE_TYPE = 'telemetrykit-replay:navigate';

  // Only a query string ("" or "?..."), never a path: the player can change filters and the session, nothing else.
  function cleanSearch(search) {
    if (typeof search !== 'string' || search.length > 2048) return null;
    if (search === '' || search === '?') return '';
    return search.charAt(0) === '?' ? search : null;
  }

  function buildReplaySrc(props) {
    if (typeof window !== 'undefined' && window.location && window.location.search) {
      return '/replay/' + window.location.search;
    }
    var query = props && props.query;
    if (query && typeof query === 'object') {
      var params = new URLSearchParams();
      Object.keys(query).forEach(function (key) {
        var val = query[key];
        if (val === undefined || val === null || val === '') return;
        if (Array.isArray(val)) {
          val.forEach(function (item) {
            if (item !== undefined && item !== null && item !== '') params.append(key, String(item));
          });
        } else {
          params.set(key, String(val));
        }
      });
      var qs = params.toString();
      if (qs) return '/replay/?' + qs;
    }
    return '/replay/';
  }

  // The player runs in a same-origin iframe. Its navigation (session list <-> session, filters, pages) is mirrored into
  // Grafana's URL, so a refresh, a copied link or Back/Forward return to the same view. A Grafana URL change that did not
  // come from the player (Back/Forward, a pasted link) points the iframe at it.
  function ReplayPage(props) {
    var srcState = R.useState(function () {
      return buildReplaySrc(props);
    });
    var src = srcState[0];
    var setSrc = srcState[1];
    var frameRef = R.useRef(null);
    var lastSearch = R.useRef(window.location.search || '');

    R.useEffect(function () {
      function onMessage(e) {
        var frame = frameRef.current;
        if (e.origin !== window.location.origin || !frame || e.source !== frame.contentWindow) return;
        var msg = e.data;
        if (!msg || msg.type !== MESSAGE_TYPE) return;
        var search = cleanSearch(msg.search);
        if (search === null || search === (window.location.search || '')) return;
        lastSearch.current = search;
        if (locationService) {
          locationService.push({ pathname: locationService.getLocation().pathname, search: search });
        } else {
          window.history.pushState(null, '', window.location.pathname + search);
        }
      }
      window.addEventListener('message', onMessage);

      function onLocation(search) {
        search = search || '';
        if (search === lastSearch.current) return;
        lastSearch.current = search;
        // location.replace adds no history entry (changing src would, and that drops the Forward entries)
        var win = frameRef.current && frameRef.current.contentWindow;
        if (win) win.location.replace('/replay/' + search);
        else setSrc('/replay/' + search);
      }
      var unlisten = null;
      var history = locationService && locationService.getHistory && locationService.getHistory();
      if (history && history.listen) {
        unlisten = history.listen(function (loc) {
          onLocation((loc && loc.location ? loc.location : loc).search);
        });
      } else {
        var onPop = function () {
          onLocation(window.location.search);
        };
        window.addEventListener('popstate', onPop);
        unlisten = function () {
          window.removeEventListener('popstate', onPop);
        };
      }
      return function () {
        window.removeEventListener('message', onMessage);
        if (unlisten) unlisten();
      };
    }, []);

    return R.createElement('iframe', {
      ref: frameRef,
      src: src,
      title: 'TelemetryKit Replay',
      style: {
        width: '100%',
        height: '100%',
        minHeight: 'calc(100vh - 56px)',
        flex: '1 1 auto',
        border: '0',
        display: 'block',
      },
    });
  }

  // ---- Configuration page "Assets": brand assets of the player, saved in the plugin's settings (jsonData) ----
  // jsonData = { assets: { <key>: entry }, files: { <name>.svg|png|webp: data URI } }. The player (public/asset-config.js)
  // merges them over the replay server's manifest: a key or file name saved here replaces the server's. The player
  // validates every value again; the checks here only explain mistakes before saving.

  var PLUGIN_ID = 'telemetrykit-replay-app';
  var SETTINGS_URL = '/api/plugins/' + PLUGIN_ID + '/settings';
  var FILE_TYPES = { svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp' };
  var FILE_RE = /^[A-Za-z0-9._-]+\.(svg|png|webp)$/;
  var KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
  var MAX_FILE_BYTES = 256 * 1024;
  var MAX_TOTAL_BYTES = 2 * 1024 * 1024;
  var MAX_FILES = 50;
  var MAX_ENTRIES = 200;
  var ENTRY_FIELDS = ['file', 'fit', 'icon', 'background', 'color', 'border', 'borderRadius', 'light', 'dark'];
  var THEME_FIELDS = ['icon', 'background', 'color', 'border', 'borderRadius'];
  var FITS = ['contain', 'cover', 'fill', 'scale-down', 'none'];

  function isObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  }
  function validKey(key) {
    return typeof key === 'string' && KEY_RE.test(key) && key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
  }
  function validFileName(name) {
    return typeof name === 'string' && FILE_RE.test(name) && name.indexOf('..') === -1 && name.charAt(0) !== '.';
  }

  // A file name the player accepts, from an uploaded file's name (null for another type)
  function sanitizeFileName(name) {
    var m = /^(.*)\.(svg|png|webp)$/i.exec(String(name || ''));
    if (!m) return null;
    var base = m[1].replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[.-]+/, '') || 'asset';
    return base.slice(0, 80) + '.' + m[2].toLowerCase();
  }

  // The data URI with the type its file name says (the bytes are kept), and its decoded size; null when unusable
  function normalizeDataUri(name, uri) {
    if (!validFileName(name) || typeof uri !== 'string') return null;
    var comma = uri.indexOf(',');
    if (uri.slice(0, 5) !== 'data:' || comma < 0 || uri.slice(0, comma).indexOf(';base64') === -1) return null;
    var b64 = uri.slice(comma + 1);
    if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
    var size = (b64.length / 4) * 3 - (b64.slice(-2) === '==' ? 2 : b64.slice(-1) === '=' ? 1 : 0);
    var type = FILE_TYPES[name.slice(name.lastIndexOf('.') + 1)];
    return { uri: 'data:' + type + ';base64,' + b64, size: size };
  }

  function filesBytes(files) {
    return Object.keys(files).reduce(function (sum, name) {
      var n = normalizeDataUri(name, files[name]);
      return sum + (n ? n.size : 0);
    }, 0);
  }

  // Problems of one entry (empty = fine). fileNames: the files it may name (saved here or on the replay server).
  function checkEntry(entry, fileNames, themed) {
    var problems = [];
    if (!isObject(entry)) return ['must be a JSON object'];
    var allowed = themed === false ? THEME_FIELDS : ENTRY_FIELDS;
    Object.keys(entry).forEach(function (field) {
      if (allowed.indexOf(field) === -1) problems.push('unknown field "' + field + '"' + (themed === false && field === 'file' ? ' (a theme can change icon and styles, not the file)' : ''));
    });
    if (entry.file !== undefined && themed !== false) {
      if (!validFileName(entry.file)) problems.push('file must be a name like logo.svg (svg, png or webp)');
      else if (fileNames.indexOf(entry.file) === -1) problems.push('file "' + entry.file + '" is not uploaded here (fine if the replay server has it)');
    }
    if (entry.fit !== undefined && FITS.indexOf(entry.fit) === -1) problems.push('fit must be one of ' + FITS.join(', '));
    if (entry.icon !== undefined && (typeof entry.icon !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(entry.icon))) problems.push('icon must be an icon name (a-z, 0-9, - and _)');
    ['background', 'color', 'border', 'borderRadius'].forEach(function (field) {
      var v = entry[field];
      if (v === undefined) return;
      if (typeof v !== 'string' || !v.trim() || v.length > 64 || /[;{}<>\\]|url\(|expression/i.test(v)) problems.push(field + ' must be a plain CSS value (a colour like #1a0422, a length like 50%)');
    });
    if (themed !== false) {
      ['light', 'dark'].forEach(function (theme) {
        if (entry[theme] === undefined) return;
        checkEntry(entry[theme], fileNames, false).forEach(function (p) {
          problems.push(theme + ': ' + p);
        });
      });
    }
    return problems;
  }

  // The drafts (key -> JSON text) as assets, with the problems that block saving and the warnings that do not
  function parseDrafts(drafts, fileNames) {
    var assets = {};
    var errors = [];
    var warnings = [];
    var keys = Object.keys(drafts);
    if (keys.length > MAX_ENTRIES) errors.push('at most ' + MAX_ENTRIES + ' entries');
    keys.forEach(function (key) {
      if (!validKey(key)) return errors.push(key + ': the key may use letters, digits, ".", "-" and "_" (at most 64)');
      var entry;
      try {
        entry = JSON.parse(drafts[key]);
      } catch (e) {
        return errors.push(key + ': not valid JSON (' + e.message + ')');
      }
      checkEntry(entry, fileNames).forEach(function (p) {
        (/is not uploaded here/.test(p) ? warnings : errors).push(key + ': ' + p);
      });
      assets[key] = entry;
    });
    return { assets: assets, errors: errors, warnings: warnings };
  }

  // What is saved: the other jsonData fields as they were, plus assets and files
  function buildJsonData(prev, assets, files) {
    var out = {};
    if (isObject(prev)) Object.keys(prev).forEach(function (k) {
      out[k] = prev[k];
    });
    out.assets = assets;
    out.files = files;
    return out;
  }

  // An import: an export of this page ({ assets, files }), a plugin settings answer or a provisioning entry ({ jsonData }),
  // or a bare replay server manifest (key -> entry)
  function readImport(value) {
    if (!isObject(value)) throw new Error('not a JSON object');
    var src = isObject(value.jsonData) ? value.jsonData : value;
    if (isObject(src.assets) || isObject(src.files)) {
      return { assets: isObject(src.assets) ? src.assets : {}, files: isObject(src.files) ? src.files : {} };
    }
    return { assets: src, files: {} };
  }

  // A provisioning file for this app with these settings (JSON is valid YAML, so jsonData is written as JSON)
  function provisioningYaml(jsonData, orgId) {
    return (
      '# Grafana provisioning file for the TelemetryKit Replay app (e.g. /etc/grafana/provisioning/plugins/' + PLUGIN_ID + '.yaml).\n' +
      '# Grafana writes these settings over the ones saved in its database every time it starts.\n' +
      'apiVersion: 1\n\napps:\n  - type: ' + PLUGIN_ID + '\n    org_id: ' + (Number(orgId) || 1) + '\n    disabled: false\n    jsonData: ' +
      JSON.stringify(jsonData) +
      '\n'
    );
  }

  function readAsDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(String(reader.result));
      };
      reader.onerror = function () {
        reject(reader.error || new Error('could not read the file'));
      };
      reader.readAsDataURL(blob);
    });
  }

  function download(name, text, type) {
    var url = URL.createObjectURL(new Blob([text], { type: type }));
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function saveSettings(body) {
    var backendSrv = runtime.getBackendSrv ? runtime.getBackendSrv() : runtime.default && runtime.default.getBackendSrv && runtime.default.getBackendSrv();
    if (backendSrv && backendSrv.post) return backendSrv.post(SETTINGS_URL, body);
    return fetch(SETTINGS_URL, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (res) {
      if (!res.ok) throw new Error(res.status + ' ' + res.statusText);
      return res.json();
    });
  }

  function draftsOf(assets) {
    var drafts = {};
    Object.keys(assets || {}).forEach(function (key) {
      drafts[key] = JSON.stringify(assets[key], null, 2);
    });
    return drafts;
  }

  var h = function () {
    return R.createElement.apply(R, arguments);
  };
  function Btn(props, label) {
    var Button = UI.Button;
    if (Button) return h(Button, props, label);
    var p = {};
    Object.keys(props).forEach(function (k) {
      if (k !== 'variant' && k !== 'size' && k !== 'icon' && k !== 'fill') p[k] = props[k];
    });
    return h('button', p, label);
  }
  function Note(severity, title, children) {
    if (UI.Alert) return h(UI.Alert, { severity: severity, title: title }, children);
    return h('div', { role: 'status', style: { margin: '8px 0', padding: '8px 12px', border: '1px solid currentColor', borderRadius: 4 } }, h('strong', null, title), children ? h('div', null, children) : null);
  }
  var sectionStyle = { margin: '24px 0 8px', fontSize: 18 };
  var mono = { fontFamily: 'monospace', fontSize: 12 };
  var tableStyle = { borderCollapse: 'collapse', width: '100%', maxWidth: 1000 };
  var cell = { padding: '6px 8px', borderBottom: '1px solid rgba(128,128,128,0.3)', verticalAlign: 'top', textAlign: 'left' };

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
        var src = typeof e.file === 'string' ? props.files[e.file] || (validFileName(e.file) ? '/replay/static-assets/' + e.file : null) : null;
        var style = { width: 40, height: 40, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, overflow: 'hidden', border: '1px dashed rgba(128,128,128,0.5)' };
        if (typeof e.background === 'string') style.background = e.background;
        if (typeof e.color === 'string') style.color = e.color;
        if (typeof e.border === 'string') style.border = e.border;
        if (typeof e.borderRadius === 'string') style.borderRadius = e.borderRadius;
        if (src) {
          style.background = 'url("' + src.replace(/["\\\n]/g, '') + '") center / ' + (FITS.indexOf(e.fit) >= 0 ? e.fit : 'contain') + ' no-repeat';
        }
        return h(
          'div',
          { key: pair[0] || 'base', title: pair[0] ? pair[0] + ' theme' : 'default', style: { textAlign: 'center', fontSize: 10 } },
          h('div', { style: style }, src ? null : typeof e.icon === 'string' ? e.icon : ''),
          pair[0] || 'default',
        );
      }),
    );
  }

  function AssetsConfigPage(props) {
    var meta = (props.plugin && props.plugin.meta) || {};
    var initial = isObject(meta.jsonData) ? meta.jsonData : {};
    var st = R.useState(function () {
      return { drafts: draftsOf(isObject(initial.assets) ? initial.assets : {}), files: isObject(initial.files) ? Object.assign({}, initial.files) : {}, dirty: false };
    });
    var state = st[0];
    var setState = st[1];
    var msgState = R.useState(null);
    var msg = msgState[0];
    var setMsg = msgState[1];
    var busyState = R.useState(false);
    var busy = busyState[0];
    var setBusy = busyState[1];
    var newKeyState = R.useState('');
    var newKey = newKeyState[0];
    var setNewKey = newKeyState[1];
    var serverFilesState = R.useState([]);
    var serverFiles = serverFilesState[0];
    var setServerFiles = serverFilesState[1];

    R.useEffect(function () {
      fetch('/replay/api/assets', { credentials: 'same-origin' })
        .then(function (res) {
          return res.ok ? res.json() : {};
        })
        .then(function (manifest) {
          var names = [];
          Object.keys(isObject(manifest) ? manifest : {}).forEach(function (k) {
            var f = manifest[k] && manifest[k].file;
            if (validFileName(f) && names.indexOf(f) === -1) names.push(f);
          });
          setServerFiles(names);
        })
        .catch(function () {});
    }, []);

    function update(patch) {
      setState(function (prev) {
        return Object.assign({}, prev, patch, { dirty: true });
      });
    }
    var fileNames = Object.keys(state.files).concat(serverFiles);
    var parsed = parseDrafts(state.drafts, fileNames);
    var bytes = filesBytes(state.files);

    function addFiles(list) {
      var picked = Array.prototype.slice.call(list || []);
      if (!picked.length) return;
      setBusy(true);
      Promise.all(
        picked.map(function (file) {
          var name = sanitizeFileName(file.name);
          if (!name) return Promise.resolve({ error: file.name + ': only SVG, PNG and WebP files' });
          if (file.size > MAX_FILE_BYTES) return Promise.resolve({ error: file.name + ': larger than ' + MAX_FILE_BYTES / 1024 + ' KB' });
          return readAsDataUrl(file).then(function (uri) {
            var n = normalizeDataUri(name, uri);
            return n ? { name: name, uri: n.uri } : { error: file.name + ': could not read it as an image' };
          });
        }),
      )
        .then(function (results) {
          var files = Object.assign({}, state.files);
          var errors = [];
          results.forEach(function (r) {
            if (r.error) return errors.push(r.error);
            files[r.name] = r.uri;
          });
          if (Object.keys(files).length > MAX_FILES) errors.push('at most ' + MAX_FILES + ' files');
          else if (filesBytes(files) > MAX_TOTAL_BYTES) errors.push('all files together may be at most ' + MAX_TOTAL_BYTES / 1024 / 1024 + ' MB');
          else update({ files: files });
          setMsg(errors.length ? { severity: 'error', title: 'Some files were not added', text: errors.join('\n') } : { severity: 'info', title: 'Files added. Save to use them.' });
        })
        .catch(function (e) {
          setMsg({ severity: 'error', title: 'Could not read the files', text: String(e && e.message) });
        })
        .then(function () {
          setBusy(false);
        });
    }

    function applyImport(imported, label) {
      var files = Object.assign({}, state.files);
      var skipped = [];
      Object.keys(imported.files).forEach(function (name) {
        var n = normalizeDataUri(name, imported.files[name]);
        if (n && n.size <= MAX_FILE_BYTES) files[name] = n.uri;
        else skipped.push(name);
      });
      var drafts = Object.assign({}, state.drafts, draftsOf(imported.assets));
      update({ drafts: drafts, files: files });
      setMsg({
        severity: skipped.length ? 'warning' : 'info',
        title: label + ': ' + Object.keys(imported.assets).length + ' entries, ' + (Object.keys(imported.files).length - skipped.length) + ' files. Review them and save.',
        text: skipped.length ? 'Not imported (not an SVG, PNG or WebP data URI, or over ' + MAX_FILE_BYTES / 1024 + ' KB): ' + skipped.join(', ') : null,
      });
    }

    function importServer() {
      setBusy(true);
      fetch('/replay/api/assets', { credentials: 'same-origin' })
        .then(function (res) {
          if (!res.ok) throw new Error('the replay server answered ' + res.status);
          return res.json();
        })
        .then(function (manifest) {
          var names = [];
          Object.keys(manifest).forEach(function (k) {
            var f = manifest[k] && manifest[k].file;
            if (validFileName(f) && names.indexOf(f) === -1) names.push(f);
          });
          return Promise.all(
            names.map(function (name) {
              return fetch('/replay/static-assets/' + encodeURIComponent(name), { credentials: 'same-origin' })
                .then(function (res) {
                  if (!res.ok) throw new Error(name + ': ' + res.status);
                  return res.blob();
                })
                .then(readAsDataUrl)
                .then(function (uri) {
                  return [name, uri];
                });
            }),
          ).then(function (pairs) {
            var files = {};
            pairs.forEach(function (p) {
              files[p[0]] = p[1];
            });
            applyImport({ assets: manifest, files: files }, 'Imported from the replay server');
          });
        })
        .catch(function (e) {
          setMsg({ severity: 'error', title: 'Import from the replay server failed', text: String(e && e.message) });
        })
        .then(function () {
          setBusy(false);
        });
    }

    function importFile(list) {
      var file = list && list[0];
      if (!file) return;
      file
        .text()
        .then(function (text) {
          applyImport(readImport(JSON.parse(text)), 'Imported ' + file.name);
        })
        .catch(function (e) {
          setMsg({ severity: 'error', title: 'Could not import ' + file.name, text: String(e && e.message) });
        });
    }

    function save() {
      if (parsed.errors.length) return;
      var jsonData = buildJsonData(meta.jsonData, parsed.assets, state.files);
      setBusy(true);
      saveSettings({ enabled: meta.enabled !== false, pinned: meta.pinned !== false, jsonData: jsonData })
        .then(function () {
          meta.jsonData = jsonData;
          setState(function (prev) {
            return Object.assign({}, prev, { dirty: false });
          });
          setMsg({ severity: 'success', title: 'Saved. The player uses these assets from the next session it opens.' });
        })
        .catch(function (e) {
          setMsg({ severity: 'error', title: 'Saving failed', text: String((e && (e.data && e.data.message)) || (e && e.message) || e) });
        })
        .then(function () {
          setBusy(false);
        });
    }

    var current = function () {
      return buildJsonData(meta.jsonData, parsed.assets, state.files);
    };
    var fileInput = { type: 'file', disabled: busy, style: { display: 'block', margin: '8px 0' } };

    return h(
      'div',
      { style: { maxWidth: 1100 } },
      h(
        'p',
        null,
        'Brand assets the player draws in place of the boxes the apps leave out of a recording (logos, icon buttons, colours). ' +
          'Entries and files saved here replace the replay server’s entries and files of the same key or name (REPLAY_ASSETS_DIR); the rest still come from the server.',
      ),
      Note(
        'info',
        'Provisioning',
        'If a provisioning file configures this app, Grafana writes its settings over these every time it starts. ' +
          'To keep what you save here, download the provisioning file below and put it in place of yours.',
      ),
      msg ? Note(msg.severity, msg.title, msg.text ? h('pre', { style: Object.assign({ whiteSpace: 'pre-wrap', margin: 0 }, mono) }, msg.text) : null) : null,

      h('h3', { style: sectionStyle }, 'Files'),
      h('p', null, 'SVG, PNG or WebP, at most ' + MAX_FILE_BYTES / 1024 + ' KB each and ' + MAX_TOTAL_BYTES / 1024 / 1024 + ' MB together (' + Math.round(bytes / 1024) + ' KB used). An entry uses one with "file": "<name>".'),
      h('input', Object.assign({}, fileInput, { accept: '.svg,.png,.webp,image/svg+xml,image/png,image/webp', multiple: true, 'aria-label': 'Upload asset files', onChange: function (e) {
        addFiles(e.target.files);
        e.target.value = '';
      } })),
      Object.keys(state.files).length
        ? h(
            'table',
            { style: tableStyle },
            h('tbody', null,
              Object.keys(state.files).sort().map(function (name) {
                var n = normalizeDataUri(name, state.files[name]);
                return h(
                  'tr',
                  { key: name },
                  h('td', { style: cell }, h('img', { src: n ? n.uri : '', alt: name, style: { width: 48, height: 48, objectFit: 'contain', background: 'repeating-conic-gradient(#8884 0 25%, transparent 0 50%) 0 / 12px 12px' } })),
                  h('td', { style: Object.assign({}, cell, mono) }, name),
                  h('td', { style: cell }, n ? Math.max(1, Math.round(n.size / 1024)) + ' KB' : 'unusable'),
                  h('td', { style: cell }, Btn({ variant: 'destructive', size: 'sm', fill: 'text', disabled: busy, onClick: function () {
                    var files = Object.assign({}, state.files);
                    delete files[name];
                    update({ files: files });
                  } }, 'Remove')),
                );
              }),
            ),
          )
        : h('p', { style: { opacity: 0.7 } }, 'No files saved here.'),

      h('h3', { style: sectionStyle }, 'Entries'),
      h(
        'p',
        null,
        'Each key is the data-tk-asset or data-tk-id of an element in the app. Fields: file and fit (contain, cover, fill, scale-down, none), icon, background, color, border, borderRadius; ' +
          '"light" and "dark" change icon and styles for recordings of that theme.',
      ),
      Object.keys(state.drafts).length
        ? h(
            'table',
            { style: tableStyle },
            h('tbody', null,
              Object.keys(state.drafts).sort().map(function (key) {
                var entry = null;
                try {
                  entry = JSON.parse(state.drafts[key]);
                } catch (e) {
                  entry = null;
                }
                var problems = entry ? checkEntry(entry, fileNames) : ['not valid JSON'];
                return h(
                  'tr',
                  { key: key },
                  h('td', { style: Object.assign({ width: 200 }, cell, mono) }, key, h('div', { style: { marginTop: 8 } }, h(Preview, { entry: entry, files: state.files }))),
                  h(
                    'td',
                    { style: cell },
                    h('textarea', {
                      'aria-label': 'Entry ' + key,
                      value: state.drafts[key],
                      rows: Math.min(12, state.drafts[key].split('\n').length + 1),
                      spellCheck: false,
                      style: Object.assign({ width: '100%', minWidth: 320, background: 'transparent', color: 'inherit', border: '1px solid rgba(128,128,128,0.5)', borderRadius: 2, padding: 6 }, mono),
                      onChange: function (e) {
                        var drafts = Object.assign({}, state.drafts);
                        drafts[key] = e.target.value;
                        update({ drafts: drafts });
                      },
                    }),
                    problems.length ? h('ul', { style: { margin: '4px 0', paddingLeft: 18, fontSize: 12 } }, problems.map(function (p) {
                      return h('li', { key: p }, p);
                    })) : null,
                  ),
                  h('td', { style: cell }, Btn({ variant: 'destructive', size: 'sm', fill: 'text', disabled: busy, onClick: function () {
                    var drafts = Object.assign({}, state.drafts);
                    delete drafts[key];
                    update({ drafts: drafts });
                  } }, 'Remove')),
                );
              }),
            ),
          )
        : h('p', { style: { opacity: 0.7 } }, 'No entries saved here: the player uses the replay server’s.'),
      h(
        'div',
        { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '8px 0' } },
        h('input', {
          'aria-label': 'New entry key',
          placeholder: 'new key, e.g. brand-logo',
          value: newKey,
          style: Object.assign({ width: 260, padding: 6, background: 'transparent', color: 'inherit', border: '1px solid rgba(128,128,128,0.5)', borderRadius: 2 }, mono),
          onChange: function (e) {
            setNewKey(e.target.value.trim());
          },
        }),
        Btn({ variant: 'secondary', disabled: busy || !validKey(newKey) || Object.prototype.hasOwnProperty.call(state.drafts, newKey), onClick: function () {
          var drafts = Object.assign({}, state.drafts);
          drafts[newKey] = '{\n  "icon": "add"\n}';
          update({ drafts: drafts });
          setNewKey('');
        } }, 'Add entry'),
      ),

      h('h3', { style: sectionStyle }, 'Import and export'),
      h(
        'div',
        { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
        Btn({ variant: 'secondary', disabled: busy, onClick: importServer }, 'Import from the replay server'),
        Btn({ variant: 'secondary', disabled: busy || parsed.errors.length > 0, onClick: function () {
          download(PLUGIN_ID + '-assets.json', JSON.stringify(current(), null, 2) + '\n', 'application/json');
        } }, 'Export JSON'),
        Btn({ variant: 'secondary', disabled: busy || parsed.errors.length > 0, onClick: function () {
          download(PLUGIN_ID + '.yaml', provisioningYaml(current(), meta.orgId || (window.grafanaBootData && window.grafanaBootData.user && window.grafanaBootData.user.orgId)), 'application/yaml');
        } }, 'Download provisioning file'),
        h('label', { style: { display: 'inline-flex', gap: 6, alignItems: 'center' } }, 'Import JSON:', h('input', Object.assign({}, fileInput, { accept: '.json,application/json', style: { display: 'inline-block' }, onChange: function (e) {
          importFile(e.target.files);
          e.target.value = '';
        } }))),
      ),

      h(
        'div',
        { style: { margin: '24px 0', display: 'flex', gap: 8, alignItems: 'center' } },
        Btn({ variant: 'primary', disabled: busy || !state.dirty || parsed.errors.length > 0, onClick: save }, busy ? 'Working…' : 'Save'),
        Btn({ variant: 'secondary', disabled: busy || (!Object.keys(state.drafts).length && !Object.keys(state.files).length), onClick: function () {
          update({ drafts: {}, files: {} });
          setMsg({ severity: 'info', title: 'Cleared. Save to use only the replay server’s assets.' });
        } }, 'Clear all'),
        parsed.errors.length ? h('span', { style: { color: '#e02f44' } }, parsed.errors.length + ' problem(s) to fix before saving') : state.dirty ? h('span', null, 'Unsaved changes') : null,
      ),
      parsed.warnings.length ? Note('warning', 'Files the entries name that are not saved here', parsed.warnings.join('\n')) : null,
    );
  }

  var plugin = new AppPlugin().setRootPage(ReplayPage);
  if (plugin.addConfigPage) {
    plugin.addConfigPage({ title: 'Assets', icon: 'palette', id: 'assets', body: AssetsConfigPage });
  }
  return {
    plugin: plugin,
    // pure helpers of the configuration page, for the tests
    assetsConfig: {
      sanitizeFileName: sanitizeFileName,
      normalizeDataUri: normalizeDataUri,
      filesBytes: filesBytes,
      checkEntry: checkEntry,
      parseDrafts: parseDrafts,
      buildJsonData: buildJsonData,
      readImport: readImport,
      provisioningYaml: provisioningYaml,
    },
  };
});
