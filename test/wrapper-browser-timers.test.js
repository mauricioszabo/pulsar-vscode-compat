'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateWrapperMain } = require('../lib/ui/install-vsx');

const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'vscode-wrapper-browser-timers-'));
const wrapper = path.join(tmp, 'vscode-test-extension');
const compat = path.join(tmp, 'pulsar-vscode-compat');
fs.mkdirSync(path.join(wrapper, 'lib'), { recursive: true });
fs.mkdirSync(path.join(wrapper, 'extension'), { recursive: true });
fs.mkdirSync(path.join(compat, 'lib'), { recursive: true });

fs.writeFileSync(path.join(wrapper, 'package.json'), JSON.stringify({
  name: 'vscode-test-extension',
  _vscodeExtension: { id: 'test.browser-timers', main: './index.js' }
}));
fs.writeFileSync(path.join(wrapper, 'lib', 'main.js'), generateWrapperMain());
fs.writeFileSync(path.join(wrapper, 'extension', 'index.js'), `
  const handle = setTimeout(function() {}, 20_000);
  handle.unref().ref().refresh();
  if (!handle.hasRef()) throw new Error('numeric browser timer should report itself as referenced');
  handle.close();
  exports.activate = function() { return { loaded: true }; };
`);
fs.writeFileSync(path.join(compat, 'lib', 'vscode.js'), `
  exports.ExtensionContext = class ExtensionContext {
    constructor() {
      this.globalState = { keys() { return []; }, get() {} };
      this.workspaceState = { keys() { return []; }, get() {} };
    }
    _loadPersistentGlobalState() { return Promise.resolve(); }
    _dispose() {}
  };
`);

const originalAtom = global.atom;
const originalSetTimeout = global.setTimeout;
const originalClearTimeout = global.clearTimeout;
const originalTimerMethods = Object.fromEntries(
  ['unref', 'ref', 'hasRef', 'refresh', 'close'].map(name => [name, Object.getOwnPropertyDescriptor(Number.prototype, name)])
);
const clearedHandles = [];
let nextHandle = 40;

(async () => {
  try {
    global.setTimeout = function() { nextHandle += 1; return nextHandle; };
    global.clearTimeout = function(handle) { clearedHandles.push(Number(handle)); };
    global.atom = {
      packages: {
        getAvailablePackageNames() { return ['pulsar-vscode-compat']; },
        isPackageDisabled() { return false; },
        activatePackage() { return Promise.resolve({ path: compat }); }
      }
    };

    const main = require(path.join(wrapper, 'lib', 'main.js'));
    await main.activate({});

    assert.deepStrictEqual(global.__pulsarVscodeExtensionExports.get('test.browser-timers'), { loaded: true });
    assert(clearedHandles.length >= 2, 'the wrapper probe and extension close() should clear their numeric timer handles');
    console.log('ok - generated wrappers provide Node timer-handle methods for browser numeric timers');
  } finally {
    global.atom = originalAtom;
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
    for (const [name, descriptor] of Object.entries(originalTimerMethods)) {
      if (descriptor) Object.defineProperty(Number.prototype, name, descriptor);
      else delete Number.prototype[name];
    }
    delete global.__pulsarVscodeCompatApi;
    delete global.__pulsarVscodeCompatPath;
    delete global.__pulsarVscodeExtensionExports;
    delete global.__pulsarVscodeExtensionActiveIds;
    delete global.__pulsarVscodeExtensionActivationPromises;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
