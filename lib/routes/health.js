const eventLoopMonitor = require('../util/eventLoopMonitor');

eventLoopMonitor.getEventLoopMonitor(); // starts measuring when the app is created, not at the first request

/**
 * Health check for load balancers & orchestrators: status 200 and body "ok" when the event loop is keeping up.
 * Status 200 and body "blocked" when the event loop lag is high but utilization is not (investigate).
 * Status 503 and body "saturated" when the event-loop utilization is high and lag is noticeable.
 */
module.exports = function health (_req, res) {
  const { state } = eventLoopMonitor.getEventLoopMonitor().getStats();
  res.set('Cache-Control', 'no-store');
  res.status(['ok', 'blocked'].includes(state) ? 200 : 503).type('text/plain').send(state);
  // Kubernetes httpGet probes only check the HTTP status code.
};
