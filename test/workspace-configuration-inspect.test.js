'use strict';

const assert = require('assert');

function clearWorkspaceCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.endsWith('/lib/namespaces/workspace.js')) delete require.cache[key];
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

test('configuration inspect separates explicit global values from schema defaults', () => {
  clearWorkspaceCache();

  const rawValues = new Map();
  global.atom = {
    config: {
      mainSource: '/tmp/config.cson',
      get() { return 'default'; },
      getRawValue(key, options = {}) {
        if (!options.sources || options.sources.length === 0) {
          return rawValues.has(key) ? rawValues.get(key) : 'default';
        }
        assert.deepStrictEqual(options.sources, ['/tmp/config.cson']);
        return rawValues.get(key);
      }
    },
    packages: {
      getLoadedPackages() {
        return [{
          name: 'vscode-Anthropic-claude-code',
          metadata: {
            _vscodeExtension: { configSections: ['claudeCode'] }
          }
        }];
      },
      getAvailablePackagePaths() { return []; }
    }
  };

  const workspace = require('../lib/namespaces/workspace');
  const configuration = workspace.getConfiguration('claudeCode');

  assert.strictEqual(configuration.inspect('initialPermissionMode').globalValue, undefined);

  rawValues.set('vscode-Anthropic-claude-code.initialPermissionMode', 'acceptEdits');
  assert.strictEqual(configuration.inspect('initialPermissionMode').globalValue, 'acceptEdits');
});
