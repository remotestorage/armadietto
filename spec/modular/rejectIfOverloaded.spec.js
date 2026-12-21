/* eslint-env mocha, chai, node */
/* eslint-disable no-unused-expressions */

const chai = require('chai');
const expect = chai.expect;
chai.use(require('chai-http'));
chai.use(require('chai-spies'));
const { configureLogger } = require('../../lib/logger');
const { mockAccountFactory } = require('../util/mockAccount');
const callMiddleware = require('../util/callMiddleware');
const eventLoopMonitor = require('../../lib/util/eventLoopMonitor');
const { createEventLoopMonitor, classify, describeStats } = eventLoopMonitor;
const rejectIfOverloaded = require('../../lib/middleware/rejectIfOverloaded');

const OK = { utilization: 0.75, p50LagMs: 45, p99LagMs: 200, maxLagMs: 225, state: 'ok' };
const SATURATED = { utilization: 0.91, p50LagMs: 55, p99LagMs: 100, maxLagMs: 150, state: 'saturated' };
const BLOCKED = { utilization: 0.30, p50LagMs: 10, p99LagMs: 200, maxLagMs: 275, state: 'blocked' };

function busyWait (ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* blocks the event loop */ }
}

function pause (ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function stubProcessMonitor (stats) {
  chai.spy.on(eventLoopMonitor, 'getEventLoopMonitor', () => ({ getStats: () => stats }));
}

describe('event loop monitor', function () {
  describe('classify', function () {
    it('is ok when idle', function () {
      expect(classify({ utilization: 0.05, p50LagMs: 0, maxLagMs: 3 })).to.equal('ok');
    });

    it('is ok when busy but keeping up', function () {
      expect(classify({ utilization: 0.95, p50LagMs: 10, maxLagMs: 40 })).to.equal('ok');
    });

    it('is saturated when busy with steadily elevated lag', function () {
      expect(classify({ utilization: 0.95, p50LagMs: 60, maxLagMs: 200 })).to.equal('saturated');
    });

    it('is blocked, not saturated, when mostly idle but with a long lag', function () {
      expect(classify({ utilization: 0.4, p50LagMs: 0, maxLagMs: 800 })).to.equal('blocked');
    });

    it('is blocked when elevated lag is not accompanied by high utilization', function () {
      expect(classify({ utilization: 0.5, p50LagMs: 600, maxLagMs: 600 })).to.equal('blocked');
    });
  });

  describe('describeStats', function () {
    it('summarizes utilization and lag', function () {
      expect(describeStats(SATURATED)).to.equal('event loop: 91% busy, lag p50 55 ms, p99 100 ms, max 150 ms');
    });
  });

  describe('measurement', function () {
    this.timeout(10_000);
    let monitor;
    let samples;

    beforeEach(function () {
      samples = [];
      monitor = createEventLoopMonitor({ windowMs: 60_000, resolutionMs: 10, onSample: (stats, previous) => samples.push([stats, previous]) });
    });

    afterEach(function () {
      monitor.stop();
    });

    it('starts out ok', function () {
      expect(monitor.getStats().state).to.equal('ok');
    });

    it('reports an idle loop as ok', async function () {
      await pause(300);
      const stats = monitor.sample();

      expect(stats.state).to.equal('ok');
      expect(stats.utilization).to.be.below(0.5);
      expect(stats.maxLagMs).to.be.below(100);
      expect(monitor.getStats()).to.equal(stats);
    });

    it('reports a single long synchronous task as blocked', async function () {
      await pause(50);
      monitor.sample();
      setTimeout(busyWait, 20, 700);
      await pause(300); // lets the delay histogram record the block

      const stats = monitor.sample();
      expect(stats.state).to.equal('blocked');
      expect(stats.maxLagMs).to.be.at.least(500);
    });

    it('reports continuous work with elevated lag as saturated', async function () {
      monitor.sample();
      await new Promise(resolve => {
        const stop = Date.now() + 1000;
        (function chunk () {
          busyWait(80);
          if (Date.now() < stop) { setImmediate(chunk); } else { setTimeout(resolve, 1); }
        })();
      });

      const stats = monitor.sample();
      expect(stats.state).to.equal('saturated');
      expect(stats.utilization).to.be.at.least(0.9);
      expect(stats.p50LagMs).to.be.at.least(50);
    });

    it('passes the new and previous stats to onSample', async function () {
      const first = monitor.sample();
      const second = monitor.sample();

      expect(samples).to.have.length(2);
      expect(samples[1][0]).to.equal(second);
      expect(samples[1][1]).to.equal(first);
    });
  });
});

describe('rejectIfOverloaded', function () {
  before(function () {
    configureLogger({ stdout: [], log_files: [] });
  });

  afterEach(function () {
    chai.spy.restore();
  });

  async function callRejectIfOverloaded () {
    return callMiddleware(rejectIfOverloaded, { method: 'GET', url: '/storage/alice/cat/doc' });
  }

  it('passes requests when the event loop is ok', async function () {
    stubProcessMonitor(OK);
    const [, res, next] = await callRejectIfOverloaded();

    expect(next).to.have.been.called.once;
    expect(res.statusCode).not.to.equal(503);
  });

  it('passes requests when the event loop is only occasionally blocked', async function () {
    stubProcessMonitor(BLOCKED);
    const [, res, next] = await callRejectIfOverloaded();

    expect(next).to.have.been.called.once;
    expect(res.statusCode).not.to.equal(503);
  });

  it('rejects requests with 503 and Retry-After when the event loop is saturated', async function () {
    stubProcessMonitor(SATURATED);
    const [, res, next] = await callRejectIfOverloaded();

    expect(next).not.to.have.been.called();
    expect(res.statusCode).to.equal(503);
    expect(res._getData()).to.equal('server overloaded');
    const retryAfter = Number(res.get('Retry-After'));
    expect(retryAfter).to.be.within(5.5, 10.5);
    expect(Array.from(res.logNotes).join(' ')).to.contain('91% busy');
  });

  it('passes requests if the monitor fails', async function () {
    chai.spy.on(eventLoopMonitor, 'getEventLoopMonitor', () => { throw new Error('broken'); });
    const [, res, next] = await callRejectIfOverloaded();

    expect(next).to.have.been.called.once;
    expect(res.statusCode).not.to.equal(503);
  });

  describe('healthcheck endpoint', function () {
    before(async function () {
      this.app = await require('../../lib/appFactory')({
        hostIdentity: 'autotest.org',
        jwtSecret: 'swordfish',
        accountMgr: mockAccountFactory('autotest.org'),
        storeRouter: (_req, res, _next) => res.status(200).end()
      });
      this.app.locals.title = 'Test Armadietto';
      this.app.locals.signup = false;
    });

    it('reports health "ok" when the event loop is ok', async function () {
      stubProcessMonitor(OK);
      const res = await chai.request(this.app).get('/health');

      expect(res).to.have.status(200);
      expect(res).to.have.header('Content-Type', /^text\/plain/);
      expect(res).to.have.header('Cache-Control', 'no-store');
      expect(res.text).to.equal('ok');
    });

    it('reports health "blocked" with status 200 when the event loop is blocked', async function () {
      stubProcessMonitor(BLOCKED);
      const res = await chai.request(this.app).get('/health');

      expect(res).to.have.status(200);
      expect(res).to.have.header('Content-Type', /^text\/plain/);
      expect(res.text).to.equal('blocked');
    });

    it('reports health "saturated" with status 503 when the event loop is saturated', async function () {
      stubProcessMonitor(SATURATED);
      const res = await chai.request(this.app).get('/health');

      expect(res).to.have.status(503);
      expect(res).to.have.header('Content-Type', /^text\/plain/);
      expect(res.text).to.equal('saturated');
    });

    it('rejects storage requests when saturated', async function () {
      stubProcessMonitor(SATURATED);
      const res = await chai.request(this.app).get('/storage/alice/cat/doc');

      expect(res).to.have.status(503);
      expect(res).to.have.header('Retry-After');
    });

    it('passes storage requests to later routers when not saturated', async function () {
      stubProcessMonitor(BLOCKED);
      const res = await chai.request(this.app).options('/storage/alice/cat/doc')
        .set('Origin', 'https://app.example.com').set('Access-Control-Request-Method', 'GET');

      expect(res.status).not.to.equal(503);
    });
  });
});
