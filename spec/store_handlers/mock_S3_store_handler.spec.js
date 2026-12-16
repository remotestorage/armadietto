/* eslint-env mocha */
const chai = require('chai');
const expect = chai.expect;
chai.use(require('chai-spies'));
const { S3Client } = require('@aws-sdk/client-s3');
const s3StoreHandler = require('../../lib/routes/S3_store_router');
const callMiddleware = require('../util/callMiddleware');
const { configureLogger } = require('../../lib/logger');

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

describe('S3 store router checksumMode', function () {
  let originalSend;
  let configs;

  before(function () {
    configureLogger({ stdout: [], log_files: [] });
    originalSend = S3Client.prototype.send;
    S3Client.prototype.send = async function (command) {
      configs.push(this.config);
      switch (command.constructor.name) {
        case 'CreateBucketCommand': return {};
        case 'ListBucketsCommand': return { Buckets: [] };
        default: throw new Error(`Unexpected command: ${command.constructor.name}`);
      }
    };
  });

  beforeEach(function () {
    configs = [];
  });

  after(function () {
    S3Client.prototype.send = originalSend;
  });

  async function checksumSettings (options) {
    s3StoreHandler({ endPoint: 'http://localhost:9000', userNameSuffix: '-test.invalid', ...options });
    const config = configs[0];
    return [await config.requestChecksumCalculation(), await config.responseChecksumValidation()];
  }

  it('keeps the SDK default checksums when checksumMode is not set', async function () {
    expect(await checksumSettings({})).to.deep.equal(['WHEN_SUPPORTED', 'WHEN_SUPPORTED']);
  });

  it('only calculates and validates required checksums when checksumMode is WHEN_REQUIRED', async function () {
    expect(await checksumSettings({ checksumMode: 'WHEN_REQUIRED' })).to.deep.equal(['WHEN_REQUIRED', 'WHEN_REQUIRED']);
  });

  it('rejects an unknown checksumMode', function () {
    expect(() => s3StoreHandler({ endPoint: 'http://localhost:9000', checksumMode: 'NEVER' }))
      .to.throw(/checksumMode must be one of WHEN_SUPPORTED, WHEN_REQUIRED/);
  });
});
