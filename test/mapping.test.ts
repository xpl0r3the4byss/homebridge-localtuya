import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  brightnessDpToPercent, CLOCKWISE, COUNTER_CLOCKWISE, directionToHomeKit, homeKitToDirection,
  percentToBrightnessDp, percentToSpeed, snapshotToHomeKit, speedToPercent,
} from '../src/mapping.js';

test('every speed survives the round trip', () => {
  for (let speed = 1; speed <= 6; speed++) {
    assert.equal(percentToSpeed(speedToPercent(speed)), speed);
  }
});

test('speed edge values', () => {
  assert.equal(percentToSpeed(1), 1);
  assert.equal(percentToSpeed(0), 1);
  assert.equal(percentToSpeed(100), 6);
  assert.equal(percentToSpeed(50), 3);
  assert.equal(speedToPercent(6), 100);
  assert.equal(speedToPercent(1), 17);
});

test('brightness mapping and edges', () => {
  assert.equal(percentToBrightnessDp(1), 10);
  assert.equal(percentToBrightnessDp(100), 1000);
  assert.equal(percentToBrightnessDp(50), 500);
  assert.equal(percentToBrightnessDp(0), 10);
  assert.equal(brightnessDpToPercent(10), 1);
  assert.equal(brightnessDpToPercent(1000), 100);
  assert.equal(brightnessDpToPercent(5), 1);
  for (let p = 1; p <= 100; p++) {
    assert.equal(brightnessDpToPercent(percentToBrightnessDp(p)), p);
  }
});

test('direction mapping', () => {
  assert.equal(directionToHomeKit('forward'), COUNTER_CLOCKWISE);
  assert.equal(directionToHomeKit('reverse'), CLOCKWISE);
  assert.equal(homeKitToDirection(COUNTER_CLOCKWISE), 'forward');
  assert.equal(homeKitToDirection(CLOCKWISE), 'reverse');
});

test('snapshot conversion uses safe defaults and ignores other data points', () => {
  assert.deepEqual(snapshotToHomeKit({}), {
    fanActive: 0, fanSpeedPercent: 17, fanDirection: COUNTER_CLOCKWISE, lightOn: false, lightBrightnessPercent: 1,
  });
  const s = snapshotToHomeKit({ '20': true, '22': 500, '51': true, '53': 3, '54': 'reverse', '57': 'x' });
  assert.deepEqual(s, { fanActive: 1, fanSpeedPercent: 50, fanDirection: CLOCKWISE, lightOn: true, lightBrightnessPercent: 50 });
});
