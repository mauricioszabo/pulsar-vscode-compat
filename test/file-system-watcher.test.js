'use strict';

const assert = require('assert');

function withFakeAtom(run) {
  const previousAtom = global.atom;
  global.atom = { project: { getPaths() { return []; } } };
  try {
    return run();
  } finally {
    global.atom = previousAtom;
  }
}

function test(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  }
}

test('file-system-watcher module loads without external minimatch dependency', () => {
  const watcherModule = require('../lib/types/file-system-watcher');
  assert.strictEqual(typeof watcherModule.FileSystemWatcher, 'function');
  assert.deepStrictEqual(watcherModule.FileChangeType, { Changed: 1, Created: 2, Deleted: 3 });
});

test('file-system-watcher matches common VSCode glob patterns', () => {
  const { FileSystemWatcher } = require('../lib/types/file-system-watcher');
  withFakeAtom(() => {
    const watcher = new FileSystemWatcher('**/*.js');
    try {
      assert.strictEqual(watcher._matches('/workspace/src/index.js', '/workspace'), true);
      assert.strictEqual(watcher._matches('/workspace/src/index.ts', '/workspace'), false);
    } finally {
      watcher.dispose();
    }
  });
});

// Claude Code watches ~/.claude.json as RelativePattern(homedir, '.claude.json').
// Pulsar's watchPath is always recursive, so handing it the base directory made
// Pulsar's watcher worker crawl and watch the whole home directory at 100% CPU.
// VSCode watches such single-level patterns non-recursively.
(async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const Module = require('module');

  const recursiveRoots = [];
  const fakeAtomModule = path.join(os.tmpdir(), 'fake-atom-module-for-watcher-test.js');
  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function(request, ...rest) {
    if (request === 'atom') return fakeAtomModule;
    return originalResolve.call(this, request, ...rest);
  };
  require.cache[fakeAtomModule] = {
    id: fakeAtomModule, filename: fakeAtomModule, loaded: true,
    exports: { watchPath(root) { recursiveRoots.push(root); return Promise.resolve({ dispose() {} }); } }
  };

  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'vscode-watcher-shallow-'));
  fs.mkdirSync(path.join(tmp, 'nested'));
  const previousAtom = global.atom;
  global.atom = { project: { getPaths() { return []; } } };
  const { FileSystemWatcher } = require('../lib/types/file-system-watcher');
  const watcher = new FileSystemWatcher({ baseUri: { fsPath: tmp }, pattern: 'settings.json' });
  const events = [];
  watcher.onDidCreate(uri => events.push(['create', uri.fsPath]));
  watcher.onDidChange(uri => events.push(['change', uri.fsPath]));
  watcher.onDidDelete(uri => events.push(['delete', uri.fsPath]));
  const settle = () => new Promise(resolve => setTimeout(resolve, 150));
  const target = path.join(tmp, 'settings.json');

  try {
    assert.deepStrictEqual(recursiveRoots, [], 'a single-level RelativePattern must not start a recursive watcher on its base');

    await settle();
    fs.writeFileSync(path.join(tmp, 'nested', 'settings.json'), '{}');
    fs.writeFileSync(path.join(tmp, 'other.json'), '{}');
    fs.writeFileSync(target, '{}');
    await settle();
    fs.appendFileSync(target, ' ');
    await settle();
    fs.unlinkSync(target);
    await settle();

    const kinds = new Set(events.map(([kind]) => kind));
    assert(events.every(([, file]) => file === target), `only direct matches should fire: ${JSON.stringify(events)}`);
    assert(kinds.has('create') && kinds.has('change') && kinds.has('delete'), `expected create/change/delete: ${JSON.stringify(events)}`);
    console.log('ok - file-system-watcher watches single-level RelativePatterns without recursing into the base');
  } catch (error) {
    console.error('not ok - file-system-watcher watches single-level RelativePatterns without recursing into the base');
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  } finally {
    watcher.dispose();
    global.atom = previousAtom;
    Module._resolveFilename = originalResolve;
    delete require.cache[fakeAtomModule];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
