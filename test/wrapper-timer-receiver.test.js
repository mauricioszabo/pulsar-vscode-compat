'use strict';

// Chromium's window timer functions throw "Illegal invocation" when called
// with a receiver other than the window. Node's timers ignore the receiver,
// and Claude Code 2.x stores setTimeout as an instance field
// (`setTimer = setTimeout; this.setTimer(...)`). The generated wrapper must make
// the renderer's timers receiver-agnostic like Node's.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateWrapperMain } = require('../lib/ui/install-vsx');

const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'vscode-wrapper-timer-receiver-'));
const wrapper = path.join(tmp, 'vscode-test-extension');
const compat = path.join(tmp, 'pulsar-vscode-compat');
fs.mkdirSync(path.join(wrapper, 'lib'), { recursive: true });
fs.mkdirSync(path.join(wrapper, 'extension'), { recursive: true });
fs.mkdirSync(path.join(compat, 'lib'), { recursive: true });

fs.writeFileSync(path.join(wrapper, 'package.json'), JSON.stringify({
  name: 'vscode-test-extension',
  _vscodeExtension: { id: 'test.timer-receiver', main: './index.js' }
}));
fs.writeFileSync(path.join(wrapper, 'lib', 'main.js'), generateWrapperMain());
fs.writeFileSync(path.join(wrapper, 'extension', 'index.js'), `
  class Watchdog {
    constructor() {
      this.setTimer = setTimeout;
      this.clearTimer = clearTimeout;
      this.setRepeat = setInterval;
      this.clearRepeat = clearInterval;
    }
    arm() {
      const once = this.setTimer(() => {}, 1000);
      const repeat = this.setRepeat(() => {}, 1000);
      this.clearTimer(once);
      this.clearRepeat(repeat);
      return true;
    }
  }
  exports.activate = function() { return { armed: new Watchdog().arm() }; };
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
const timerNames = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'];
const originalTimers = Object.fromEntries(timerNames.map(name => [name, global[name]]));
const originalTimerMethods = Object.fromEntries(
  ['unref', 'ref', 'hasRef', 'refresh', 'close'].map(name => [name, Object.getOwnPropertyDescriptor(Number.prototype, name)])
);
let nextHandle = 70;

// Behaves like Chromium: numeric handles, and a brand check on the receiver.
function browserTimer(kind) {
  return function() {
    if (this !== undefined && this !== global) throw new TypeError('Illegal invocation');
    if (kind === 'set') { nextHandle += 1; return nextHandle; }
    return undefined;
  };
}

(async () => {
  try {
    global.setTimeout = browserTimer('set');
    global.setInterval = browserTimer('set');
    global.clearTimeout = browserTimer('clear');
    global.clearInterval = browserTimer('clear');
    global.atom = {
      packages: {
        getAvailablePackageNames() { return ['pulsar-vscode-compat']; },
        isPackageDisabled() { return false; },
        activatePackage() { return Promise.resolve({ path: compat }); }
      }
    };

    const main = require(path.join(wrapper, 'lib', 'main.js'));
    await main.activate({});

    assert.deepStrictEqual(global.__pulsarVscodeExtensionExports.get('test.timer-receiver'), { armed: true });
    console.log('ok - generated wrappers make browser timers callable with any receiver, like Node timers');
  } finally {
    global.atom = originalAtom;
    for (const name of timerNames) global[name] = originalTimers[name];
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
