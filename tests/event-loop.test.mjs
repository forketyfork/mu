import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventLoopMonitor, SLEEP_BLOCK_THRESHOLD_MS } from '../src/event-loop-monitor.mjs';

test('event loop monitor warns once during a stall, reports long gaps, and rearms after recovery', () => {
  let blocked = false;
  let monotonicNow = 0;
  let wallNow = 1_800_000_000_000;
  const histogram = {
    max: 0,
    enable() {
      return true;
    },
    disable() {
      return true;
    },
    reset() {
      if (!blocked) this.max = 0;
    },
  };
  const warnings = [];
  const longBlocks = [];
  const monitor = createEventLoopMonitor({
    histogram,
    warn: (durationMs) => warnings.push(durationMs),
    onLongBlock: (block) => longBlocks.push(block),
    now: () => monotonicNow,
    wallNow: () => wallNow,
  });

  histogram.max = 999_999_999;
  monitor.sample();
  assert.deepEqual(warnings, []);
  assert.deepEqual(longBlocks, []);

  blocked = true;
  histogram.max = 1_100_000_000;
  monotonicNow = 1_100;
  wallNow += 1_100;
  monitor.sample();
  assert.deepEqual(warnings, [1100]);
  assert.deepEqual(longBlocks, []);

  histogram.max = (SLEEP_BLOCK_THRESHOLD_MS + 300) * 1_000_000;
  monotonicNow = SLEEP_BLOCK_THRESHOLD_MS + 1_400;
  wallNow += SLEEP_BLOCK_THRESHOLD_MS + 300;
  monitor.sample();
  assert.deepEqual(warnings, [1100]);
  assert.deepEqual(longBlocks, [
    {
      durationMs: SLEEP_BLOCK_THRESHOLD_MS + 300,
      startTime: 1100,
      endTime: SLEEP_BLOCK_THRESHOLD_MS + 1_400,
      wallStart: 1_800_000_000_000 + 1_100,
      wallEnd: 1_800_000_000_000 + 1_100 + SLEEP_BLOCK_THRESHOLD_MS + 300,
    },
  ]);

  histogram.max = (SLEEP_BLOCK_THRESHOLD_MS + 500) * 1_000_000;
  monitor.sample();
  assert.equal(longBlocks.length, 1, 'one event is reported while the loop remains blocked');

  blocked = false;
  histogram.max = 0;
  monitor.sample();
  blocked = true;
  histogram.max = 1_250_000_000;
  monitor.sample();
  assert.deepEqual(warnings, [1100, 1250]);
  assert.equal(longBlocks.length, 1);
  monitor.stop();
});
