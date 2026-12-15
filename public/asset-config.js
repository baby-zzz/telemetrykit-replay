// Brand assets edited in Grafana: the app plugin's configuration page stores { assets, files } in the plugin's
// settings (jsonData). The player merges them over the replay server's manifest (REPLAY_ASSETS_DIR/assets.json):
// an entry saved in Grafana replaces the server's entry of the same key, and a file saved in Grafana (a data URI)
// replaces the server's file of the same name. The player validates every entry field again when it uses it.
// Runs in the browser as a classic script (window.AssetConfig) and in node tests (globalThis.AssetConfig).
(function (root) {
  const PLUGIN_ID = 'telemetrykit-replay-app';
  const SETTINGS_URL = `/api/plugins/${PLUGIN_ID}/settings`;
  const FILE_RE = /^[A-Za-z0-9._-]+\.(svg|png|webp)$/;
  const KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
  const FILE_TYPES = { svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp' };
  const MAX_FILE_BYTES = 256 * 1024;
  const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
  const MAX_FILES = 50;
  const MAX_ENTRIES = 200;
  const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  const isObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const validFileName = name => typeof name === 'string' && FILE_RE.test(name) && !name.includes('..') && !name.startsWith('.');
  const validKey = key => typeof key === 'string' && KEY_RE.test(key) && !RESERVED_KEYS.has(key);

  // A data URI of the type its file name says, base64 only; returns the decoded size, or null
  function dataUriSize(name, uri) {
    if (!validFileName(name) || typeof uri !== 'string') return null;
    const type = FILE_TYPES[name.slice(name.lastIndexOf('.') + 1)];
    const prefix = `data:${type};base64,`;
    if (!uri.startsWith(prefix)) return null;
    const b64 = uri.slice(prefix.length);
    if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
    const size = (b64.length / 4) * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
    return size > 0 && size <= MAX_FILE_BYTES ? size : null;
  }

  // The valid files of the plugin settings (name -> data URI), within the count and total size limits
  function pluginFiles(jsonData) {
    const out = {};
    const files = isObject(jsonData) && isObject(jsonData.files) ? jsonData.files : {};
    let total = 0;
    let count = 0;
    for (const name of Object.keys(files).sort()) {
      const size = dataUriSize(name, files[name]);
      if (size === null || count >= MAX_FILES || total + size > MAX_TOTAL_BYTES) continue;
      out[name] = files[name];
      total += size;
      count += 1;
    }
    return out;
  }

  // The plugin's entries over the server's: same key = the plugin's entry. Entries stay unvalidated objects here;
  // the player's resolveAsset checks each field when it applies one.
  function mergeAssets(serverManifest, jsonData) {
    const out = {};
    if (isObject(serverManifest)) {
      for (const key of Object.keys(serverManifest)) if (validKey(key) && isObject(serverManifest[key])) out[key] = serverManifest[key];
    }
    const assets = isObject(jsonData) && isObject(jsonData.assets) ? jsonData.assets : {};
    let count = 0;
    for (const key of Object.keys(assets)) {
      if (count >= MAX_ENTRIES) break;
      if (!validKey(key) || !isObject(assets[key])) continue;
      out[key] = assets[key];
      count += 1;
    }
    return out;
  }

  // The URL of an asset file: the plugin's copy (as an object URL made by makeUrl, else its data URI) or the server's
  function fileUrl(name, urls) {
    if (!validFileName(name)) return null;
    if (urls && Object.prototype.hasOwnProperty.call(urls, name)) return urls[name];
    return `/replay/static-assets/${name}`;
  }

  // Object URLs for the plugin's files (smaller in the snapshot's inline styles than data URIs); data URIs when the
  // browser cannot make them
  function objectUrls(files, { atob = root.atob, Blob = root.Blob, URL = root.URL } = {}) {
    const urls = {};
    for (const name of Object.keys(files)) {
      const uri = files[name];
      try {
        const comma = uri.indexOf(',');
        const type = uri.slice(5, uri.indexOf(';'));
        const bin = atob(uri.slice(comma + 1));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        urls[name] = URL.createObjectURL(new Blob([bytes], { type }));
      } catch {
        urls[name] = uri;
      }
    }
    return urls;
  }

  root.AssetConfig = {
    PLUGIN_ID,
    SETTINGS_URL,
    FILE_TYPES,
    MAX_FILE_BYTES,
    MAX_TOTAL_BYTES,
    MAX_FILES,
    MAX_ENTRIES,
    validFileName,
    validKey,
    dataUriSize,
    pluginFiles,
    mergeAssets,
    fileUrl,
    objectUrls,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
