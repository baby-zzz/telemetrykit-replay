import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../public/session-logs.js';

const SL = globalThis.SessionLogs;
const ts = (s, extra = '') => `timestamp="${s}" ${extra}`;

test('parseLogfmt: bare, quoted, escaped and valueless keys', () => {
  const o = SL.parseLogfmt('a=1 b="two words" c="say \\"hi\\"" d e= f="x\\ny" path=https://x/y?z=1');
  assert.equal(o.a, '1');
  assert.equal(o.b, 'two words');
  assert.equal(o.c, 'say "hi"');
  assert.equal(o.d, '');
  assert.equal(o.e, '');
  assert.equal(o.f, 'x\ny');
  assert.equal(o.path, 'https://x/y?z=1');
  assert.deepEqual(SL.parseLogfmt(''), {});
  assert.deepEqual(SL.parseLogfmt(null), {});
});

test('parseFaroTimestamp', () => {
  assert.equal(SL.parseFaroTimestamp('2026-12-14 00:00:00.016 +0000 UTC'), Date.UTC(2026, 11, 14, 0, 0, 0, 16));
  assert.equal(SL.parseFaroTimestamp('2026-12-14 01:00:00 +0100 UTC'), Date.UTC(2026, 11, 14, 0, 0, 0));
  assert.equal(SL.parseFaroTimestamp('2026-12-14T00:00:01.5Z'), Date.UTC(2026, 11, 14, 0, 0, 1, 500));
  assert.equal(SL.parseFaroTimestamp('garbage'), null);
  assert.equal(SL.parseFaroTimestamp(undefined), null);
});

const resp = lines => ({ data: { result: [{ stream: {}, values: lines.map(([ns, l]) => [String(ns), l]) }] } });

test('toEntries: summaries per kind', () => {
  const base = 'sdk_name=faro app_name=demo session_id=JKy1Vcajv5 page_url=https://x/ view_name=home';
  const r = resp([
    [1, ts('2026-12-14 00:00:01.000 +0000 UTC', `kind=log level=info message="hello world" ${base}`)],
    [2, ts('2026-12-14 00:00:02.000 +0000 UTC', `kind=exception type=TypeError value="x is undefined" ${base}`)],
    [3, ts('2026-12-14 00:00:03.000 +0000 UTC', `kind=event event_name=tap_save event_data_a=1 event_data_b=two ${base}`)],
    [4, ts('2026-12-14 00:00:04.000 +0000 UTC', `kind=measurement type=web-vitals value_lcp=1200 ${base}`)],
    [5, ts('2026-12-14 00:00:05.000 +0000 UTC', `kind=log level=error message=boom ${base}`)],
    [6, ts('2026-12-14 00:00:06.000 +0000 UTC', `kind=event event_name=view_changed ${base}`)],
    [7, ts('2026-12-14 00:00:07.000 +0000 UTC', `kind=weird foo=bar sdk_x=1 ${base}`)],
  ]);
  const e = SL.toEntries(r);
  assert.equal(e.length, 7);
  assert.deepEqual(
    e.map(x => x.kind),
    ['log', 'error', 'event', 'measurement', 'error', 'view', 'log'],
  );
  assert.equal(e[0].text, 'hello world');
  assert.equal(e[1].text, 'TypeError: x is undefined');
  assert.equal(e[2].text, 'tap_save a=1 b=two');
  assert.match(e[3].text, /^web-vitals lcp=1200/);
  assert.equal(e[4].text, 'boom');
  assert.equal(e[6].text, 'foo=bar');
  assert.equal(e[0].fields.view_name, 'home');
  assert.equal(e[0].ts, Date.UTC(2026, 11, 14, 0, 0, 1));
});

test('toEntries: falls back to Loki time, sorts stably, tolerates junk', () => {
  const r = resp([
    [3_000_000_000, 'kind=log message=c'],
    [1_000_000_000, 'kind=log message=a timestamp="nope"'],
    [2_000_000_000, 'kind=log message=b1 timestamp="2026-12-14 00:00:00.000 +0000 UTC"'],
    [2_500_000_000, 'kind=log message=b2 timestamp="2026-12-14 00:00:00.000 +0000 UTC"'],
  ]);
  const e = SL.toEntries(r);
  assert.deepEqual(
    e.map(x => x.text),
    ['a', 'c', 'b1', 'b2'],
  );
  assert.equal(e[0].ts, 1000);
  assert.deepEqual(SL.toEntries(null), []);
  assert.deepEqual(SL.toEntries({ data: {} }), []);
});

test('currentIndex edge cases', () => {
  assert.equal(SL.currentIndex([], 5), -1);
  const e = [{ ts: 10 }, { ts: 20 }, { ts: 20 }, { ts: 30 }];
  assert.equal(SL.currentIndex(e, 5), -1);
  assert.equal(SL.currentIndex(e, 10), 0);
  assert.equal(SL.currentIndex(e, 15), 0);
  assert.equal(SL.currentIndex(e, 20), 2);
  assert.equal(SL.currentIndex(e, 29), 2);
  assert.equal(SL.currentIndex(e, 1000), 3);
});

test('buildLokiUrl and session id validation', () => {
  assert.equal(SL.validSessionId('JKy1Vcajv5'), true);
  for (const bad of ['', 'abc', 'a"b cdefg', 'x'.repeat(65), 'ab cdefgh', 'a}b|cdefg', null, 5]) assert.equal(SL.validSessionId(bad), false);
  const url = SL.buildLokiUrl('JKy1Vcajv5', 1000, 2000);
  assert.ok(url.startsWith('/api/datasources/proxy/uid/loki/loki/api/v1/query_range?'));
  const q = new URL(url, 'https://x').searchParams;
  assert.equal(q.get('query'), '{source="faro"} |= "session_id=JKy1Vcajv5" | logfmt | session_id="JKy1Vcajv5"');
  assert.equal(q.get('start'), '1000000000');
  assert.equal(q.get('end'), '2000000000');
  assert.equal(q.get('limit'), '5000');
  assert.equal(q.get('direction'), 'forward');
  assert.equal(SL.buildLokiUrl('bad"id', 1, 2), null);
  assert.equal(SL.buildLokiUrl('JKy1Vcajv5', NaN, 2), null);
});

test('formatOffset', () => {
  assert.equal(SL.formatOffset(0), '0:00.0');
  assert.equal(SL.formatOffset(65400), '1:05.4');
  assert.equal(SL.formatOffset(-2500), '-0:02.5');
});

test('typeValue rules', () => {
  assert.equal(SL.typeValue('true'), true);
  assert.equal(SL.typeValue('false'), false);
  assert.equal(SL.typeValue('42'), 42);
  assert.equal(SL.typeValue('-1.5'), -1.5);
  assert.equal(SL.typeValue('0'), 0);
  for (const s of ['007', '1.0.0+42', '12345678901234567890', '1.0', '-0', '', 'True', '1e5', '0123456789012345']) assert.equal(SL.typeValue(s), s);
});

test('toDetail: nesting, ordering, typing, stacktrace, unknown keys', () => {
  const f = SL.parseLogfmt(
    'timestamp="2026-12-14 00:00:01.500 +0000 UTC" kind=exception sdk_version=1.2.0 app_name=demo app_version=1.0.0+42 browser_name=chrome session_id=JKy1Vcajv5 session_attr_beta=true ' +
      'user_id=12345678901234567890 view_name=home page_url=https://x/ page_id=007 type=TypeError value="x is undefined" stacktrace="a\\n  b\\n\\nc" level=error ' +
      'event_name=tap event_domain=browser event_data_count=3 context_foo=bar value_lcp=1200 odd_key=keep trace_id=abc',
  );
  const d = SL.toDetail(f);
  const keys = Object.keys(d);
  assert.deepEqual(keys.slice(0, 2), ['kind', 'time']);
  assert.equal(d.time, '2026-12-14T00:00:01.500Z');
  assert.ok(keys.indexOf('level') < keys.indexOf('event') && keys.indexOf('event') < keys.indexOf('app') && keys.indexOf('app') < keys.indexOf('odd_key'));
  assert.deepEqual(keys.slice(-1), ['odd_key']);
  assert.deepEqual(d.stacktrace, ['a', '  b', 'c']);
  assert.deepEqual(d.event, { name: 'tap', domain: 'browser', data: { count: 3 } });
  assert.deepEqual(d.values, { lcp: 1200 });
  assert.deepEqual(d.context, { foo: 'bar' });
  assert.deepEqual(d.view, { name: 'home' });
  assert.deepEqual(d.page, { url: 'https://x/', id: '007' });
  assert.deepEqual(d.app, { name: 'demo', version: '1.0.0+42' });
  assert.deepEqual(d.session, { id: 'JKy1Vcajv5', attr: { beta: true } });
  assert.equal(d.user.id, '12345678901234567890');
  assert.deepEqual(d.sdk, { version: '1.2.0' });
  assert.deepEqual(d.trace, { id: 'abc' });
  assert.equal(d.odd_key, 'keep');
  assert.equal(SL.toDetail({ kind: 'log', message: 'hi' }, 5000).time, '1970-01-01T00:00:05.000Z');
  assert.equal(SL.toDetail({ stacktrace: 'one line' }).stacktrace, 'one line');
});

test('detailTokens renders pretty JSON', () => {
  const v = { a: 1, b: [true, 'x"y'], c: {}, d: null };
  const toks = SL.detailTokens(v);
  assert.equal(toks.map(t => t.s).join(''), JSON.stringify(v, null, 2).replace('"c": {}', '"c": {}'));
  assert.deepEqual(
    toks.filter(t => t.t === 'key').map(t => t.s),
    ['"a"', '"b"', '"c"', '"d"'],
  );
  assert.ok(toks.some(t => t.t === 'boolean') && toks.some(t => t.t === 'number') && toks.some(t => t.t === 'null'));
});

test('Loki data source, log selector and Grafana sub path come from the plugin settings, with safe defaults', () => {
  const at = SL.buildLokiUrl('JKy1Vcajv5', 0, 1000, 10, { base: '/grafana', lokiUid: 'P8E80F9AEF21F6940', logSelector: '{app="web", source="faro"}' });
  assert.ok(at.startsWith('/grafana/api/datasources/proxy/uid/P8E80F9AEF21F6940/loki/api/v1/query_range?'));
  assert.equal(new URL(at, 'http://x').searchParams.get('query'), '{app="web", source="faro"} |= "session_id=JKy1Vcajv5" | logfmt | session_id="JKy1Vcajv5"');
  assert.equal(SL.lokiUidOf('../../api/admin'), 'loki');
  assert.equal(SL.lokiUidOf(undefined), 'loki');
  assert.equal(SL.logSelectorOf('{a="b"} | line_format "x"'), '{source="faro"}');
  assert.equal(SL.logSelectorOf('{a="`"}'), '{source="faro"}');
  assert.equal(SL.logSelectorOf(' {job="faro"} '), '{job="faro"}');
  assert.equal(SL.grafanaBaseOf('/api/plugin-proxy/telemetrykit-replay-app/player/'), '');
  assert.equal(SL.grafanaBaseOf('/grafana/api/plugin-proxy/telemetrykit-replay-app/player/'), '/grafana');
  assert.equal(SL.grafanaBaseOf('/replay/'), '');
  const explore = SL.exploreUrl('JKy1Vcajv5', { base: '/g', lokiUid: 'abc', logSelector: '{job="faro"}' });
  assert.ok(explore.startsWith('/g/explore?schemaVersion=1&panes='));
  const panes = JSON.parse(decodeURIComponent(explore.split('panes=')[1]));
  assert.equal(panes.a.datasource, 'abc');
  assert.equal(panes.a.queries[0].expr, '{job="faro"} | logfmt | session_id="JKy1Vcajv5"');
});

test('ReplayAssets.rewriteCssUrls points unloadable CSS resources at an entry\'s CDN url', () => {
  const { rewriteCssUrls, cssResourceKey } = globalThis.ReplayAssets;
  const assets = { 'Icons-Regular': { url: 'https://cdn.example.com/icons@5.0.5/fonts/Icons-Regular.{ext}' } };
  const css =
    "@font-face{src:url(app://bundle/assets/Icons-Regular-Db9RwDq_.woff2) format('woff2'),url('app://bundle/assets/Icons-Regular-BKU1YPqI.ttf')}";
  assert.equal(
    rewriteCssUrls(css, assets),
    "@font-face{src:url('https://cdn.example.com/icons@5.0.5/fonts/Icons-Regular.woff2') format('woff2'),url('https://cdn.example.com/icons@5.0.5/fonts/Icons-Regular.ttf')}",
  );
  // loadable URLs, unknown names and unsafe entry urls stay as recorded
  const keep = "a{background:url(https://example.com/x.png)} b{background:url(data:image/png;base64,AA)} c{src:url(app://x/Other-abcdefgh.woff2)}";
  assert.equal(rewriteCssUrls(keep, assets), keep);
  const bad = { 'Icons-Regular': { url: "https://x/a');b:url('" } };
  assert.equal(rewriteCssUrls(css, bad), css);
  assert.equal(rewriteCssUrls(css, null), css);
  assert.deepEqual(cssResourceKey('app://bundle/assets/Icons-Regular-DocpuGSF.woff?v=1'), { key: 'Icons-Regular', ext: 'woff' });
  assert.equal(cssResourceKey('https://cdn/x.woff2'), null);
  assert.equal(cssResourceKey('relative/x.woff2'), null);
});

test('ReplayAssets.candidateKeys: named keys first, class matches only for blocked elements', () => {
  const { candidateKeys } = globalThis.ReplayAssets;
  const assets = {
    'app-logo': { file: 'logo.svg', classes: ['sidebar-logo'] },
    'user-avatar': { icon: 'profile', classes: ['avatar', 'panel-avatar'] },
    'no-classes': { file: 'x.svg' },
    broken: null,
  };
  const attrs = { 'data-tk-asset': 'camera-thumbnail', 'data-tk-id': 'monitor-1' };
  assert.deepEqual(candidateKeys(attrs, assets), ['camera-thumbnail', 'monitor-1']);
  // a blocked element: its own classes and its parent's, after the keys it names
  assert.deepEqual(candidateKeys(attrs, assets, { blocked: true, classes: ['avatar'], parentClasses: [] }), ['camera-thumbnail', 'monitor-1', 'user-avatar']);
  assert.deepEqual(candidateKeys({}, assets, { blocked: true, classes: [], parentClasses: ['sidebar-logo'] }), ['app-logo']);
  // not blocked: classes never match (a visible element keeps its own look)
  assert.deepEqual(candidateKeys({}, assets, { blocked: false, classes: ['avatar'], parentClasses: [] }), []);
  // a key named and matched by class is tried once
  assert.deepEqual(candidateKeys({ 'data-tk-asset': 'app-logo' }, assets, { blocked: true, classes: ['sidebar-logo'], parentClasses: [] }), ['app-logo']);
  assert.deepEqual(candidateKeys({ 'data-tk-asset': 7 }, null, { blocked: true, classes: ['avatar'] }), []);
});

test('ReplayTime: refresh intervals of Grafana\'s picker, anything else is off', () => {
  const { refreshMs, REFRESH_INTERVALS } = globalThis.ReplayTime;
  assert.deepEqual(REFRESH_INTERVALS, ['5s', '10s', '30s', '1m', '5m', '15m', '30m', '1h', '2h', '1d']);
  assert.equal(refreshMs('5s'), 5000);
  assert.equal(refreshMs('1m'), 60000);
  assert.equal(refreshMs('2h'), 7200000);
  assert.equal(refreshMs('1d'), 86400000);
  // too fast, unknown, malformed or missing: no auto refresh
  for (const v of ['1s', '7s', '0s', '30', 's', '1w', ' 5s', '', null, undefined, 5]) assert.equal(refreshMs(v), 0, String(v));
});

test('ReplayTime: relative ranges resolve against the time of each request', () => {
  const { resolveTime, isRelativeTime } = globalThis.ReplayTime;
  const now = Date.UTC(2026, 11, 17, 12, 0, 0);
  assert.equal(resolveTime('now-24h', now), '2026-12-16T12:00:00.000Z');
  assert.equal(resolveTime('now-7d', now), '2026-12-10T12:00:00.000Z');
  assert.equal(resolveTime('now-15m', now), '2026-12-17T11:45:00.000Z');
  assert.equal(resolveTime('now-2w', now), '2026-12-03T12:00:00.000Z');
  assert.equal(resolveTime('now', now), '2026-12-17T12:00:00.000Z');
  // absolute times and anything unknown pass through for the server to judge
  assert.equal(resolveTime('2026-12-01T00:00:00Z', now), '2026-12-01T00:00:00Z');
  assert.equal(resolveTime('now-5y', now), 'now-5y');
  assert.equal(resolveTime('', now), '');
  assert.equal(resolveTime(undefined, now), '');
  assert.ok(isRelativeTime('now-24h') && isRelativeTime('now'));
  assert.ok(!isRelativeTime('now+1h') && !isRelativeTime('2026-12-01') && !isRelativeTime(null));
});

test('sdkLabel: the version of a TelemetryKit client, the name too for another library, nothing when not sent', () => {
  const swift = { sdkName: 'telemetrykit-swift', sdkVersion: '0.12.1' };
  assert.equal(SL.sdkLabel(swift), '0.12.1');
  assert.equal(SL.sdkLabel(swift, true), 'telemetrykit-swift 0.12.1 · ');
  assert.equal(SL.sdkLabel({ sdkName: 'other', sdkVersion: '2' }), 'other 2');
  assert.equal(SL.sdkLabel({ app: 'demo' }), '');
  assert.equal(SL.sdkLabel({ app: 'demo' }, true), '');
});
