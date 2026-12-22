/* Periodically logs the workload of the process (event loop) together with the workload of the store, in one line. */

const winston = require('winston');
const { getLogger } = require('../logger');
const eventLoopMonitor = require('./eventLoopMonitor');
const errToMessages = require('./errToMessages');

const WORKLOAD_LOG_INTERVAL_MS = 60_000;
const SEVERITY = winston.config.syslog.levels; // lower number is more severe

/**
 * @typedef {Object} Workload
 * @property {string} level a syslog level: 'warning' when requests are delayed, 'notice' when a resource is nearly used up, 'info' otherwise
 * @property {string} message a summary for the log
 */

/**
 * @param {Array<function(): (Workload|undefined)>} sources each returns the workload of some subsystem, e.g. a store router
 * @param {number} [intervalMs]
 * @returns {{logWorkload: function(): Workload, stop: function()}}
 */
function startWorkloadLog (sources, intervalMs = WORKLOAD_LOG_INTERVAL_MS) {
  function logWorkload () {
    const workloads = [];
    for (const source of sources) {
      try {
        const workload = source();
        if (workload) { workloads.push(workload); }
      } catch (err) {
        workloads.push({ level: 'error', message: 'workload unavailable: ' + Array.from(errToMessages(err, new Set())).join(' ') });
      }
    }

    const eventLoop = eventLoopMonitor.getEventLoopMonitor().getStats();
    workloads.push({ level: eventLoop.state === 'ok' ? 'info' : 'warning', message: eventLoopMonitor.describeStats(eventLoop) });

    const level = workloads.map(workload => workload.level)
      .reduce((mostSevere, level) => (SEVERITY[level] ?? SEVERITY.info) < SEVERITY[mostSevere] ? level : mostSevere, 'info');
    const message = workloads.map(workload => workload.message).join('; ');
    getLogger()?.log(level, message);
    return { level, message };
  }

  const timer = setInterval(logWorkload, intervalMs).unref();

  return {
    logWorkload,
    stop: () => clearInterval(timer)
  };
}

module.exports = { startWorkloadLog, WORKLOAD_LOG_INTERVAL_MS };
