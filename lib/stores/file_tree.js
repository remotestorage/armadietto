const core = require('./core');
const fs = require('fs');
const { promisify } = require('util');
const lockfile = require('lockfile');
const mkdirp = require('mkdirp');
const path = require('path');
const { getLogger } = require('../logger');

// promisify
const lock = promisify(lockfile.lock);
const unlock = promisify(lockfile.unlock);
const unlink = promisify(fs.unlink);
const readFile = promisify(fs.readFile);
const readdir = promisify(fs.readdir);
const stat = promisify(fs.stat);
const writeFile = promisify(fs.writeFile);

// The characters # $ & + , : ; = ? @ (“/” can't be part of an item name)
const NOT_DECODED_BY_DECODE_URI = /%(?:23|24|26|2B|2C|3A|3B|3D|3F|40)/gi;

/** Decodes one segment of a request path. “%2F” is kept, as an item name can't contain a slash. */
function decodeSegment (segment) {
  try {
    return decodeURIComponent(segment.replace(/%(2f)/gi, '%25$1'));
  } catch (e) { // malformed escape sequence
    return segment;
  }
}

class FileTree {
  constructor (options) {
    this._dir = path.resolve(options.path);
    this._timeout = options.lock_timeout_ms ?? 30000;
    this._stale = options.lock_stale_after_ms ?? 60000;
  }

  async _lock (username) {
    const lockPath = path.join(this._dir, username.substr(0, 2), username, '.lock');
    try {
      await lock(lockPath, { wait: this._timeout, stale: this._stale });
    } catch (e) {
      const err = new Error('Locked !?!?' + e.toString());
      getLogger().error('lock failed:', err);
      throw err;
    }
  }

  async _unlock (username) {
    const lockPath = path.join(this._dir, username.substr(0, 2), username, '.lock');
    await unlock(lockPath);
  }

  _authPath (username) {
    return this._resolvePath(username, 'auth.json');
  }

  _metaPath (username, pathname, isdir = false) {
    let p = this.dataPath(username, pathname);
    p = !isdir ? path.dirname(p) : p;
    return path.join(p, '.~meta');
  }

  readAuth (username) {
    return this.readJson(this._authPath(username));
  }

  async readMeta (username, pathname, isdir) {
    let metaData = await this.readJson(this._metaPath(username, pathname, isdir));
    if (!metaData) metaData = { items: {} };
    return metaData;
  }

  _resolvePath (username, pathname) {
    return path.join(this._dir, username.substr(0, 2), username, pathname);
  }

  dataPath (username, pathname) {
    return this._resolvePath(username, 'storage/' + pathname);
  }

  async createUser (params) {
    const errors = core.validateUser(params);
    if (errors.length > 0) throw new Error(errors[0]);

    const username = params.username;
    const authPath = this._authPath(username);

    const user = await this.readAuth(username);
    if (user) throw new Error('The username is already taken');

    await mkdirp(path.dirname(authPath));
    const hash = await core.hashPassword(params.password, null);
    const data = { email: params.email, password: hash };
    return writeFile(authPath, JSON.stringify(data, true, 2));
  }

  async readJson (path) {
    try {
      const content = await readFile(path);
      return content ? JSON.parse(content) : null;
    } catch (e) {
      if (e.code !== 'ENOENT') {
        getLogger().error('reading JSON failed:', e);
      }
      return null;
    }
  }

  async authenticate (params) {
    const username = params.username || '';
    const user = await this.readAuth(username);
    if (!user) throw new Error(`Username '${params.username}' not found`);
    const key = user.password.key;
    const hash = await core.hashPassword(params.password, user.password);
    if (hash.key === key) return true;

    throw new Error('Incorrect password');
  }

  async authorize (clientId, username, permissions) {
    const token = core.generateToken();
    const user = await this.readAuth(username);
    let category;

    user.sessions = user.sessions || {};
    const session = user.sessions[token] = { clientId, permissions: {} };

    // use lodash
    for (const scope in permissions) {
      category = scope.replace(/^\/?/, '/').replace(/\/?$/, '/');
      session.permissions[category] = {};
      for (let i = 0, n = permissions[scope].length; i < n; i++) {
        session.permissions[category][permissions[scope][i]] = true;
      }
    }

    await writeFile(this._authPath(username),
      JSON.stringify(user, true, 2));

    return token;
  }

  async revokeAccess (username, token) {
    await this._lock(username);
    const user = await this.readAuth(username);

    if (user && user.sessions && user.sessions[token]) {
      delete user.sessions[token];
    }
    await writeFile(this._authPath(username), JSON.stringify(user, true, 2));
    await this._unlock(username);
  }

  async permissions (username, token) {
    const user = await this.readAuth(username);
    if (!user) return {};
    const data = user.sessions;
    if (!data || !data[token]) return {};

    const permissions = data[token].permissions;
    if (!permissions) return {};
    const output = {};

    for (const category in permissions) {
      output[category] = Object.keys(permissions[category]).sort();
    }

    return output;
  }

  _versionMatch (versions, modified) {
    if (!versions || !modified) return false;
    return versions.find(version => modified === version.trim().replace(/"/g, ''));
  }

  async _etagMatchOrThrow (originalEtag, username, pathname, isdir) {
    const metadata = await this.readMeta(username, pathname, isdir);
    if (metadata.ETag !== originalEtag) {
      throw new Error('ETag mismatch');
    }
  }

  async _delay (t) {
    return new Promise(resolve => setTimeout(resolve.bind(null), t));
  }

  async get (username, pathname, versions, head = false) {
    const startTime = Date.now();

    for (;;) {
      try {
        return await this._lockfree_get(username, pathname, versions, head);
      } catch (e) {
        if (e.message === 'ETag mismatch') {
          const nowTime = Date.now();
          if (nowTime - startTime > this._timeout) {
            throw e;
          }
          await this._delay(100);
        } else {
          throw e;
        }
      }
    }
  }

  /**
   * Returns the items of a folder by their actual names. In the metadata, folder names are
   * percent-encoded, and document names were passed through decodeURI(), which doesn't decode
   * “@”, “&”, “+” etc. Items are looked up by those stored names, so they are only decoded here.
   */
  async _itemsByName (items, folderPath) {
    if (!Object.keys(items).some(storedName => storedName.includes('%'))) return items;

    // “a@b” and “a%40b” are both stored as “a%40b”, but the filenames differ.
    const filenames = new Map();
    for (const entry of await readdir(folderPath, { withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      let storedName;
      try {
        storedName = decodeURI(entry.name);
      } catch (e) { // malformed escape sequence: can't be a document
        continue;
      }
      // If both files exist, the metadata describes the one written last.
      const other = filenames.get(storedName);
      if (other && await this._modifiedTime(folderPath, other) > await this._modifiedTime(folderPath, entry.name)) continue;
      filenames.set(storedName, entry.name);
    }

    return Object.fromEntries(Object.entries(items).map(([storedName, item]) => {
      const name = storedName.endsWith('/')
        ? decodeSegment(storedName.slice(0, -1)) + '/'
        : filenames.has(storedName)
          ? decodeSegment(filenames.get(storedName))
          // While a document is being deleted, its file may already be gone.
          : storedName.replace(NOT_DECODED_BY_DECODE_URI, decodeURIComponent);
      return [name, item];
    }));
  }

  async _modifiedTime (folderPath, filename) {
    try {
      return (await stat(path.join(folderPath, filename))).mtimeMs;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return 0; // deleted since the folder was read
    }
  }

  async _lockfree_get (username, pathname, versions, head) {
    versions = versions && versions.split(',');
    const isdir = /\/$/.test(pathname);
    const basename = decodeURI(path.basename(pathname)) + (isdir ? '/' : '');
    const datapath = this.dataPath(username, pathname);

    const metadata = await this.readMeta(username, pathname, isdir);

    // resource exists?
    let ret;
    if (!isdir && !metadata.ETag) ret = { item: null };
    if (!isdir && !metadata.items[basename]) ret = { item: null };
    if (ret) {
      return ret;
    }

    // has client the same version of this resource?
    const currentETag = isdir ? metadata.ETag : metadata.items[basename].ETag;
    if (this._versionMatch(versions, currentETag)) {
      await this._etagMatchOrThrow(metadata.ETag, username, pathname, isdir);
      return { item: metadata, versionMatch: true };
    }

    // dir listing
    if (isdir) {
      const items = await this._itemsByName(metadata.items, datapath);
      await this._etagMatchOrThrow(metadata.ETag, username, pathname, isdir);
      return { item: { ...metadata, items } };
    } else {
      // do not include content on head request
      const blob = head ? '' : await readFile(datapath);
      await this._etagMatchOrThrow(metadata.ETag, username, pathname, isdir);

      if (blob === null) return { item: null };
      const item = metadata.items[basename];
      item.value = blob;
      return { item, versionMatch: false };
    }
  }

  async put (username, pathname, type, value, version) {
    const datapath = this.dataPath(username, pathname);
    const metapath = this._metaPath(username, pathname);
    const basename = decodeURI(path.basename(pathname));
    await this._lock(username);
    const metadata = await this.readMeta(username, pathname);
    let created = false;

    if (version) {
      if (version === '*'
        // check document existence when version '*' specified
        ? metadata.items && metadata.items[basename]
        // check version matches when specified
        : !metadata.items || !metadata.items[basename] ||
          version.replace(/"/g, '') !== metadata.items[basename].ETag
      ) {
        await this._unlock(username);
        return { conflict: true, created };
      }
    }

    if (metadata.items[`${basename}/`]) {
      await this._unlock(username);
      return { isDir: true, created };
    }

    // check if something in this path is already a file
    const paths = core.traversePath(pathname);
    const dirConflicts = (await Promise.all(
      paths.map(async ({ currentPath, upperBasename }) => {
        const meta = await this.readMeta(username, currentPath, true);
        if (upperBasename !== basename && meta.items && meta.items[upperBasename]) return true;
        return false;
      }))).some(i => i);

    if (dirConflicts) {
      await this._unlock(username);
      return { created, isDir: true };
    }

    // create path if does not exists
    if (!metadata.ETag) await mkdirp(path.dirname(datapath));

    try {
      await writeFile(datapath, value);
      const modified = Date.now().toString();
      created = !Object.prototype.hasOwnProperty.call(metadata.items, basename);
      // update metadata
      metadata.items[basename] = {
        ETag: modified,
        'Content-Type': type,
        'Content-Length': value.length
      };
      metadata.ETag = modified;
      await writeFile(metapath, JSON.stringify(metadata, true, 2));
      const paths = core.traversePath(pathname);
      await Promise.all(
        paths.map(async ({ currentPath, upperBasename }) => {
          const currentMeta = await this.readMeta(username, currentPath);
          currentMeta.ETag = modified;
          currentMeta.items[path.basename(currentPath) + '/'] = { ETag: modified };
          await writeFile(this._metaPath(username, currentPath), JSON.stringify(currentMeta, true, 2));
        }));
      await this._unlock(username);
      return { created, modified, conflict: false };
    } catch (error) {
      await this._unlock(username);
      getLogger().error('put failed:', error);
      return { created: false, conflict: false };
    }
  }

  async delete (username, pathname, version) {
    const datapath = this.dataPath(username, pathname);
    const basename = decodeURI(path.basename(pathname));
    const metapath = this._metaPath(username, pathname);

    await this._lock(username);
    const metadata = await this.readMeta(username, pathname);
    if (!metadata || !metadata.items[basename]) {
      await this._unlock(username);
      return { deleted: false, conflict: version };
    }
    // check if version matches when specified
    if (version) {
      if ((!metadata.items || !metadata.items[basename]) ||
        (metadata.items[basename].ETag !== version.replace(/"/g, ''))
      ) {
        await this._unlock(username);
        return { deleted: false, conflict: true };
      }
    }

    const itemVersion = metadata.items[basename].ETag;
    try {
      // remove file and update metadata
      await unlink(datapath);
      delete metadata.items[basename];
      metadata.ETag = Date.now().toString();
      await writeFile(metapath, JSON.stringify(metadata, true, 2));

      // update all parents
      const paths = core.traversePath(pathname);
      let upperMeta = metadata;
      const tasks = paths.map(({ currentPath, upperBasename }) => async () => {
        // read current metadata
        const currentMeta = await this.readMeta(username, currentPath);
        // remove folder from upper folder in case this is empty
        if (Object.keys(upperMeta.items).length === 0) {
          delete currentMeta.items[path.basename(currentPath) + '/'];
          currentMeta.ETag = metadata.ETag;
          await writeFile(this._metaPath(username, currentPath), JSON.stringify(currentMeta, true, 2));
        }
        upperMeta = currentMeta;
      });

      // resolve these promises sequentially (delete upper dir first)
      await tasks.reduce((promise, task) => {
        return promise.then(result => task().then(Array.prototype.concat.bind(result)));
      }, Promise.resolve([]));
    } catch (e) {
      await this._unlock(username);
      getLogger().error('delete failed:', e);
      return { deleted: false };
    }
    await this._unlock(username);
    return { modified: itemVersion, deleted: true };
  }

  // TODO use traversePath insteads
  async _updateParents (username, pathname, modified) {
    const parents = core.parents(pathname, false);
    for (let i = 1; i < parents.length; i++) {
      const metapath = this._metaPath(username, parents[i], true);
      const metadata = await this.readMeta(username, parents[i], true);
      const basepath = path.basename(parents[i - 1]) + '/';
      metadata.ETag = modified;
      metadata.items[basepath] = { ETag: modified };
      await writeFile(metapath, JSON.stringify(metadata, true, 2));
    }
  }
}

module.exports = FileTree;
