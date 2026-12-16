/* eslint-env mocha */
const chai = require('chai');
const expect = chai.expect;
chai.use(require('chai-spies'));
const { S3Client } = require('@aws-sdk/client-s3');
const s3StoreHandler = require('../../lib/routes/S3_store_router');
const callMiddleware = require('../util/callMiddleware');
const { configureLogger } = require('../../lib/logger');
const express = require('express');
const { once } = require('node:events');
const { Readable } = require('node:stream');

describe('S3 store router with malformed backend ETags', function () {
  const storedETag = 'W/ABC123';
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
    configureLogger({ stdout: [], log_files: [] });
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
    configureLogger({ stdout: [], log_files: [] });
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
