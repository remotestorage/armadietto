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
