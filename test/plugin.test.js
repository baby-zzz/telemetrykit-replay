// The Grafana app plugin's module (AMD, loaded by Grafana) and its proxy routes: the root page, the Configuration and
// Assets pages, and the pure helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const PluginPage = () => null;

function loadModule() {
  const code = fs.readFileSync(new URL('../grafana-plugin/module.js', import.meta.url), 'utf8');
  const configPages = [];
  class AppPlugin {
    setRootPage(page) {
      this.root = page;
      return this;
    }
    addConfigPage(tab) {
      configPages.push(tab);
      return this;
    }
  }
  let exported;
  let deps;
  const define = (names, factory) => {
    deps = names;
    exported = factory({ AppPlugin, PageLayoutType: { Custom: 2 } }, { locationService: null, config: { appSubUrl: '' }, PluginPage }, { Button: () => null }, { createElement: (...a) => a, useState() {}, useRef() {}, useEffect() {} });
  };
  new Function('define', code)(define); // same realm, so deepEqual compares plain objects
  return { exported, configPages, deps };
}

const { exported, configPages, deps } = loadModule();
const H = exported.helpers;
const plugin = JSON.parse(fs.readFileSync(new URL('../grafana-plugin/plugin.json', import.meta.url), 'utf8'));

test('registers the replay page and the Configuration and Assets pages', () => {
  assert.deepEqual(deps, ['@grafana/data', '@grafana/runtime', '@grafana/ui', 'react']);
  assert.equal(typeof exported.plugin.root, 'function');
  assert.deepEqual(configPages.map(p => [p.id, p.title]), [['configuration', 'Configuration'], ['assets', 'Assets']]);
});

test('proxy routes: Viewer player and Admin manage, both with the shared secret and their role', () => {
  // Grafana matches route paths as patterns: "player/*" covers the player's page, scripts and API under it
  const routes = Object.fromEntries(plugin.routes.map(r => [r.path.replace('/*', ''), r]));
  assert.deepEqual(plugin.routes.map(r => r.path), ['player/*', 'manage/*']);
  assert.equal(routes.player.url, '{{ .JsonData.replayUrl }}');
  assert.equal(routes.player.reqRole, 'Viewer');
  assert.equal(routes.manage.url, '{{ .JsonData.replayUrl }}/manage');
  assert.equal(routes.manage.reqRole, 'Admin');
  for (const [path, role] of [['player', 'Viewer'], ['manage', 'Admin']]) {
    const headers = Object.fromEntries(routes[path].headers.map(x => [x.name, x.content]));
    assert.deepEqual(headers, { 'X-Replay-Grafana-Secret': '{{ .SecureJsonData.replaySecret }}', 'X-Replay-Grafana-Role': role });
  }
});

test('the root page asks for the Configuration page until a replay server is set', () => {
  const [, , [Content, props]] = exported.plugin.root({ meta: { jsonData: {} } });
  const page = Content(props);
  assert.match(JSON.stringify(page), /not connected to a replay server yet/);
  assert.match(JSON.stringify(page), /\/plugins\/telemetrykit-replay-app\?page=configuration/);
});

test('the root page is inside Grafana’s PluginPage, which brings the header and menu on a direct load', () => {
  for (const jsonData of [{}, { replayUrl: 'http://127.0.0.1:1' }]) {
    const [Page, props] = exported.plugin.root({ meta: { jsonData } });
    assert.equal(Page, PluginPage);
    assert.deepEqual(props, { layout: 2 });
  }
});

test('scopeCss: the player page CSS for a shadow root', () => {
  const css = ':root { --x: 1; }\n@media (prefers-color-scheme: dark) { :root { --x: 2; } }\n      body {\n margin: 0; }\ntbody { color: red; }\nbody, p { a: b }';
  const out = H.scopeCss(css);
  assert.ok(!out.includes(':root'));
  assert.equal((out.match(/:host/g) || []).length, 2);
  assert.match(out, /^\s+\.tk-replay-body \{/m);
  assert.match(out, /^tbody \{/m);
  assert.match(out, /\.tk-replay-body, p \{/);
});

test('cleanReplayUrl and cleanLogSelector', () => {
  assert.equal(H.cleanReplayUrl(' http://127.0.0.1:12350/ '), 'http://127.0.0.1:12350');
  assert.equal(H.cleanReplayUrl('https://replay.example.com/base//'), 'https://replay.example.com/base');
  assert.equal(H.cleanReplayUrl('ftp://x'), null);
  assert.equal(H.cleanReplayUrl('http://user:pw@x'), null);
  assert.equal(H.cleanReplayUrl('http://x/?a=1'), null);
  assert.equal(H.cleanReplayUrl('not a url'), null);
  assert.equal(H.cleanReplayUrl(''), null);
  assert.equal(H.cleanLogSelector(''), '{source="faro"}');
  assert.equal(H.cleanLogSelector(' {job="faro", env="prod"} '), '{job="faro", env="prod"}');
  assert.equal(H.cleanLogSelector('{a="b"} | json'), null);
  assert.equal(H.cleanLogSelector('source="faro"'), null);
});

test('settingsBody keeps other settings and sends the secret only when changed', () => {
  const meta = { pinned: true, jsonData: { other: 1, lokiUid: 'old' } };
  assert.deepEqual(H.settingsBody(meta, { replayUrl: 'http://r', lokiUid: '', logSelector: '{s="f"}', secret: 'x'.repeat(20), secretChanged: false }), {
    enabled: true,
    pinned: true,
    jsonData: { other: 1, replayUrl: 'http://r', logSelector: '{s="f"}' },
  });
  const withSecret = H.settingsBody({}, { replayUrl: 'http://r', lokiUid: 'P1', logSelector: '{s="f"}', secret: 'y'.repeat(20), secretChanged: true });
  assert.deepEqual(withSecret.secureJsonData, { replaySecret: 'y'.repeat(20) });
  assert.equal(withSecret.jsonData.lokiUid, 'P1');
});

test('connectionResult explains each answer', () => {
  assert.equal(H.connectionResult(200, { grafanaSecret: 'verified' }).severity, 'success');
  assert.equal(H.connectionResult(200, { grafanaSecret: 'off' }).severity, 'warning');
  assert.match(H.connectionResult(401, null).title, /refused the shared secret/);
  assert.match(H.connectionResult(502, null).title, /could not reach/);
  assert.match(H.connectionResult(0, null).title, /could not reach/);
  assert.match(H.connectionResult(404, null).title, /older than 0\.3\.0/);
  assert.match(H.connectionResult(418, null).title, /HTTP 418/);
});

test('entryRows: saved here, server default, or replacing it', () => {
  const rows = H.entryRows({ a: { icon: 'add' }, b: { icon: 'back' } }, { b: { icon: 'close' }, c: { color: '#fff' } });
  assert.deepEqual(rows, [
    { key: 'a', source: 'server', entry: { icon: 'add' }, fallback: { icon: 'add' } },
    { key: 'b', source: 'replaces', entry: { icon: 'close' }, fallback: { icon: 'back' } },
    { key: 'c', source: 'grafana', entry: { color: '#fff' }, fallback: null },
  ]);
});

test('sanitizeFileName: names the replay server accepts, other types refused', () => {
  assert.equal(H.sanitizeFileName('Logo Main.SVG'), 'Logo-Main.svg');
  assert.equal(H.sanitizeFileName('../../etc/x.png'), 'etc-x.png');
  assert.equal(H.sanitizeFileName('.hidden.webp'), 'hidden.webp');
  assert.equal(H.sanitizeFileName('a..b.png'), 'a.b.png');
  assert.equal(H.sanitizeFileName('script.js'), null);
});
