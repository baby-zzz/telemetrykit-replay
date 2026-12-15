// The Grafana app plugin's module (AMD, loaded by Grafana): it registers the root page and the "Assets" configuration
// page; the configuration page's pure helpers are checked here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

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
    exported = factory({ AppPlugin }, { locationService: null }, { Button: () => null }, { createElement() {}, useState() {}, useRef() {}, useEffect() {} });
  };
  new Function('define', code)(define); // same realm, so deepEqual compares plain objects
  return { exported, configPages, deps };
}

const { exported, configPages, deps } = loadModule();
const A = exported.assetsConfig;
const svgUri = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')}`;

test('registers the replay page and the Assets configuration page', () => {
  assert.deepEqual(deps, ['@grafana/data', '@grafana/runtime', '@grafana/ui', 'react']);
  assert.equal(typeof exported.plugin.root, 'function');
  assert.equal(configPages.length, 1);
  assert.equal(configPages[0].id, 'assets');
  assert.equal(configPages[0].title, 'Assets');
  assert.equal(typeof configPages[0].body, 'function');
});

test('sanitizeFileName: names the player accepts, other types refused', () => {
  assert.equal(A.sanitizeFileName('Logo Main.SVG'), 'Logo-Main.svg');
  assert.equal(A.sanitizeFileName('../../etc/x.png'), 'etc-x.png');
  assert.equal(A.sanitizeFileName('.hidden.webp'), 'hidden.webp');
  assert.equal(A.sanitizeFileName('a..b.png'), 'a.b.png');
  assert.equal(A.sanitizeFileName('script.js'), null);
  assert.equal(A.sanitizeFileName(''), null);
});

test('normalizeDataUri: the type follows the file name, base64 only', () => {
  const n = A.normalizeDataUri('logo.svg', svgUri.replace('image/svg+xml', 'application/octet-stream'));
  assert.equal(n.uri, svgUri);
  assert.equal(n.size, 41);
  assert.equal(A.normalizeDataUri('logo.svg', 'data:image/svg+xml,<svg/>'), null);
  assert.equal(A.normalizeDataUri('../logo.svg', svgUri), null);
  assert.equal(A.normalizeDataUri('logo.svg', 'https://example.com/logo.svg'), null);
  assert.equal(A.filesBytes({ 'a.svg': svgUri, 'b.svg': svgUri, 'bad.svg': 'x' }), 82);
});

test('checkEntry: fields, values and themes', () => {
  assert.deepEqual(A.checkEntry({ file: 'logo.svg', fit: 'cover' }, ['logo.svg']), []);
  assert.deepEqual(A.checkEntry({ icon: 'add', background: '#fff', light: { background: '#000', color: '#fff' }, dark: { icon: 'close' } }, []), []);
  assert.deepEqual(A.checkEntry([], []), ['must be a JSON object']);
  assert.match(A.checkEntry({ file: 'logo.svg' }, [])[0], /not uploaded here/);
  assert.match(A.checkEntry({ file: '../x.svg' }, [])[0], /file must be/);
  assert.match(A.checkEntry({ fit: 'stretch' }, [])[0], /fit must be/);
  assert.match(A.checkEntry({ icon: 'Back;' }, [])[0], /icon must be/);
  assert.match(A.checkEntry({ background: 'url(https://evil.example/a.png)' }, [])[0], /background must be/);
  assert.match(A.checkEntry({ color: '#fff; position: fixed' }, [])[0], /color must be/);
  assert.match(A.checkEntry({ onclick: 'x' }, [])[0], /unknown field "onclick"/);
  assert.match(A.checkEntry({ light: { file: 'logo.svg' } }, ['logo.svg'])[0], /^light: unknown field "file"/);
});

test('parseDrafts: errors block saving, a file only the server may have is a warning', () => {
  const r = A.parseDrafts({ ok: '{"icon":"add"}', remote: '{"file":"server.svg"}', broken: '{', 'bad key': '{}' }, []);
  assert.deepEqual(Object.keys(r.assets).sort(), ['ok', 'remote']);
  assert.equal(r.errors.length, 2);
  assert.match(r.errors.join('\n'), /broken: not valid JSON/);
  assert.match(r.errors.join('\n'), /bad key: the key may use/);
  assert.deepEqual(r.warnings, ['remote: file "server.svg" is not uploaded here (fine if the replay server has it)']);
});

test('buildJsonData keeps other settings; readImport takes exports, settings, provisioning entries and manifests', () => {
  assert.deepEqual(A.buildJsonData({ other: 1, assets: { old: {} } }, { a: { icon: 'add' } }, {}), { other: 1, assets: { a: { icon: 'add' } }, files: {} });
  const exp = { assets: { a: { icon: 'add' } }, files: { 'l.svg': svgUri } };
  assert.deepEqual(A.readImport(exp), exp);
  assert.deepEqual(A.readImport({ enabled: true, jsonData: exp }), exp);
  assert.deepEqual(A.readImport({ 'brand-logo': { file: 'logo.svg' } }), { assets: { 'brand-logo': { file: 'logo.svg' } }, files: {} });
  assert.throws(() => A.readImport([]), /not a JSON object/);
});

test('provisioningYaml: a provisioning file whose jsonData round-trips', () => {
  const jsonData = { assets: { a: { icon: 'add' } }, files: { 'l.svg': svgUri } };
  const yaml = A.provisioningYaml(jsonData, 3);
  assert.match(yaml, /^apiVersion: 1$/m);
  assert.match(yaml, /^ {2}- type: telemetrykit-replay-app$/m);
  assert.match(yaml, /^ {4}org_id: 3$/m);
  const line = yaml.split('\n').find(l => l.startsWith('    jsonData: '));
  assert.deepEqual(JSON.parse(line.slice('    jsonData: '.length)), jsonData);
  assert.match(A.provisioningYaml(jsonData), /org_id: 1/);
});
