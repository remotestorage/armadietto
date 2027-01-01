/* eslint-env mocha, chai, node */
const fs = require('fs');
const path = require('path');
const { expect } = require('chai');
const rmrf = require('rimraf');
const FileTree = require('../../lib/stores/file_tree');
const { itBehavesLike } = require('bdd-lazy-var');
require('../store_spec');

describe('FileTree store', () => {
  const store = new FileTree({ path: path.join(__dirname, '/../../tmp/store') });
  after(() => {
    rmrf(path.join(__dirname, '/../../tmp/store'), () => {});
  });
  itBehavesLike('Stores', store);

  it('lists the decoded name of a document whose file is already gone during a deletion', async () => {
    await store.createUser({ username: 'deleter', email: 'deleter@example.com', password: 'zipwire' });
    await store.put('deleter', '/docs/me%40example.com%20100%25', 'text/plain', Buffer.from('a'));
    fs.unlinkSync(store.dataPath('deleter', '/docs/me%40example.com%20100%25'));
    const { item } = await store.get('deleter', '/docs/');
    expect(item.items).to.have.all.keys('me@example.com 100%');
  });
});
