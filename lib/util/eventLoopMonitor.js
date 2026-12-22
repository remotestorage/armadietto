/* Measures whether *this* Node process is keeping up, using event-loop lag & utilization.
 * Unlike os.loadavg(), this ignores other processes & containers on the host, and processes waiting on disk. */

const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

const WINDOW_MS = 5_000;
const RESOLUTION_MS = 20;
// High utilization with steadily elevated lag: the process is saturated, so shedding requests helps.
const SATURATED_UTILIZATION = 0.9;
const SATURATED_P50_LAG_MS = 50;
// A long lag without saturation: some synchronous code path blocks the loop. Shedding requests doesn't help.
const BLOCKED_MAX_LAG_MS = 250;

/**
 * @typedef {Object} EventLoopStats
 * @property {number} utilization fraction of the window the event loop was busy (0–1)
 * @property {number} p50LagMs median delay of the event loop, beyond the timer resolution
 * @property {number} p99LagMs
 * @property {number} maxLagMs
 * @property {'ok'|'saturated'|'blocked'} state
 */

/**
 * @param {{utilization: number, p50LagMs: number, maxLagMs: number}} stats
 * @returns {'ok'|'saturated'|'blocked'}
 */
function classify ({ utilization, p50LagMs, maxLagMs }) {
  if (utilization >= SATURATED_UTILIZATION && p50LagMs >= SATURATED_P50_LAG_MS) {
    return 'saturated';
  } else if (maxLagMs >= BLOCKED_MAX_LAG_MS) {
    return 'blocked';
  } else {
    return 'ok';
  }
}

/**
 * Samples the event loop every windowMs. A sample can also be taken by calling sample().
 * @param {Object} [options]
 * @param {number} [options.windowMs]
 * @param {number} [options.resolutionMs] how often the delay histogram checks the loop
 * @param {function(EventLoopStats, EventLoopStats)} [options.onSample] called with new & previous stats
 */
function createEventLoopMonitor ({ windowMs = WINDOW_MS, resolutionMs = RESOLUTION_MS, onSample } = {}) {
  const histogram = monitorEventLoopDelay({ resolution: resolutionMs });
  histogram.enable();
  let previousELU = performance.eventLoopUtilization();
  /** @type {EventLoopStats} */
  let stats = { utilization: 0, p50LagMs: 0, p99LagMs: 0, maxLagMs: 0, state: 'ok' };

  // Histogram values are the whole interval between checks, so the resolution is subtracted.
  const lagMs = nanoseconds => Math.max(Math.round(nanoseconds / 1e6 - resolutionMs), 0);

  /** @returns {EventLoopStats} */
  function sample () {
    const currentELU = performance.eventLoopUtilization();
    const { utilization } = performance.eventLoopUtilization(currentELU, previousELU);
    previousELU = currentELU;
    const newStats = {
      utilization,
      p50LagMs: lagMs(histogram.percentile(50)),
      p99LagMs: lagMs(histogram.percentile(99)),
      maxLagMs: lagMs(histogram.max)
    };
    newStats.state = classify(newStats);
    histogram.reset();
    const previousStats = stats;
    stats = newStats;
    onSample?.(newStats, previousStats);
    return newStats;
  }

  const timer = setInterval(sample, windowMs).unref();

  return {
    /** @returns {EventLoopStats} the most recent sample */
    getStats: () => stats,
    sample,
    stop () {
      clearInterval(timer);
      histogram.disable();
    }
  };
}

/**
 * @param {EventLoopStats} stats
 * @returns {string}
 */
function describeStats ({ utilization, p50LagMs, p99LagMs, maxLagMs }) {
  return `event loop: ${Math.round(utilization * 100)}% busy, lag p50 ${p50LagMs} ms, p99 ${p99LagMs} ms, max ${maxLagMs} ms`;
}

function logProblemsAndRecovery (stats, previousStats) {
  const { getLogger } = require('../logger'); // required here, so the logger can be configured first
  const logger = getLogger();
  if (!logger) { return; }
  if (stats.state === 'saturated') {
    logger.warning(`saturated — rejecting requests: ${describeStats(stats)}`);
  } else if (stats.state === 'blocked') {
    logger.warning(`synchronous code blocked the event loop: ${describeStats(stats)}`);
  } else if (previousStats.state !== 'ok') {
    logger.notice(`no longer ${previousStats.state}: ${describeStats(stats)}`);
  }
}

let processMonitor;
/** @returns {{getStats: function(): EventLoopStats, sample: function(): EventLoopStats, stop: function()}} the monitor for this process */
function getEventLoopMonitor () {
  processMonitor ||= createEventLoopMonitor({ onSample: logProblemsAndRecovery });
  return processMonitor;
}

module.exports = { getEventLoopMonitor, createEventLoopMonitor, classify, describeStats, WINDOW_MS };
