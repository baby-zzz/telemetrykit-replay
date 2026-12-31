// The device frame around a native recording, and the session fields that choose it
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../public/session-logs.js';
import { deviceMeta, sdkMeta } from '../lib.js';

const D = globalThis.ReplayDevice;
const WF = globalThis.ReplayWireframe;
const round = { width: 227, height: 227 };
const square = { width: 198, height: 242 };

test('deviceMeta keeps the known values only', () => {
  assert.deepEqual(deviceMeta({ formFactor: 'watch', screenShape: 'round' }), { formFactor: 'watch', screenShape: 'round' });
  assert.deepEqual(deviceMeta({ formFactor: '<b>', screenShape: ['round'] }), {});
  assert.deepEqual(deviceMeta(null), {});
});

test('sdkMeta keeps a library name and version, or neither', () => {
  assert.deepEqual(sdkMeta({ sdkName: 'telemetrykit-swift', sdkVersion: '0.12.1' }), { sdkName: 'telemetrykit-swift', sdkVersion: '0.12.1' });
  for (const bad of [null, {}, { sdkName: 'telemetrykit-swift' }, { sdkVersion: '1' }, { sdkName: '<b>', sdkVersion: '1' }, { sdkName: 'x', sdkVersion: ['1'] }, { sdkName: 'x', sdkVersion: '1'.repeat(65) }]) {
    assert.deepEqual(sdkMeta(bad), {});
  }
});

test('deviceFrame: a watch by its form factor, round or square', () => {
  assert.equal(D.deviceFrame({ platform: 'android', formFactor: 'watch', screenShape: 'round' }, round), 'watch-round');
  assert.equal(D.deviceFrame({ platform: 'ios', formFactor: 'watch', screenShape: 'square' }, square), 'watch-square');
  assert.equal(D.deviceFrame({ platform: 'wearos', formFactor: 'watch' }, round), 'watch-round');
  assert.equal(D.deviceFrame({ platform: 'watchos', formFactor: 'watch' }, square), 'watch-square');
});

test('deviceFrame: phones keep their frame, also in a small window, and web recordings have none', () => {
  assert.equal(D.deviceFrame({ platform: 'android' }, { width: 412, height: 915 }), 'phone');
  assert.equal(D.deviceFrame({ platform: 'android' }, round), 'phone');
  assert.equal(D.deviceFrame({ platform: 'desktop' }, { width: 1280, height: 800 }), null);
  assert.equal(D.deviceFrame(undefined, undefined), null);
});

test('watchDevice agrees with the frame in the stylesheet', () => {
  const css = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const rule = name => new RegExp(`\\n {6}\\${name} \\{([^}]*)\\}`).exec(css)[1];
  const num = (body, prop) => Number(new RegExp(`(?:^|\\s)${prop}:\\s*([\\d.]+)cqw`).exec(body)[1]);
  const pad = num(rule('.watch-frame'), 'padding');
  const roundScreen = 100 - 2 * num(rule('.watch-frame'), 'left') - 2 * pad - 2 * num(rule('.watch-screen'), 'border');
  const squareScreen = 100 - 2 * num(rule('.watch-device-square .watch-frame'), 'left') - 2 * pad - 2 * num(rule('.watch-device-square .watch-screen'), 'border-width');
  assert.ok(Math.abs(D.watchDevice('watch-round', roundScreen).width - 100) < 1e-6);
  assert.ok(Math.abs(D.watchDevice('watch-square', squareScreen).width - 100) < 1e-6);
});

test('watchScale enlarges a small screen, never past the space or twice its size', () => {
  assert.equal(D.watchScale('watch-round', round, 5000, 5000), 2);
  const s = D.watchScale('watch-square', square, 1000, 400);
  assert.ok(Math.abs(D.watchDevice('watch-square', square.width * s).height - 400) < 1e-6);
});

test('wireframe sizes follow a watch screen', () => {
  assert.equal(WF.isFullScreen({ width: 227, height: 227 }, round), true);
  assert.equal(WF.isFullScreen({ width: 227, height: 60 }, round), false);
  assert.equal(WF.isFullScreen({ width: 227, height: 227 }), false);
  assert.equal(WF.isFullScreen({ width: 300, height: 500 }, { width: 412, height: 915 }), true);
  assert.equal(WF.isChipRow({ width: 145, height: 40 }, round), false);
  assert.equal(WF.isChipRow({ width: 145, height: 40 }, { width: 412, height: 915 }), true);
});
