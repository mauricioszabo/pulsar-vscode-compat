'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

async function run() {
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      console.error(`not ok - ${name}`);
      console.error(error && error.stack ? error.stack : error);
      process.exitCode = 1;
    }
  }
}

test('ExtensionContext logUri has VSCode-like depth for extensions that derive User/keybindings.json', () => {
  const atomHome = path.join(os.tmpdir(), `pulsar-vscode-compat-home-${Date.now()}`);
  const oldAtomHome = process.env.ATOM_HOME;
  process.env.ATOM_HOME = atomHome;
  delete require.cache[require.resolve('../lib/types/extension-context')];
  const { ExtensionContext } = require('../lib/types/extension-context');

  try {
    const context = new ExtensionContext('kahole.magit', '/tmp/extension', 1, {});
    const derivedKeybindingsPath = path.resolve(path.join(
      context.logUri.fsPath,
      '..', '..', '..', '..', '..',
      'User',
      'keybindings.json'
    ));
    assert.strictEqual(derivedKeybindingsPath, path.join(atomHome, 'User', 'keybindings.json'));
  } finally {
    if (oldAtomHome === undefined) delete process.env.ATOM_HOME;
    else process.env.ATOM_HOME = oldAtomHome;
    delete require.cache[require.resolve('../lib/types/extension-context')];
  }
});

test('SecretStorage uses the host credential store with an extension-scoped service name', async () => {
  const calls = [];
  const keytar = {
    getPassword: async (service, key) => {
      calls.push(['get', service, key]);
      return 'stored-by-host';
    },
    setPassword: async (service, key, value) => {
      calls.push(['set', service, key, value]);
    },
    deletePassword: async (service, key) => {
      calls.push(['delete', service, key]);
      return true;
    }
  };
  const { SecretStorage } = require('../lib/types/extension-context');
  const secrets = new SecretStorage('TabbyML.vscode-tabby', keytar);

  await secrets.store('auth-token', 'opaque-value');
  assert.strictEqual(await secrets.get('auth-token'), 'stored-by-host');
  await secrets.delete('auth-token');
  assert.deepStrictEqual(calls, [
    ['set', 'pulsar-vscode-compat:TabbyML.vscode-tabby', 'auth-token', 'opaque-value'],
    ['get', 'pulsar-vscode-compat:TabbyML.vscode-tabby', 'auth-token'],
    ['delete', 'pulsar-vscode-compat:TabbyML.vscode-tabby', 'auth-token']
  ]);
});

test('ExtensionContext persists global state in the shared ATOM_HOME store with owner-only permissions', async () => {
  const atomHome = path.join(os.tmpdir(), `pulsar-vscode-compat-global-state-${Date.now()}`);
  const oldAtomHome = process.env.ATOM_HOME;
  process.env.ATOM_HOME = atomHome;
  const { ExtensionContext } = require('../lib/types/extension-context');

  try {
    const first = new ExtensionContext('TabbyML.vscode-tabby', '/tmp/extension', 1, {});
    await first.globalState.update('server.serverRecords', { 'http://localhost:8080': { record: 'opaque' } });

    const second = new ExtensionContext('TabbyML.vscode-tabby', '/tmp/extension', 1, {});
    assert.deepStrictEqual(second.globalState.get('server.serverRecords'), {
      'http://localhost:8080': { record: 'opaque' }
    });

    const statePath = path.join(atomHome, 'storage', 'vscode-compat', '_global', 'TabbyML.vscode-tabby', 'global-state.json');
    assert.strictEqual(fs.statSync(statePath).mode & 0o077, 0);

    const migrated = new ExtensionContext('TabbyML.vscode-tabby', '/tmp/extension', 1, {
      global: { 'server.serverRecords': { 'http://localhost:8080': { record: 'stale' } } }
    });
    await migrated._loadPersistentGlobalState();
    assert.deepStrictEqual(migrated.globalState.get('server.serverRecords'), {
      'http://localhost:8080': { record: 'opaque' }
    });
  } finally {
    if (oldAtomHome === undefined) delete process.env.ATOM_HOME;
    else process.env.ATOM_HOME = oldAtomHome;
    fs.rmSync(atomHome, { recursive: true, force: true });
  }
});

run();
