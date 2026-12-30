// Presses of the device's own buttons: from the session's log lines to the drawn device
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../public/session-logs.js';

const SL = globalThis.SessionLogs;
const B = globalThis.ReplayButtons;
const T0 = Date.UTC(2026, 11, 30, 12);
const line = (atMs, name, data = {}) => {
  const time = new Date(T0 + atMs).toISOString().replace('T', ' ').replace('Z', ' +0000 UTC');
  const extra = Object.entries(data).map(([k, v]) => ` event_data_${k}=${v}`);
  return ['0', `timestamp="${time}" kind=event event_name=${name}${extra.join('')}`];
};
const entries = (...lines) => SL.toEntries({ data: { result: [{ values: lines }] } });
const press = (atMs, button, action, more) => line(atMs, 'device_button', { button, action, ...more });

test('the log says in words what happened, and only what is known', () => {
  const text = (...a) => entries(line(0, ...a))[0].text;
  assert.equal(text('device_button', { button: 'volume_up', action: 'press', duration_ms: 90 }), 'Volume up: pressed');
  assert.equal(text('device_button', { button: 'stem_1', action: 'long_press', duration_ms: 1240 }), 'Button 1: long press (1.2 s)');
  assert.equal(text('device_button', { button: 'crown', action: 'turn', direction: 'down' }), 'Crown: turned down');
  assert.equal(text('device_button', { button: 'volume_down', action: 'volume_changed' }), 'Volume down: volume changed');
  assert.equal(text('app_left', { reason: 'screen_off' }), 'App left (screen off)');
  assert.equal(text('app_left'), 'App left');
  // unknown values stay as they came
  assert.equal(text('device_button', { button: 'constructor', action: 'press' }), 'device_button button=constructor action=press');
  assert.equal(text('device_button', { button: 'crown', action: 'x' }), 'device_button button=crown action=x');
});

test('a press begins when the button went down, a long press lasts as long as it was held', () => {
  const got = B.buttonPresses(
    entries(
      press(5000, 'volume_up', 'press', { duration_ms: 100 }),
      press(9000, 'stem_1', 'long_press', { duration_ms: 2000 }),
      press(8000, 'crown', 'turn', { direction: 'down' }),
      press(9500, 'volume_down', 'volume_changing'),
      line(9600, 'click', { element_id: 'x' }),
      press(9700, 'power', 'press'),
    ),
  );
  assert.deepEqual(
    got.map(p => [p.ts - T0, p.button, p.kind, p.ms, p.down]),
    [
      [4900, 'volume_up', 'tap', 0, false],
      [7000, 'stem_1', 'hold', 2000, false],
      [8000, 'crown', 'turn', 0, true],
      [9500, 'volume_down', 'hold', 1000, false],
    ],
  );
});

test('an absurd or broken duration does no harm', () => {
  const [a, b, c] = B.buttonPresses(entries(press(0, 'volume_up', 'long_press', { duration_ms: 'NaN' }), press(1, 'volume_up', 'press', { duration_ms: -5 }), press(99999, 'volume_up', 'long_press', { duration_ms: 1e12 })));
  assert.deepEqual([a.ms, b.ts - T0, c.ms], [1000, 1, 10000]);
});

test('presses show while the replay passes them, not on a seek or backwards', () => {
  const presses = [100, 200, 5000].map(ts => ({ ts }));
  const at = (from, to, skipping) => B.pressesBetween(presses, from, to, skipping).map(p => p.ts);
  assert.deepEqual(at(90, 100), [100]);
  assert.deepEqual(at(100, 210), [200]);
  assert.deepEqual(at(210, 90), []);
  assert.deepEqual(at(0, 6000), []);
  assert.deepEqual(at(0, 6000, true), [5000]);
});

test('each button has its drawn element, and none is made up', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const player = fs.readFileSync(new URL('../public/player.js', import.meta.url), 'utf8');
  const known = [
    ['phone', 'volume_up'],
    ['phone', 'volume_down'],
    ['watch-round', 'crown'],
    ['watch-round', 'stem_primary'],
    ['watch-round', 'stem_1'],
    ['watch-round', 'stem_2'],
    ['watch-square', 'crown'],
    ['watch-square', 'stem_1'],
  ];
  for (const [device, button] of known) {
    const name = B.buttonClass(device, button);
    assert.ok(html.includes(`.${name} `) && player.includes(name), `${device} ${button}`);
  }
  assert.equal(B.buttonClass('phone', 'crown'), null);
  assert.equal(B.buttonClass('watch-round', 'volume_up'), null);
  assert.equal(B.buttonClass('watch-round', 'stem_3'), null);
  assert.equal(B.buttonClass(null, 'crown'), null);
});
