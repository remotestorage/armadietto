const eventLoopMonitor = require('../util/eventLoopMonitor');
const errToMessages = require('../util/errToMessages');

eventLoopMonitor.getEventLoopMonitor(); // starts measuring when the app is created, not at the first request

/**
 * Rejects requests while this process's event loop is saturated (busy nearly all the time, with steadily elevated lag).
 * A loop that is only occasionally blocked by synchronous code is not grounds for rejection; shedding load doesn't fix that.
 */
module.exports = function rejectIfOverloaded (req, res, next) {
  try {
    const stats = eventLoopMonitor.getEventLoopMonitor().getStats();
    if (stats.state === 'saturated') {
      // the next sample is at most one window away; jitter spreads out the retries
      const windowS = eventLoopMonitor.WINDOW_MS / 1000;
      const retryAfter = Math.round(Math.max(100 * stats.p50LagMs / 1000, windowS) + Math.random() * windowS);
      res.logNotes.add(`${eventLoopMonitor.describeStats(stats)}; retry-after ${retryAfter}s`);
      res.set({ 'Retry-After': retryAfter });
      return res.status(503).type('text/plain').send('server overloaded');
    }
  } catch (err) {
    errToMessages(err, res.logNotes);
    // If there's a programming error, we can't actually know whether to reject requests, so this defaults to pass.
  }
  next();
};
