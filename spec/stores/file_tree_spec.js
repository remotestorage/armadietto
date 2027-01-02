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

  // “a@b” and “a%40b” share one entry in the metadata, which describes the document written last.
  for (const [username, older, newer, name] of [
    ['collider1', 'a%40b', 'a%2540b', 'a%40b'],
    ['collider2', 'a%2540b', 'a%40b', 'a@b']
  ]) {
    it(`lists “${name}” when it was written after a document with the same stored name`, async () => {
      await store.createUser({ username, email: 'collider@example.com', password: 'zipwire' });
      await store.put(username, `/docs/${older}`, 'text/plain', Buffer.from('old'));
      fs.utimesSync(store.dataPath(username, `/docs/${older}`), 1, 1);
      await store.put(username, `/docs/${newer}`, 'text/plain', Buffer.from('edited'));
      const { item } = await store.get(username, '/docs/');
      expect(item.items).to.have.all.keys(name);
      expect(item.items[name]['Content-Length']).to.equal(6);
      const { item: document } = await store.get(username, `/docs/${encodeURIComponent(name)}`);
      expect(document.value).to.deep.equal(Buffer.from('edited'));
    });
  }
});
