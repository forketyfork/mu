import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

/** @typedef {Pick<ReturnType<typeof monitorEventLoopDelay>, 'max' | 'enable' | 'disable' | 'reset'>} EventLoopHistogram */
/** @typedef {{durationMs: number, startTime: number, endTime: number, wallStart: number, wallEnd: number}} EventLoopBlock */

const BLOCKED_THRESHOLD_NS = 1_000_000_000;
// Sleep-sized gaps are several minutes; shorter stalls keep their existing warning without a turn check.
export const SLEEP_BLOCK_THRESHOLD_MS = 5 * 60_000;

/**
 * @param {{
 *   histogram?: EventLoopHistogram,
 *   warn?: (durationMs: number) => void,
 *   onLongBlock?: (block: EventLoopBlock) => void,
 *   now?: () => number,
 *   wallNow?: () => number,
 * }} [options]
 */
export function createEventLoopMonitor({
  histogram = monitorEventLoopDelay({ resolution: 20 }),
  warn = (durationMs) => console.error(`${new Date().toISOString()} WARNING: event loop blocked for ${durationMs} ms`),
  onLongBlock = () => {},
  now = () => performance.now(),
  wallNow = () => Date.now(),
} = {}) {
  histogram.enable();
  let blocked = false;
  let longBlockReported = false;

  return {
    sample() {
      const durationNs = histogram.max;
      histogram.reset();
      if (durationNs > BLOCKED_THRESHOLD_NS) {
        const durationMs = Math.round(durationNs / 1_000_000);
        if (!blocked) warn(durationMs);
        blocked = true;
        if (durationNs > SLEEP_BLOCK_THRESHOLD_MS * 1_000_000 && !longBlockReported) {
          longBlockReported = true;
          const endTime = now();
          const wallEnd = wallNow();
          try {
            onLongBlock({
              durationMs,
              startTime: endTime - durationMs,
              endTime,
              wallStart: wallEnd - durationMs,
              wallEnd,
            });
          } catch (error) {
            console.error(`Event-loop block handler failed: ${error.message}`);
          }
        }
      } else {
        blocked = false;
        longBlockReported = false;
      }
    },
    stop() {
      histogram.disable();
    },
  };
}

/**
 * @param {{ histogram?: EventLoopHistogram, intervalMs?: number, warn?: (durationMs: number) => void, onLongBlock?: (block: EventLoopBlock) => void }} [options]
 */
export function startEventLoopMonitor({ intervalMs = 1000, ...options } = {}) {
  const monitor = createEventLoopMonitor(options);
  const timer = setInterval(() => monitor.sample(), intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    monitor.stop();
  };
}
