/* eslint-env mocha, chai, node */
/* eslint-disable no-unused-expressions */

const { mockAccountFactory } = require('../util/mockAccount');
const http = require('http');
const { configureLogger } = require('../../lib/logger');
const { shouldImplementWebFinger } = require('../web_finger.spec');
const chai = require('chai');
const expect = chai.expect;
chai.use(require('chai-http'));

describe('Web Finger (modular)', function () {
  before(async function () {
    configureLogger({ log_dir: './test-log', stdout: [], log_files: ['debug'] });

    this.app = await require('../../lib/appFactory')({
      hostIdentity: 'autotest.org',
      jwtSecret: 'swordfish',
      accountMgr: mockAccountFactory('autotest.org'),
      storeRouter: (_req, _res, next) => next()
    });
    this.app.locals.title = 'Test Armadietto';
    this.app.locals.host = 'localhost:xxxx';
    this.app.locals.signup = false;
    this.server = http.createServer(this.app);
    this.server.listen();

    await new Promise(resolve => {
      this.server.on('listening', () => {
        this.port = this.server.address().port;
        this.host = this.server.address().address + ':' + this.server.address().port;
        resolve();
      });
    });
  });

  after(function (done) {
    this.server.close(done);
  });

  shouldImplementWebFinger();

  it('redirects change-password to /signup', async function () {
    const res = await chai.request(this.app).get('/.well-known/change-password');
    expect(res).to.redirectTo(/^http:\/\/127.0.0.1:\d{1,5}\/signup$/);
  });

  it('announces support for Range requests on GET', async function () {
    const res = await chai.request(this.app).get('/.well-known/webfinger?resource=acct:darius@persia.gov');
    expect(res).to.have.status(200);
    expect(res.body.links[0].properties['http://tools.ietf.org/html/rfc7233']).to.equal('GET');
  });

  it('advertises passkey management endpoint', async function () {
    const res = await chai.request(this.app).get('/.well-known/passkey-endpoints');
    expect(res).to.have.status(200);
    expect(res).to.have.header('Strict-Transport-Security', /^max-age=\d{8,9}/);
    expect(res).to.be.json;
    expect(res).to.have.charset('utf-8');
    expect(res.body.manage).to.match(/^http:\/\/127.0.0.1:\d{1,5}\/account\/$/);
  });
});
