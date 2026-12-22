/* eslint-env mocha, chai, node */
/* eslint-disable no-unused-expressions */

const chai = require('chai');
const expect = chai.expect;
chai.use(require('chai-spies'));
const { configureLogger, getLogger } = require('../../lib/logger');
const { mockAccountFactory } = require('../util/mockAccount');
const eventLoopMonitor = require('../../lib/util/eventLoopMonitor');
const { startWorkloadLog } = require('../../lib/util/workloadLog');

const EVENT_LOOP_OK = { utilization: 0.85, p50LagMs: 55, p99LagMs: 200, maxLagMs: 225, state: 'ok' };
const EVENT_LOOP_OK_TEXT = 'event loop: 85% busy, lag p50 55 ms, p99 200 ms, max 225 ms';
const EVENT_LOOP_SATURATED = { utilization: 0.91, p50LagMs: 55, p99LagMs: 150, maxLagMs: 200, state: 'saturated' };
const EVENT_LOOP_BLOCKED = { utilization: 0.10, p50LagMs: 0, p99LagMs: 225, maxLagMs: 275, state: 'blocked' };

describe('workload log', function () {
  let workloadLog;
  let log;

  before(function () {
    configureLogger({ stdout: [], log_files: [] });
  });

  beforeEach(function () {
    stubEventLoop(EVENT_LOOP_OK);
    log = chai.spy.on(getLogger(), 'log', () => {});
  });

  afterEach(function () {
    workloadLog?.stop();
    workloadLog = undefined;
    chai.spy.restore();
  });

  function stubEventLoop (stats) {
    chai.spy.restore(eventLoopMonitor);
    chai.spy.on(eventLoopMonitor, 'getEventLoopMonitor', () => ({ getStats: () => stats }));
  }

  it('logs just the event loop when there are no other sources', function () {
    workloadLog = startWorkloadLog([]);
    const workload = workloadLog.logWorkload();

    expect(workload).to.deep.equal({ level: 'info', message: EVENT_LOOP_OK_TEXT });
    expect(log).to.have.been.called.once.with('info', EVENT_LOOP_OK_TEXT);
  });

  it('logs the store workload, then the event loop, in one line', function () {
    workloadLog = startWorkloadLog([() => ({ level: 'info', message: 'S3 sockets: 1/50 in use' })]);
    workloadLog.logWorkload();

    expect(log).to.have.been.called.once.with('info', 'S3 sockets: 1/50 in use; ' + EVENT_LOOP_OK_TEXT);
  });

  it('skips a source that reports nothing, such as a store router without workload()', function () {
    const storeRouter = {};
    workloadLog = startWorkloadLog([() => storeRouter.workload?.()]);
    workloadLog.logWorkload();

    expect(log).to.have.been.called.once.with('info', EVENT_LOOP_OK_TEXT);
  });

  it('logs at the most severe level of the sources', function () {
    workloadLog = startWorkloadLog([
      () => ({ level: 'notice', message: 'a' }),
      () => ({ level: 'warning', message: 'b' }),
      () => ({ level: 'info', message: 'c' })
    ]);
    workloadLog.logWorkload();

    expect(log).to.have.been.called.once.with('warning', 'a; b; c; ' + EVENT_LOOP_OK_TEXT);
  });

  for (const eventLoop of [EVENT_LOOP_SATURATED, EVENT_LOOP_BLOCKED]) {
    it(`logs at warning level when the event loop is ${eventLoop.state}`, function () {
      stubEventLoop(eventLoop);
      workloadLog = startWorkloadLog([() => ({ level: 'info', message: 'store ok' })]);
      const workload = workloadLog.logWorkload();

      expect(workload.level).to.equal('warning');
      expect(workload.message).to.equal('store ok; ' + eventLoopMonitor.describeStats(eventLoop));
    });
  }

  it('still logs the event loop when a source throws', function () {
    workloadLog = startWorkloadLog([() => { throw new Error('broken'); }]);
    const workload = workloadLog.logWorkload();

    expect(workload.level).to.equal('error');
    expect(workload.message).to.match(/^workload unavailable: .*broken.*; event loop: /);
  });

  it('logs periodically', async function () {
    workloadLog = startWorkloadLog([], 20);
    await new Promise(resolve => setTimeout(resolve, 70));

    expect(log).to.have.been.called.min(2);
  });

  describe('in the app', function () {
    it("includes the store router's workload", async function () {
      const storeRouter = (_req, _res, next) => next();
      storeRouter.workload = () => ({ level: 'notice', message: 'files: 9/10 open' });
      const app = await require('../../lib/appFactory')({
        hostIdentity: 'autotest.org',
        jwtSecret: 'swordfish',
        accountMgr: mockAccountFactory('autotest.org'),
        storeRouter
      });
      workloadLog = app.get('workloadLog');

      expect(workloadLog.logWorkload()).to.deep.equal({ level: 'notice', message: 'files: 9/10 open; ' + EVENT_LOOP_OK_TEXT });
    });
  });
});
