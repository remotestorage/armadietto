/* eslint-env mocha */
const chai = require('chai');
const expect = chai.expect;
chai.use(require('chai-spies'));
const { S3Client } = require('@aws-sdk/client-s3');
const s3StoreHandler = require('../../lib/routes/S3_store_router');
const callMiddleware = require('../util/callMiddleware');
const express = require('express');
const { once } = require('node:events');
const { mock } = require('node:test');
const { Readable } = require('node:stream');
const { configureLogger, getLogger } = require('../../lib/logger');

describe('S3 store router with malformed backend ETags', function () {
  const storedETag = 'W/ABC123';
  let originalSend;
  let handler;

  before(function () {
    originalSend = S3Client.prototype.send;
    S3Client.prototype.send = async function (command) {
      switch (command.constructor.name) {
        case 'CreateBucketCommand': return {};
        case 'ListBucketsCommand': return { Buckets: [] };
        case 'ListObjectsV2Command':
          return {
            Contents: [{ Key: 'remoteStorageBlob/cat/doc', ETag: storedETag }],
            IsTruncated: false
          };
        case 'DeleteObjectsCommand': return { Deleted: command.input.Delete.Objects };
        default: throw new Error(`Unexpected command: ${command.constructor.name}`);
      }
    };
    handler = s3StoreHandler({ endPoint: 'http://localhost:9000', userNameSuffix: '-test.invalid' });
  });

  after(function () {
    S3Client.prototype.send = originalSend;
  });

  it('accepts a normalized If-Match for an unquoted weak backend ETag', async function () {
    const [, response] = await callMiddleware(handler, {
      method: 'DELETE',
      url: '/alice/cat/doc',
      headers: { 'If-Match': 'W/"abc123"' }
    });

    expect(response.statusCode).to.equal(204);
  });

  it('normalizes the ETag in a successful DELETE response', async function () {
    const [, response] = await callMiddleware(handler, {
      method: 'DELETE',
      url: '/alice/cat/doc'
    });

    expect(response.statusCode).to.equal(204);
    expect(response.get('ETag')).to.equal('W/"abc123"');
  });
});

describe('S3 store router conditional PUT', function () {
  let originalSend;
  let handler;
  let storedETag;
  let putInputs;
  let putError;

  before(function () {
    originalSend = S3Client.prototype.send;
    S3Client.prototype.send = async function (command) {
      switch (command.constructor.name) {
        case 'CreateBucketCommand': return {};
        case 'ListBucketsCommand': return { Buckets: [] };
        case 'ListObjectsV2Command':
          return {
            Contents: storedETag ? [{ Key: 'remoteStorageBlob/cat/doc', ETag: storedETag }] : [],
            IsTruncated: false
          };
        case 'PutObjectCommand':
          putInputs.push(command.input);
          if (putError) { throw putError; }
          return { ETag: '"new-etag"' };
        case 'DeleteObjectsCommand': return { Deleted: command.input.Delete.Objects };
        default: throw new Error(`Unexpected command: ${command.constructor.name}`);
      }
    };
    handler = s3StoreHandler({ endPoint: 'http://localhost:9000', userNameSuffix: '-test.invalid' });
  });

  beforeEach(function () {
    storedETag = undefined;
    putInputs = [];
    putError = undefined;
  });

  after(function () {
    S3Client.prototype.send = originalSend;
  });

  function putDoc (headers = {}) {
    return callMiddleware(handler, {
      method: 'PUT',
      url: '/alice/cat/doc',
      headers: { 'Content-Type': 'text/plain', 'Content-Length': 5, ...headers },
      body: 'hello'
    });
  }

  it('asks S3 to create a new document only if it does not exist', async function () {
    const [, response] = await putDoc({ 'If-None-Match': '*' });

    expect(response.statusCode).to.equal(201);
    expect(putInputs).to.have.length(1);
    expect(putInputs[0].IfNoneMatch).to.equal('*');
    expect(putInputs[0].IfMatch).to.equal(undefined);
  });

  it('answers 409 once when S3 rejects the condition', async function () {
    putError = Object.assign(new Error('At least one of the pre-conditions you specified did not hold'),
      { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } });
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const [, response, next] = await putDoc({ 'If-None-Match': '*' });
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(response.statusCode).to.equal(409);
      expect(response._getData()).to.equal('simultaneous upsert');
      expect(next).not.to.have.been.called();
      expect(unhandled).to.deep.equal([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('S3 store router Range requests', function () {
  let originalSend;
  let getInputs;
  let acceptRanges;
  let server;
  let url;

  before(async function () {
    originalSend = S3Client.prototype.send;
    S3Client.prototype.send = async function (command) {
      switch (command.constructor.name) {
        case 'CreateBucketCommand': return {};
        case 'ListBucketsCommand': return { Buckets: [] };
        case 'HeadObjectCommand': return { ContentLength: 10, ETag: '"abc"' };
        case 'GetObjectCommand': {
          getInputs.push(command.input);
          if (command.input.IfNoneMatch === '"abc"') {
            throw Object.assign(new Error('Not Modified'), { name: '304', $metadata: { httpStatusCode: 304 } });
          }
          if (command.input.Range === 'bytes=100-200') {
            throw Object.assign(new Error('The requested range is not satisfiable'),
              { name: 'InvalidRange', $metadata: { httpStatusCode: 416 } });
          }
          const ranged = Boolean(command.input.Range);
          return {
            Body: Readable.from([ranged ? '2345' : '0123456789']),
            ETag: '"abc"',
            ContentType: 'text/plain',
            ContentLength: ranged ? 4 : 10,
            ContentRange: ranged ? 'bytes 2-5/10' : undefined,
            AcceptRanges: acceptRanges
          };
        }
        default: throw new Error(`Unexpected command: ${command.constructor.name}`);
      }
    };
    const app = express();
    app.use((_req, res, next) => { res.logNotes = new Set(); next(); });
    app.use(s3StoreHandler({ endPoint: 'http://localhost:9000', userNameSuffix: '-test.invalid' }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${server.address().port}/alice/cat/doc`;
  });

  beforeEach(function () {
    getInputs = [];
    acceptRanges = 'bytes';
  });

  after(async function () {
    S3Client.prototype.send = originalSend;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  it('passes a single byte range to S3 and answers 206', async function () {
    const res = await fetch(url, { headers: { Range: 'bytes=2-5' } });
    expect(res.status).to.equal(206);
    expect(res.headers.get('Content-Range')).to.equal('bytes 2-5/10');
    expect(await res.text()).to.equal('2345');
    expect(getInputs[0].Range).to.equal('bytes=2-5');
  });

  it('passes a single open-ended byte range to S3 and answers 206', async function () {
    const res = await fetch(url, { headers: { Range: 'bytes=3-' } });
    expect(res.status).to.equal(206);
    expect(getInputs[0].Range).to.equal('bytes=3-');
  });

  it('passes a single open-beginning byte range to S3 and answers 206', async function () {
    const res = await fetch(url, { headers: { Range: 'bytes=-6' } });
    expect(res.status).to.equal(206);
    expect(getInputs[0].Range).to.equal('bytes=-6');
  });

  for (const range of ['bytes=0-1,4-5', 'items=0-1', 'bytes=abc']) {
    it(`ignores Range "${range}" and returns the whole document`, async function () {
      const res = await fetch(url, { headers: { Range: range } });
      expect(res.status).to.equal(200);
      expect(await res.text()).to.equal('0123456789');
      expect(getInputs[0].Range).to.equal(undefined);
    });
  }

  it('ignores Range when If-Range is sent, since S3 cannot evaluate it', async function () {
    const res = await fetch(url, { headers: { Range: 'bytes=2-5', 'If-Range': '"abc"' } });
    expect(res.status).to.equal(200);
    expect(await res.text()).to.equal('0123456789');
    expect(getInputs[0].Range).to.equal(undefined);
  });

  it('ignores Range on HEAD, since range handling is only defined for GET', async function () {
    const res = await fetch(url, { method: 'HEAD', headers: { Range: 'bytes=2-5' } });
    expect(res.status).to.equal(200);
    expect(res.headers.get('Content-Range')).to.equal(null);
    expect(getInputs[0].Range).to.equal(undefined);
  });

  it('answers 416 with the current length in Content-Range', async function () {
    const res = await fetch(url, { headers: { Range: 'bytes=100-200' } });
    expect(res.status).to.equal(416);
    expect(res.headers.get('Content-Range')).to.equal('bytes */10');
  });

  it('answers 304 when If-None-Match matches, even with a Range', async function () {
    const res = await fetch(url, { headers: { Range: 'bytes=2-5', 'If-None-Match': '"abc"' } });
    expect(res.status).to.equal(304);
  });

  it('relays Accept-Ranges from S3', async function () {
    const res = await fetch(url);
    expect(res.status).to.equal(200);
    expect(res.headers.get('Accept-Ranges')).to.equal('bytes');
    await res.text();
  });

  it('omits Accept-Ranges when S3 does not send it', async function () {
    acceptRanges = undefined;
    const res = await fetch(url);
    expect(res.status).to.equal(200);
    expect(res.headers.get('Accept-Ranges')).to.equal(null);
    await res.text();
  });
});

describe('S3 store router folder/document conflict on GET', function () {
  let originalSend;
  let handler;
  let bodies;
  let storedContentType;

  before(function () {
    originalSend = S3Client.prototype.send;
    S3Client.prototype.send = async function (command) {
      switch (command.constructor.name) {
        case 'CreateBucketCommand': return {};
        case 'ListBucketsCommand': return { Buckets: [] };
        case 'GetObjectCommand': {
          // Like a real S3 response body, this never ends unless it is read or destroyed,
          // so leaving it alone would keep its S3 socket checked out of the pool.
          const Body = new Readable({ read () {} });
          bodies.push(Body);
          return { Body, ETag: '"abc"', ContentType: storedContentType, ContentLength: 1_000_000 };
        }
        default: throw new Error(`Unexpected command: ${command.constructor.name}`);
      }
    };
    handler = s3StoreHandler({ endPoint: 'http://localhost:9000', userNameSuffix: '-test.invalid' });
  });

  beforeEach(function () {
    bodies = [];
  });

  after(function () {
    S3Client.prototype.send = originalSend;
  });

  it('destroys the S3 Body when a document request finds a folder', async function () {
    storedContentType = 'application/ld+json';
    const [, response] = await callMiddleware(handler, { method: 'GET', url: '/alice/cat/doc' });

    expect(response.statusCode).to.equal(409);
    expect(bodies).to.have.length(1);
    expect(bodies[0].destroyed).to.equal(true);
  });

  it('destroys the S3 Body when a folder request finds a document', async function () {
    storedContentType = 'text/plain';
    const [, response] = await callMiddleware(handler, { method: 'GET', url: '/alice/cat/' });

    expect(response.statusCode).to.equal(409);
    expect(bodies).to.have.length(1);
    expect(bodies[0].destroyed).to.equal(true);
  });
});

describe('S3 store router GET error after S3 returned a Body', function () {
  let originalSend;
  /** An array of Readables. */
  let bodies;
  let storedContentType;
  let server;
  let url;

  before(async function () {
    originalSend = S3Client.prototype.send;
    S3Client.prototype.send = async function (command) {
      switch (command.constructor.name) {
        case 'CreateBucketCommand': return {};
        case 'ListBucketsCommand': return { Buckets: [] };
        case 'GetObjectCommand': {
          // Like a real S3 response body, this never ends unless it is read or destroyed,
          // so leaving it alone would keep its S3 socket checked out of the pool.
          const Body = new Readable({ read () {} });
          bodies.push(Body);
          return { Body, ETag: '"abc"', ContentType: storedContentType, ContentLength: 1_000_000 };
        }
        default: throw new Error(`Unexpected command: ${command.constructor.name}`);
      }
    };
    const app = express();
    app.use((_req, res, next) => { res.logNotes = new Set(); next(); });
    app.use(s3StoreHandler({ endPoint: 'http://localhost:9000', userNameSuffix: '-test.invalid' }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${server.address().port}/alice/cat/doc`;
  });

  beforeEach(function () {
    bodies = [];
    storedContentType = 'text/plain';
  });

  afterEach(function () {
    for (const body of bodies) { body.destroy(); }
  });

  after(async function () {
    S3Client.prototype.send = originalSend;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  it('destroys the S3 Body & answers 502 when setting the response headers throws', async function () {
    // Node rejects a header value containing a newline, so res.set() throws before pipeline() starts.
    storedContentType = 'text/plain\nX-Injected: true';

    const res = await fetch(url);

    expect(res.status).to.equal(502);
    expect(res.headers.get('X-Injected')).to.equal(null);
    expect(bodies).to.have.length(1);
    expect(bodies[0].destroyed).to.equal(true);
  });

  it('destroys the S3 Body & closes the connection when the S3 Body errors before sending anything', async function () {
    const resPromise = fetch(url);
    await waitUntil(() => bodies.length === 1);
    bodies[0].destroy(Object.assign(new Error('socket timed out'), { name: 'TimeoutError' }));

    // pipeline() destroys the response when its source errors, so no status can be sent
    let fetchErr;
    try {
      await resPromise;
    } catch (err) {
      fetchErr = err;
    }
    expect(fetchErr).to.be.an('error');
    expect(bodies[0].destroyed).to.equal(true);
  });

  /** tests the `if (res.headersSent) {` branch at line 218 */
  it('destroys the S3 Body & cuts off the response when the S3 Body errors mid-stream', async function () {
    const res = await new Promise((resolve, reject) => {
      fetch(url).then(resolve, reject);
      waitUntil(() => bodies.length === 1).then(() => bodies[0].push('partial'), reject);
    });
    expect(res.status).to.equal(200);

    bodies[0].destroy(new Error('socket reset'));

    let readErr;
    try {
      await res.text();
    } catch (err) {
      readErr = err;
    }
    expect(readErr).to.be.an('error');
    expect(bodies[0].destroyed).to.equal(true);
  });

  async function waitUntil (condition, timeoutMs = 3000) {
    const start = Date.now();
    while (!condition()) {
      if (Date.now() - start > timeoutMs) { throw new Error('timed out waiting for condition'); }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
});

describe('S3 store router cap on concurrent document GETs & PUTs', function () {
  const MAX_DOCUMENT_TRANSFERS = 45;
  let originalSend;
  let bodies;
  let puts;
  let server;
  let baseUrl;
  let handler;

  before(async function () {
    originalSend = S3Client.prototype.send;
    S3Client.prototype.send = async function (command) {
      switch (command.constructor.name) {
        case 'CreateBucketCommand': return {};
        case 'ListBucketsCommand': return { Buckets: [] };
        case 'GetObjectCommand': {
          // never ends until the test ends it, like a download to a client that has stopped reading
          const Body = new Readable({ read () {} });
          bodies.push(Body);
          return { Body, ETag: '"abc"', ContentType: 'text/plain', ContentLength: 1 };
        }
        case 'ListObjectsV2Command': return { Contents: [], IsTruncated: false };
        case 'DeleteObjectsCommand': return { Deleted: [] };
        case 'PutObjectCommand':
          // never completes until the test completes it, like an upload from a slow client
          return new Promise((resolve, reject) => {
            puts.push({ input: command.input, succeed: () => resolve({ ETag: '"new"' }), fail: reject });
          });
        default: throw new Error(`Unexpected command: ${command.constructor.name}`);
      }
    };
    const app = express();
    app.use((_req, res, next) => { res.logNotes = new Set(); next(); });
    handler = s3StoreHandler({ endPoint: 'http://localhost:9000', userNameSuffix: '-test.invalid' });
    app.use(handler);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${server.address().port}/alice/cat/`;
  });

  beforeEach(function () {
    bodies = [];
    puts = [];
  });

  afterEach(async function () {
    chai.spy.restore();
    for (const body of bodies) { body.destroy(); }
    for (const put of puts) { put.fail(new Error('test over')); }
    server.closeAllConnections();
    await pause(100); // lets the handlers release their slots
  });

  after(async function () {
    S3Client.prototype.send = originalSend;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  function pause (ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function waitFor (condition, timeoutMs = 3000) {
    const start = Date.now();
    while (!condition()) {
      if (Date.now() - start > timeoutMs) { throw new Error('timed out waiting for condition'); }
      await pause(10);
    }
  }

  function getDocs (num, signal) {
    return Array.from({ length: num },
      (_, i) => fetch(baseUrl + `doc${i}`, { signal }).catch(() => {}));
  }

  function putDocs (num, signal, prefix = 'put') {
    return Array.from({ length: num },
      (_, i) => fetch(baseUrl + `${prefix}${i}`, { method: 'PUT', body: 'hello', headers: { 'Content-Type': 'text/plain' }, signal })
        .catch(() => {}));
  }

  it('makes a document PUT wait while GETs use all the slots', async function () {
    const controller = new AbortController();
    getDocs(MAX_DOCUMENT_TRANSFERS, controller.signal);
    await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS);

    const putResponse = putDocs(1, controller.signal)[0];
    await pause(200);
    expect(puts).to.have.length(0);

    bodies[0].push('x');
    bodies[0].push(null);
    await waitFor(() => puts.length === 1);
    puts[0].succeed();
    expect((await putResponse).status).to.equal(201);
    controller.abort();
  });

  it('makes a document GET wait while PUTs use all the slots', async function () {
    const controller = new AbortController();
    putDocs(MAX_DOCUMENT_TRANSFERS, controller.signal);
    await waitFor(() => puts.length === MAX_DOCUMENT_TRANSFERS);

    getDocs(1, controller.signal);
    await pause(200);
    expect(bodies).to.have.length(0);

    puts[0].succeed();
    await waitFor(() => bodies.length === 1);
    controller.abort();
  });

  it('releases the slot when a document PUT fails', async function () {
    const controller = new AbortController();
    putDocs(MAX_DOCUMENT_TRANSFERS, controller.signal);
    await waitFor(() => puts.length === MAX_DOCUMENT_TRANSFERS);
    putDocs(1, controller.signal, 'waiting');
    await pause(200);
    expect(puts).to.have.length(MAX_DOCUMENT_TRANSFERS);

    puts[0].fail(Object.assign(new Error('Internal Error'), { name: 'InternalError', $metadata: { httpStatusCode: 500 } }));
    await waitFor(() => puts.length === MAX_DOCUMENT_TRANSFERS + 1);
    expect(puts.at(-1).input.Key).to.match(/waiting0$/);
    controller.abort();
  });

  it('does not count a PUT rejected before reaching S3 against the cap', async function () {
    const controller = new AbortController();
    getDocs(MAX_DOCUMENT_TRANSFERS, controller.signal);
    await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS);

    const res = await fetch(baseUrl + 'subfolder/', { method: 'PUT', body: 'hello', signal: controller.signal });
    expect(res.status).to.equal(409);
    controller.abort();
  });

  it(`streams at most ${MAX_DOCUMENT_TRANSFERS} document bodies at once, then starts the next when one finishes`, async function () {
    const controller = new AbortController();
    getDocs(MAX_DOCUMENT_TRANSFERS + 1, controller.signal);

    await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS);
    await pause(200);
    expect(bodies).to.have.length(MAX_DOCUMENT_TRANSFERS);

    bodies[0].push('x');
    bodies[0].push(null);
    await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS + 1);
    controller.abort();
  });

  it('does not count folder GETs against the cap', async function () {
    const controller = new AbortController();
    getDocs(MAX_DOCUMENT_TRANSFERS, controller.signal);
    await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS);

    fetch(baseUrl + 'subfolder/', { signal: controller.signal }).catch(() => {});
    await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS + 1);
    controller.abort();
  });

  it('skips S3 for a client that disconnected while waiting', async function () {
    const controller = new AbortController();
    getDocs(MAX_DOCUMENT_TRANSFERS, controller.signal);
    await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS);

    const waitingController = new AbortController();
    fetch(baseUrl + 'impatient', { signal: waitingController.signal }).catch(() => {});
    await pause(100);
    waitingController.abort();
    await pause(100);

    bodies[0].push('x');
    bodies[0].push(null);
    await pause(200);
    expect(bodies).to.have.length(MAX_DOCUMENT_TRANSFERS);
    controller.abort();
  });

  it('releases the slot when the S3 Body errors', async function () {
    const controller = new AbortController();
    getDocs(MAX_DOCUMENT_TRANSFERS + 1, controller.signal);
    await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS);

    bodies[0].destroy(new Error('socket timed out'));
    await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS + 1);
    controller.abort();
  });

  describe('workload', function () {
    it('is info level when idle', function () {
      const workload = handler.workload();

      expect(workload.level).to.equal('info');
      expect(workload.message).to.equal('S3 sockets: 0/50 in use, 0 idle, 0 requests waiting; document GETs & PUTs: 0/45, 0 waiting');
      expect(workload.stats).to.deep.equal({ inUse: 0, idle: 0, waitingForSocket: 0, documentTransfers: 0, waitingForDocumentSlot: 0 });
    });

    it(`is notice level when all ${MAX_DOCUMENT_TRANSFERS} document-transfer slots are in use`, async function () {
      const controller = new AbortController();
      getDocs(MAX_DOCUMENT_TRANSFERS, controller.signal);
      await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS);

      const workload = handler.workload();

      expect(workload.level).to.equal('notice');
      expect(workload.stats.documentTransfers).to.equal(MAX_DOCUMENT_TRANSFERS);
      expect(workload.stats.waitingForDocumentSlot).to.equal(0);
      controller.abort();
    });

    it('is warning level when document transfers are waiting for a slot', async function () {
      const controller = new AbortController();
      getDocs(MAX_DOCUMENT_TRANSFERS + 2, controller.signal);
      await waitFor(() => bodies.length === MAX_DOCUMENT_TRANSFERS);
      await pause(100);

      const workload = handler.workload();

      expect(workload.level).to.equal('warning');
      expect(workload.message).to.equal('S3 sockets: 0/50 in use, 0 idle, 0 requests waiting; document GETs & PUTs: 45/45, 2 waiting');
      controller.abort();
    });
  });
});

describe('S3 store router pausing when S3 says SlowDown', function () {
  this.timeout(60_000);

  let originalSend;
  let originalRandom;
  let handler;
  /** Set true to defer the failure of each mock S3 request. */
  let holdGets = false;
  /** An array of functions. When each function is called, it fails a previous mock S3 request. */
  let heldGets;
  let logger;

  function slowDownError () {
    return Object.assign(new Error('Please reduce your request rate.'),
      { name: 'SlowDown', Code: 'SlowDown', $metadata: { httpStatusCode: 503 } });
  }

  /** Lets pending promise callbacks run. setImmediate isn't mocked, so this doesn't advance the mock clock. */
  function flush () {
    return new Promise(resolve => setImmediate(resolve));
  }

  /** Advances the mock clock, then lets the promise callbacks triggered by the timers run. */
  async function advance (ms) {
    mock.timers.tick(ms);
    await flush();
  }

  /**
   * Advances the mock clock in 100 ms steps (the interval at which callMiddleware checks
   * for the end of the response) until the promise settles.
   */
  async function settle (promise) {
    let isSettled = false;
    promise.then(() => { isSettled = true; }, () => { isSettled = true; });
    for (let i = 0; i < 100; ++i) {
      await flush();
      if (isSettled) { return promise; }
      mock.timers.tick(100);
    }
    throw new Error('promise did not settle within 10 simulated seconds');
  }

  function getDoc (name = 'doc') {
    return callMiddleware(handler, { method: 'GET', url: `/alice/cat/${name}` });
  }

  function warningMessages () {
    return logger.warning.__spy.calls.map(args => args[0]).filter(msg => msg.startsWith('pauseS3Requests:'));
  }

  function numTimesAllS3PausesEnded () {
    return logger.notice.__spy.calls.filter(args => /^S3 pause ended: 0 pauses/.test(args[0])).length;
  }

  before(function () {
    if (!getLogger()) {
      configureLogger({ log_dir: './test-log', stdout: [], log_files: ['debug'] });
    }
    logger = getLogger();
    originalSend = S3Client.prototype.send;
    S3Client.prototype.send = async function (command) {
      switch (command.constructor.name) {
        case 'CreateBucketCommand': return {};
        case 'ListBucketsCommand': return { Buckets: [] };
        case 'GetObjectCommand':
          if (holdGets) {
            // fails only when the test says so, so several requests can be at S3 at once
            return new Promise((resolve, reject) => heldGets.push(() => reject(slowDownError())));
          }
          throw slowDownError();
        default: throw new Error(`Unexpected command: ${command.constructor.name}`);
      }
    };
  });

  beforeEach(function () {
    heldGets = [];
    holdGets = false;
    // removes the jitter, so pause lengths are predictable: the initial pause is exactly 1 second
    originalRandom = Math.random;
    Math.random = () => 0.5;
    mock.timers.enable({ apis: ['setTimeout'] });
    handler = s3StoreHandler({ endPoint: 'http://localhost:9000', userNameSuffix: '-test.invalid' });
    chai.spy.on(logger, ['warning', 'notice']);
  });

  afterEach(function () {
    chai.spy.restore(logger);
    mock.timers.reset();
    Math.random = originalRandom;
  });

  after(function () {
    S3Client.prototype.send = originalSend;
  });

  it('logs a warning, answers 429 & doubles the next pause, when S3 says SlowDown while not paused', async function () {
    const [, response] = await settle(getDoc());

    expect(response.statusCode).to.equal(429);
    expect(response.get('Retry-After')).to.equal('2');
    expect(warningMessages()).to.deep.equal(['pauseS3Requests: numS3Pauses: 1   s3PauseMs: 1s']);

    const [, rejected] = await settle(getDoc());
    expect(rejected.statusCode).to.equal(503);
    expect(numTimesAllS3PausesEnded()).to.equal(0);

    await advance(1000);
    expect(numTimesAllS3PausesEnded()).to.equal(1);

    const [, response2] = await settle(getDoc());
    expect(response2.statusCode).to.equal(429);
    // 1001 ms × 2 = 2002 ms
    expect(response2.get('Retry-After')).to.equal('4');
    expect(warningMessages()).to.deep.equal([
      'pauseS3Requests: numS3Pauses: 1   s3PauseMs: 1s',
      'pauseS3Requests: numS3Pauses: 1   s3PauseMs: 2.002s'
    ]);

    await advance(2002);
    expect(numTimesAllS3PausesEnded()).to.equal(2);
  });

  it('lengthens the next pause only once, when S3 says SlowDown to several requests at once', async function () {
    holdGets = true;
    const responses = Promise.all([getDoc('doc1'), getDoc('doc2'), getDoc('doc3')]);
    await flush();
    expect(heldGets).to.have.length(3);
    for (const fail of heldGets) { fail(); }

    for (const [, response] of await settle(responses)) {
      expect(response.statusCode).to.equal(429);
    }
    expect(warningMessages()).to.deep.equal([
      'pauseS3Requests: numS3Pauses: 1   s3PauseMs: 1s',
      'pauseS3Requests: numS3Pauses: 2   s3PauseMs: 1.001s',
      'pauseS3Requests: numS3Pauses: 3   s3PauseMs: 1.002s'
    ]);

    await advance(1002);
    expect(numTimesAllS3PausesEnded()).to.equal(1);

    holdGets = false;
    const [, response2] = await settle(getDoc());
    expect(response2.statusCode).to.equal(429);
    // doubled once (1003 ms × 2), not three times (8024 ms)
    expect(warningMessages().at(-1)).to.equal('pauseS3Requests: numS3Pauses: 1   s3PauseMs: 2.006s');
    expect(response2.get('Retry-After')).to.equal('4');

    await advance(2006);
    expect(numTimesAllS3PausesEnded()).to.equal(2);
  });
});

describe('S3 store router listing while a document is deleted', function () {
  let originalSend;
  let handler;

  before(function () {
    configureLogger({ stdout: [], log_files: [] });
    originalSend = S3Client.prototype.send;
    S3Client.prototype.send = async function (command) {
      switch (command.constructor.name) {
        case 'CreateBucketCommand': return {};
        case 'ListBucketsCommand': return { Buckets: [] };
        case 'ListObjectsV2Command':
          return {
            Contents: [
              // the deleted document comes first, so the loop waits before handling its HEAD failure
              { Key: 'remoteStorageBlob/cat/deleted', ETag: '"bbb"', Size: 4, LastModified: new Date() },
              { Key: 'remoteStorageBlob/cat/kept', ETag: '"aaa"', Size: 4, LastModified: new Date() }
            ],
            IsTruncated: false
          };
        case 'HeadObjectCommand':
          if (command.input.Key.endsWith('/deleted')) {
            // what the SDK throws for a HEAD of a missing key: no body, so no error code
            throw Object.assign(new Error('UnknownError'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
          }
          return { ContentType: 'text/plain', ContentLength: 4, ETag: '"aaa"', LastModified: new Date() };
        case 'PutObjectCommand': return { ETag: '"folder"' };
        case 'DeleteObjectsCommand': return { Deleted: command.input.Delete.Objects };
        default: throw new Error(`Unexpected command: ${command.constructor.name}`);
      }
    };
    handler = s3StoreHandler({ endPoint: 'http://localhost:9000', userNameSuffix: '-test.invalid' });
  });

  after(function () {
    S3Client.prototype.send = originalSend;
  });

  it('omits a document deleted after it was listed, without an unhandled rejection', async function () {
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const folder = await handler.listFolder('alice', '/cat/', true, new Set());
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(unhandled).to.deep.equal([]);
      expect(Object.keys(folder.items)).to.deep.equal(['kept']);
      expect(folder.items.kept['Content-Type']).to.equal('text/plain');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('S3 store router listing a folder with a sibling that extends its name', function () {
  let originalSend;
  let handler;
  let folderPuts;

  before(function () {
    configureLogger({ stdout: [], log_files: [] });
    originalSend = S3Client.prototype.send;
    S3Client.prototype.send = async function (command) {
      switch (command.constructor.name) {
        case 'CreateBucketCommand': return {};
        case 'ListBucketsCommand': return { Buckets: [] };
        case 'ListObjectsV2Command':
          // S3 matches the prefix "remoteStorageBlob/cat/a", so the sibling folder "ab/" is listed too
          return {
            Contents: [
              { Key: 'remoteStorageBlob/cat/a/b.txt', ETag: '"aaa"', Size: 1, LastModified: new Date() },
              { Key: 'remoteStorageBlob/cat/ab/e.txt', ETag: '"bbb"', Size: 1, LastModified: new Date() }
            ].filter(entry => entry.Key.startsWith(command.input.Prefix)),
            IsTruncated: false
          };
        case 'HeadObjectCommand':
          return { ContentType: 'text/plain', ContentLength: 1, ETag: '"aaa"', LastModified: new Date() };
        case 'PutObjectCommand':
          if (command.input.Key.endsWith('/')) {
            folderPuts.push({ Key: command.input.Key, items: JSON.parse(command.input.Body).items });
          }
          return { ETag: '"folder"' };
        case 'DeleteObjectsCommand': return { Deleted: command.input.Delete.Objects };
        default: throw new Error(`Unexpected command: ${command.constructor.name}`);
      }
    };
    handler = s3StoreHandler({ endPoint: 'http://localhost:9000', userNameSuffix: '-test.invalid' });
  });

  beforeEach(function () {
    folderPuts = [];
  });

  after(function () {
    S3Client.prototype.send = originalSend;
  });

  it('lists and caches only the folder\'s own items', async function () {
    const folder = await handler.listFolder('alice', '/cat/a/', true, new Set());
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(Object.keys(folder.items)).to.deep.equal(['b.txt']);
    expect(folderPuts.map(put => put.Key)).to.deep.equal(['remoteStorageBlob/cat/a/']);
    expect(Object.keys(folderPuts[0].items)).to.deep.equal(['b.txt']);
  });
});
