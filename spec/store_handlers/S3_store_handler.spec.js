// If a environment variables aren't set, tests are run using a shared public account on play.min.io
/* eslint-env mocha, chai, node */
/* eslint-disable no-unused-expressions */
/* eslint no-unused-vars: ["warn", { "varsIgnorePattern": "^_", "argsIgnorePattern": "^_" }]  */

const chai = require('chai');
const expect = chai.expect;
chai.use(require('chai-as-promised'));
const { posix } = require('node:path');
const s3storeHandler = require('../../lib/routes/S3_store_router');
const { shouldStoreStreams } = require('../store_handler.spec');
const { deleteUsersLoggingFailures } = require('../util/cleanup');
const { configureLogger } = require('../../lib/logger');
const { shouldCreateDeleteAndReadAccounts } = require('../account.spec');
const callMiddleware = require('../util/callMiddleware');
const { NoSuchKey } = require('@aws-sdk/client-s3');
const express = require('express');
const net = require('node:net');
const { once } = require('node:events');

const BLOB_PREFIX = 'remoteStorageBlob/';
const CONTENT_TYPE_SEPARATOR = '!'; // separates Content-Type from path

function calcTypeCachePath (itemS3Path, contentType) {
  return itemS3Path + CONTENT_TYPE_SEPARATOR + encodeURIComponent(contentType).replaceAll('%', '!');
}

describe('S3 store router', function () {
  this.timeout(60_000);

  before(function () {
    configureLogger({ stdout: ['notice'], log_dir: './test-log', log_files: ['debug'] });
    this.USER_NAME_SUFFIX = '-test.invalid';
    // If the environment variables aren't set, tests are run using a shared public account on play.min.io
    const region = process.env.S3_REGION || 'us-east-1';
    console.info(`creating s3storeHandler with endpoint “${process.env.S3_ENDPOINT}”, accessKey “${process.env.S3_ACCESS_KEY}”, & region “${region}”`);
    this.handler = s3storeHandler({ endPoint: process.env.S3_ENDPOINT, accessKey: process.env.S3_ACCESS_KEY, secretKey: process.env.S3_SECRET_KEY, region, userNameSuffix: this.USER_NAME_SUFFIX });
    this.accountMgr = this.store = this.handler;
  });

  shouldCreateDeleteAndReadAccounts();

  describe('createUser (S3-specific)', function () {
    it('rejects a user with too long an ID', async function () {
      const params = { username: 'aiiiiiii10iiiiiiii20iiiiiiii30iiiiiiii40iiiiiiii50iiiiiiii60iiii', contactURL: 'mailto:a@b.c' };
      const logNotes = new Set();
      await expect(this.store.createUser(params, logNotes)).to.be.rejectedWith(Error, 'characters long');
    });
  });

  shouldStoreStreams();

  describe('folder & Content-Type caching', function () {
    before(async function () {
      const usernameStore = 'automated-test-' + Math.round(Math.random() * Number.MAX_SAFE_INTEGER);
      const user = await this.store.createUser({ username: usernameStore, contactURL: 'p@q.rr' }, new Set());
      this.userIdStore = user.username;
      this.bucketName = user.username + this.USER_NAME_SUFFIX;
    });

    after(async function () {
      this.timeout(360_000);
      await deleteUsersLoggingFailures(this.accountMgr, [this.userIdStore]);
    });

    it("doesn't cache folder after PUT, but does after GET", async function () {
      const categoryPath = 's3cat/';
      const rsPath = posix.join(categoryPath, 's3fold/s3doc');
      const content = 'aufgenehmen';
      const [_putReq, putRes] = await callMiddleware(this.handler, {
        method: 'PUT',
        url: `/${this.userIdStore}/${rsPath}`,
        headers: { 'Content-Length': content.length, 'Content-Type': 'text/vnd.zoo.kcl' },
        body: content
      });
      expect(putRes.statusCode).to.equal(201, putRes._getData());
      expect(putRes.get('ETag')).to.match(/^".{6,128}"$/);
      expect(putRes._getData()).to.equal('');

      await expect(this.store.readJson(this.bucketName, posix.join(BLOB_PREFIX, categoryPath)))
        .to.be.rejectedWith(NoSuchKey);

      const [_getReq, getRes] = await callMiddleware(this.handler, { method: 'GET', url: `/${this.userIdStore}/${categoryPath}` });
      expect(getRes.statusCode).to.equal(200, getRes._getData());
      expect(getRes.get('Content-Type')).to.equal('application/ld+json');
      const category = getRes._getJSONData();
      expect(category['@context']).to.equal('http://remotestorage.io/spec/folder-description');
      expect(Object.keys(category.items)).to.have.length(1);

      const category2 = await this.store.readJson(this.bucketName, posix.join(BLOB_PREFIX, categoryPath));
      expect(category2).to.deep.equal(category);
    });

    it('caches and reads Content-Type as Key of 0-length blob, when building folder data', async function () {
      const categoryPath = 'some-cat/';
      const folderPath = posix.join(categoryPath, 'some-folder/');
      const rsPath = posix.join(folderPath, 'some-doc');
      const content = 'rambunctious';
      const contentType = 'video/webm; codecs="vp8, vorbis"';
      const [_putReq, putRes] = await callMiddleware(this.handler, {
        method: 'PUT',
        url: `/${this.userIdStore}/${rsPath}`,
        headers: { 'Content-Length': content.length, 'Content-Type': contentType },
        body: content
      });
      expect(putRes.statusCode).to.equal(201);

      // tests that type cache blob has not been created yet
      const typeCachePath = calcTypeCachePath(posix.join(BLOB_PREFIX, rsPath), contentType);
      await expect(this.store.readJson(this.bucketName, typeCachePath))
        .to.be.rejectedWith(NoSuchKey);

      // GETs category, which caches type
      const [_catReq, catRes] = await callMiddleware(this.handler, {
        method: 'GET',
        url: `/${this.userIdStore}/${categoryPath}`
      });
      expect(catRes.statusCode).to.equal(200);

      // tests that type cache blob exists
      await expect(this.store.readJson(this.bucketName, typeCachePath))
        .to.be.rejectedWith(SyntaxError); // 0-length

      // tests that type cache blob does not show up as a folder item
      const [_folderReq, folderRes] = await callMiddleware(this.handler, {
        method: 'GET',
        url: `/${this.userIdStore}/${folderPath}`
      });
      expect(folderRes.statusCode).to.equal(200);
      const folder = JSON.parse(folderRes._getBuffer().toString());
      expect(Object.keys(folder.items)).to.have.length(1);

      const content2 = 'changed';
      const [_putReq2, putRes2] = await callMiddleware(this.handler, {
        method: 'PUT',
        url: `/${this.userIdStore}/${rsPath}`,
        headers: { 'Content-Length': content2.length, 'Content-Type': contentType },
        body: content2
      });
      expect(putRes2.statusCode).to.equal(200);
      expect(putRes2.get('ETag')).not.to.equal(putRes.get('ETag'));

      // exercises listFolder; checking that type cache object is used must use the debugger
      const [_folderReq2, folderRes2] = await callMiddleware(this.handler, {
        method: 'GET',
        url: `/${this.userIdStore}/${folderPath}`
      });
      expect(folderRes2.statusCode).to.equal(200);
      const folder2 = folderRes2._getJSONData();
      expect(Object.keys(folder2.items)).to.have.length(1);
    });

    it('deletes the old Content-Type cache when updating a document', async function () {
      const category = 'content/';
      const name = 'odd thing';
      const content1 = 'lymphatic';
      const contentType1 = 'application/json; charset=UTF-8';
      const [_putReq1, putRes1] = await callMiddleware(this.handler, {
        method: 'PUT',
        url: `/${this.userIdStore}/${category}${name}`,
        headers: { 'Content-Length': content1.length, 'Content-Type': contentType1 },
        body: content1
      });
      expect(putRes1.statusCode).to.equal(201, putRes1._getData());

      const logNotes1 = new Set();
      const folder1 = await this.handler.listFolder(this.userIdStore, '/' + category, true, logNotes1);
      expect(folder1.items[name]['Content-Type']).to.equal(contentType1);

      // tests that type cache blob exists
      const typeCachePath1 = calcTypeCachePath(posix.join(BLOB_PREFIX, category, name), contentType1);
      await expect(this.store.readJson(this.bucketName, typeCachePath1), "initial type cache blob doesn't exist")
        .to.be.rejectedWith(SyntaxError); // 0-length

      const content2 = 'orogeny';
      const contentType2 = 'text/plain; x-mac-type="54455854"; x-mac-creator="4D4F5353"';
      const [_putReq2, putRes2] = await callMiddleware(this.handler, {
        method: 'PUT',
        url: `/${this.userIdStore}/${category}${name}`,
        headers: { 'Content-Length': content2.length, 'Content-Type': contentType2 },
        body: content2
      });
      expect(putRes2.statusCode).to.equal(200, putRes2._getData());

      // tests that both old and new type cache blobs no longer exist
      await expect(this.store.readJson(this.bucketName, typeCachePath1))
        .to.be.rejectedWith(NoSuchKey);
      const typeCachePath2 = calcTypeCachePath(posix.join(BLOB_PREFIX, category, name), contentType2);
      await expect(this.store.readJson(this.bucketName, typeCachePath2))
        .to.be.rejectedWith(NoSuchKey);

      // getting the folder forces S3 store to cache folder & type
      const logNotes2 = new Set();
      const folder2 = await this.handler.listFolder(this.userIdStore, category, true, logNotes2);
      expect(logNotes2.size).to.equal(1);
      expect(folder2.items[name]['Content-Type']).to.equal(contentType2);

      // tests that the new type cache blob exists
      await expect(this.store.readJson(this.bucketName, typeCachePath2), "new type cache blob doesn't exist")
        .to.be.rejectedWith(SyntaxError); // 0-length
    });

    it('deletes Content-Type cache blob when deleting document', async function () {
      const categoryPath = 'another_cat/';
      const folderPath = posix.join(categoryPath, 'another_folder/');
      const rsPath1 = posix.join(folderPath, 'star');
      const rsPath2 = posix.join(folderPath, 'starshine');
      const content1 = 'rambunctious';
      const content2 = 'ambidextrous';
      const contentType1 = 'text/t140';
      const contentType2 = 'text/spdx';
      const [_putReq1, putRes1] = await callMiddleware(this.handler, {
        method: 'PUT',
        url: `/${this.userIdStore}/${rsPath1}`,
        headers: { 'Content-Length': content1.length, 'Content-Type': contentType1 },
        body: content1
      });
      expect(putRes1.statusCode).to.equal(201, putRes1._getData());
      const [_putReq2, putRes2] = await callMiddleware(this.handler, {
        method: 'PUT',
        url: `/${this.userIdStore}/${rsPath2}`,
        headers: { 'Content-Length': content2.length, 'Content-Type': contentType2 },
        body: content2
      });
      expect(putRes2.statusCode).to.equal(201, putRes2._getData());

      // GETs category, which caches type
      const [_catReq, catRes] = await callMiddleware(this.handler, {
        method: 'GET',
        url: `/${this.userIdStore}/${categoryPath}`
      });
      expect(catRes.statusCode).to.equal(200, catRes._getData());

      // tests that type cache blob exists
      const typeCachePath1 = calcTypeCachePath(posix.join(BLOB_PREFIX, rsPath1), contentType1);
      await expect(this.store.readJson(this.bucketName, typeCachePath1))
        .to.be.rejectedWith(SyntaxError); // 0-length
      const typeCachePath2 = calcTypeCachePath(posix.join(BLOB_PREFIX, rsPath2), contentType2);
      await expect(this.store.readJson(this.bucketName, typeCachePath2))
        .to.be.rejectedWith(SyntaxError); // 0-length

      // deletes one document
      const [_deleteReq, deleteRes] = await callMiddleware(this.handler, {
        method: 'DELETE',
        url: `/${this.userIdStore}/${rsPath1}`
      });
      expect(deleteRes.statusCode).to.equal(204, deleteRes._getData());

      // tests that one type cache blob was deleted and the other remains
      await expect(this.store.readJson(this.bucketName, typeCachePath2))
        .to.be.rejectedWith(SyntaxError); // 0-length
      await expect(this.store.readJson(this.bucketName, typeCachePath1))
        .to.be.rejectedWith(NoSuchKey);
    });
  });

  describe('client disconnect during GET', function () {
    before(async function () {
      const username = 'automated-test-' + Math.round(Math.random() * Number.MAX_SAFE_INTEGER);
      const user = await this.store.createUser({ username, contactURL: 'r@s.tt' }, new Set());
      this.userIdDisconnect = user.username;
      // larger than the socket buffers, so the response is still streaming when the client resets
      this.bigContent = Buffer.alloc(4_000_000, 'x');
      const [_req, putRes] = await callMiddleware(this.handler, {
        method: 'PUT',
        url: `/${this.userIdDisconnect}/disconnect/big`,
        headers: { 'Content-Length': this.bigContent.length, 'Content-Type': 'application/octet-stream' },
        body: this.bigContent
      });
      expect(putRes.statusCode).to.equal(201);

      const app = express();
      app.set('folder_items_contain_type', true);
      app.use((_req, res, next) => { res.logNotes = new Set(); next(); });
      app.use(this.handler);
      this.server = app.listen(0, '127.0.0.1');
      await once(this.server, 'listening');
    });

    after(async function () {
      if (this.server) {
        this.server.closeAllConnections(); // the keep-alive connection from fetch()
        await new Promise(resolve => this.server.close(resolve));
      }
      await deleteUsersLoggingFailures(this.accountMgr, [this.userIdDisconnect]);
    });

    it('keeps serving after clients reset the connection mid-stream', async function () {
      const unhandled = [];
      const onUnhandled = reason => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const { port } = this.server.address();
        for (let i = 0; i < 2; ++i) {
          await new Promise((resolve, reject) => {
            const socket = net.connect(port, '127.0.0.1', () => {
              socket.write(`GET /${this.userIdDisconnect}/disconnect/big HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
            });
            socket.once('data', () => { socket.resetAndDestroy(); resolve(); });
            socket.once('error', reject);
          });
        }
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(unhandled).to.deep.equal([]);

        const res = await fetch(`http://127.0.0.1:${port}/${this.userIdDisconnect}/disconnect/big`);
        expect(res.status).to.equal(200);
        expect((await res.arrayBuffer()).byteLength).to.equal(this.bigContent.length);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });

  describe('conditional PUT under simultaneous writes', function () {
    const WRITERS = 8;

    before(async function () {
      const username = 'automated-test-' + Math.round(Math.random() * Number.MAX_SAFE_INTEGER);
      const user = await this.store.createUser({ username, contactURL: 'r@s.tt' }, new Set());
      this.userIdConditional = user.username;
    });

    after(async function () {
      await deleteUsersLoggingFailures(this.accountMgr, [this.userIdConditional]);
    });

    function putAll (handler, url, headers) {
      return Promise.all(Array.from({ length: WRITERS }, (_, i) => callMiddleware(handler, {
        method: 'PUT',
        url,
        headers: { 'Content-Length': 8, 'Content-Type': 'text/plain', ...headers },
        body: `writer ${i}`
      })));
    }

    it('creates a document for only one of simultaneous If-None-Match: * requests', async function () {
      if (!process.env.S3_ENFORCES_CONDITIONAL_PUT) { this.skip(); }

      const results = await putAll(this.handler, `/${this.userIdConditional}/cond/create`, { 'If-None-Match': '*' });

      const statuses = results.map(([, res]) => res.statusCode);
      expect(statuses.filter(status => status === 201)).to.have.length(1);
      for (const status of statuses) {
        expect(status).to.be.oneOf([201, 409, 412]);
      }
    });

    it('updates a document for only one of simultaneous If-Match requests', async function () {
      if (!process.env.S3_ENFORCES_CONDITIONAL_PUT) { this.skip(); }

      const url = `/${this.userIdConditional}/cond/update`;
      const [, createRes] = await callMiddleware(this.handler, {
        method: 'PUT',
        url,
        headers: { 'Content-Length': 8, 'Content-Type': 'text/plain' },
        body: 'original'
      });
      expect(createRes.statusCode).to.equal(201);

      const results = await putAll(this.handler, url, { 'If-Match': createRes.get('ETag') });

      const statuses = results.map(([, res]) => res.statusCode);
      expect(statuses.filter(status => status === 200)).to.have.length(1);
      for (const status of statuses) {
        expect(status).to.be.oneOf([200, 409, 412]);
      }
    });
  });

  describe('Range requests over HTTP', function () {
    const CONTENT = '0123456789';

    before(async function () {
      const username = 'automated-test-' + Math.round(Math.random() * Number.MAX_SAFE_INTEGER);
      const user = await this.store.createUser({ username, contactURL: 'r@s.tt' }, new Set());
      this.userIdRange = user.username;
      const [, putRes] = await callMiddleware(this.handler, {
        method: 'PUT',
        url: `/${this.userIdRange}/range/digits`,
        headers: { 'Content-Length': CONTENT.length, 'Content-Type': 'text/plain' },
        body: CONTENT
      });
      expect(putRes.statusCode).to.equal(201);

      const app = express();
      app.set('folder_items_contain_type', true);
      app.use((_req, res, next) => { res.logNotes = new Set(); next(); });
      app.use(this.handler);
      this.rangeServer = app.listen(0, '127.0.0.1');
      await once(this.rangeServer, 'listening');
      this.rangeUrl = `http://127.0.0.1:${this.rangeServer.address().port}/${this.userIdRange}/range/digits`;
    });

    after(async function () {
      if (this.rangeServer) {
        this.rangeServer.closeAllConnections();
        await new Promise(resolve => this.rangeServer.close(resolve));
      }
      await deleteUsersLoggingFailures(this.accountMgr, [this.userIdRange]);
    });

    it('returns the whole document without a Range header', async function () {
      const res = await fetch(this.rangeUrl);
      expect(res.status).to.equal(200);
      // relayed from S3, so absent if the S3 implementation doesn't send it
      expect(res.headers.get('Accept-Ranges')).to.be.oneOf(['bytes', null]);
      expect(await res.text()).to.equal(CONTENT);
    });

    it('returns 206 with the requested bytes', async function () {
      const res = await fetch(this.rangeUrl, { headers: { Range: 'bytes=2-5' } });
      expect(res.status).to.equal(206);
      expect(res.headers.get('Content-Range')).to.equal(`bytes 2-5/${CONTENT.length}`);
      expect(res.headers.get('Content-Length')).to.equal('4');
      expect(await res.text()).to.equal('2345');
    });

    it('returns 206 with the last bytes for a suffix range', async function () {
      const res = await fetch(this.rangeUrl, { headers: { Range: 'bytes=-3' } });
      expect(res.status).to.equal(206);
      expect(res.headers.get('Content-Range')).to.equal(`bytes 7-9/${CONTENT.length}`);
      expect(await res.text()).to.equal('789');
    });

    it('ignores Range on HEAD', async function () {
      const res = await fetch(this.rangeUrl, { method: 'HEAD', headers: { Range: 'bytes=2-5' } });
      expect(res.status).to.equal(200);
      expect(res.headers.get('Content-Range')).to.equal(null);
    });

    it('returns 416 for a range beyond the end of the document', async function () {
      const res = await fetch(this.rangeUrl, { headers: { Range: 'bytes=100-200' } });
      expect(res.status).to.equal(416);
      expect(res.headers.get('Content-Range')).to.equal(`bytes */${CONTENT.length}`);
    });
  });

  describe('Content-Type over HTTP', function () {
    before(async function () {
      const username = 'automated-test-' + Math.round(Math.random() * Number.MAX_SAFE_INTEGER);
      const user = await this.store.createUser({ username, contactURL: 'r@s.tt' }, new Set());
      this.userIdContentType = user.username;
      const [, putRes] = await callMiddleware(this.handler, {
        method: 'PUT',
        url: `/${this.userIdContentType}/types/doc.csv`,
        headers: { 'Content-Length': 2, 'Content-Type': 'text/csv' },
        body: 'a,b,c'
      });
      expect(putRes.statusCode).to.equal(201);

      const app = express();
      app.set('folder_items_contain_type', true);
      app.use((_req, res, next) => { res.logNotes = new Set(); next(); });
      app.use(this.handler);
      this.contentTypeServer = app.listen(0, '127.0.0.1');
      await once(this.contentTypeServer, 'listening');
    });

    after(async function () {
      if (this.contentTypeServer) {
        this.contentTypeServer.closeAllConnections();
        await new Promise(resolve => this.contentTypeServer.close(resolve));
      }
      await deleteUsersLoggingFailures(this.accountMgr, [this.userIdContentType]);
    });

    it('returns the Content-Type a document was stored with, without adding a charset', async function () {
      const { port } = this.contentTypeServer.address();
      const url = `http://127.0.0.1:${port}/${this.userIdContentType}/types/doc.csv`;

      const getRes = await fetch(url);
      expect(getRes.status).to.equal(200);
      expect(getRes.headers.get('Content-Type')).to.equal('text/csv');
      expect(await getRes.text()).to.equal('a,b,c');

      const headRes = await fetch(url, { method: 'HEAD' });
      expect(headRes.status).to.equal(200);
      expect(headRes.headers.get('Content-Type')).to.equal('text/csv');
    });
  });
});
