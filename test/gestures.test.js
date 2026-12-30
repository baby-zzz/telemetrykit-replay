// Gestures on the screen: from rrweb's touch events to the fingers drawn at a moment
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../public/session-logs.js';

const { readGestures, fingersAt, eventKey } = globalThis.ReplayGestures;
const touch = (timestamp, type, x, y, pointer) => ({ type: 3, timestamp, data: { source: 2, type, id: 7, x, y, pointerType: 2, ...(pointer === undefined ? {} : { pointer }) } });
const move = (timestamp, pointer, ...points) => ({ type: 3, timestamp, data: { source: 6, pointer, positions: points.map(([timeOffset, x, y]) => ({ timeOffset, x, y, id: 7 })) } });
const [START, CLICK, END] = [7, 2, 9];

test('a tap stays a tap, shown once', () => {
  const events = [touch(1000, START, 50, 50, 0), touch(1090, END, 51, 50, 0), touch(1090, CLICK, 51, 50, 0)];
  const { gestures, covered } = readGestures(events);
  assert.deepEqual(gestures, []);
  // the end shows nothing anyway
  assert.deepEqual(events.map(e => covered.has(eventKey(e))), [false, false, true]);
});

test('a swipe moves along its path, leaves a trail and fades', () => {
  const events = [touch(1000, START, 0, 0, 0), move(1300, 0, [-200, 100, 0], [0, 100, 100]), touch(1300, END, 100, 100, 0)];
  const { gestures, covered } = readGestures(events);
  assert.equal(gestures[0].kind, 'drag');
  assert.ok(covered.has(eventKey(events[0])));
  assert.deepEqual(fingersAt(gestures, 999), []);
  const [half] = fingersAt(gestures, 1200);
  assert.deepEqual([half.x, half.y, half.opacity], [100, 50, 1]);
  assert.deepEqual(half.trail, [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }]);
  assert.equal(fingersAt(gestures, 1475)[0].opacity, 0.5);
  assert.deepEqual(fingersAt(gestures, 1700), []);
});

test('a pinch is two fingers, each with its own time', () => {
  const events = [
    touch(0, START, 100, 100, 0),
    touch(50, START, 200, 100, 1),
    move(400, 0, [-200, 80, 100], [0, 40, 100]),
    move(400, 1, [-200, 220, 100], [0, 260, 100]),
    touch(400, END, 40, 100, 0),
    touch(450, END, 260, 100, 1),
  ];
  const { gestures } = readGestures(events);
  assert.equal(gestures.length, 1);
  assert.equal(gestures[0].kind, 'multi');
  assert.equal(fingersAt(gestures, 20).length, 1);
  assert.deepEqual(fingersAt(gestures, 400).map(f => f.x), [40, 260]);
});

test('a long press is held, not a tap', () => {
  const { gestures } = readGestures([touch(0, START, 5, 5, 0), touch(1500, END, 6, 5, 0)]);
  assert.equal(gestures[0].kind, 'hold');
  assert.equal(fingersAt(gestures, 500)[0].held, 0.5);
  assert.deepEqual(fingersAt(gestures, 1400)[0], { x: 5 + 1400 / 1500, y: 5, trail: [], held: 1, opacity: 1 });
});

test('older recordings: a straight line on Android, taps as before on iPhone', () => {
  assert.equal(readGestures([touch(0, START, 0, 0), touch(200, END, 0, 300)]).gestures[0].kind, 'drag');
  const iphone = [touch(10, START, 5, 5), touch(10, CLICK, 5, 5), touch(10, END, 5, 5)];
  const { gestures, covered } = readGestures(iphone);
  assert.deepEqual(gestures, []);
  assert.equal(covered.has(eventKey(iphone[0])), false);
});

test('missing ends, other events and broken values do no harm', () => {
  assert.deepEqual(readGestures([null, {}, touch(1, END, 1, 1, 0), move(2, 0, [0, 1, 1]), touch(3, START, 'a', 1, 0), touch(4, CLICK, 1, 1, 0)]).gestures, []);
  const mouse = { type: 3, timestamp: 1, data: { source: 2, type: 2, id: 1, x: 1, y: 1 } };
  assert.equal(readGestures([mouse]).covered.size, 0);
  const lost = readGestures([touch(0, START, 0, 0, 0), move(100, 0, [0, 90, 0]), touch(5000, START, 0, 0, 0), touch(5050, END, 0, 0, 0)]);
  assert.deepEqual(lost.gestures.map(g => [g.start, g.end]), [[0, 100]]);
});
