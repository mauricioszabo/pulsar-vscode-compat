'use strict';

// Electron's renderer replaces Module.wrap with a wrapper that also declares
// process, global and Buffer as parameters. Loaders that compile with
// Module.wrap themselves and call the result with only Node's five arguments
// (Claude Code 2.x start.js) then see `process === undefined`.

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { generateWrapperMain } = require('../lib/ui/install-vsx');

const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'vscode-wrapper-module-wrap-'));
const wrapper = path.join(tmp, 'vscode-test-extension');
const compat = path.join(tmp, 'pulsar-vscode-compat');
fs.mkdirSync(path.join(wrapper, 'lib'), { recursive: true });
fs.mkdirSync(path.join(wrapper, 'extension'), { recursive: true });
fs.mkdirSync(path.join(compat, 'lib'), { recursive: true });

fs.writeFileSync(path.join(wrapper, 'package.json'), JSON.stringify({
  name: 'vscode-test-extension',
  _vscodeExtension: { id: 'test.module-wrap', main: './start.js' }
}));
fs.writeFileSync(path.join(wrapper, 'lib', 'main.js'), generateWrapperMain());
fs.writeFileSync(path.join(wrapper, 'extension', 'start.js'), `
  const Module = require('module');
  const path = require('path');
  const vm = require('vm');
  const file = path.join(__dirname, 'extension.js');
  const text = require('fs').readFileSync(file, 'utf8');
  const run = new vm.Script(Module.wrap(text), { filename: file }).runInThisContext();
  run.call(module.exports, module.exports, require, module, file, __dirname);
`);
fs.writeFileSync(path.join(wrapper, 'extension', 'extension.js'), `
  const level = process.env.CLAUDE_CODE_DEBUG_LOG_LEVEL;
  exports.activate = function() { return { loaded: true, sawProcess: typeof process, sawBuffer: typeof Buffer, level }; };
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
const originalWrap = Module.wrap;
const electronWrap = function(script) {
  return '(function (exports, require, module, __filename, __dirname, process, global, Buffer) { ' +
    'return function (exports, require, module, __filename, __dirname) { ' + script +
    '\n}.call(this, exports, require, module, __filename, __dirname); });';
};

// Electron's own loader calls the compiled wrapper with all eight arguments;
// emulate that so modules compiled by the loader itself still see `process`.
const originalCompile = Module.prototype._compile;
const electronCompile = function(content, filename) {
  const compiled = vm.runInThisContext(Module.wrap(content), { filename });
  return compiled.call(this.exports, this.exports, Module.createRequire(filename), this,
    filename, path.dirname(filename), process, global, Buffer);
};

(async () => {
  try {
    Module.wrap = electronWrap;
    Module.prototype._compile = electronCompile;
    global.atom = {
      packages: {
        getAvailablePackageNames() { return ['pulsar-vscode-compat']; },
        isPackageDisabled() { return false; },
        activatePackage() { return Promise.resolve({ path: compat }); }
      }
    };

    const main = require(path.join(wrapper, 'lib', 'main.js'));
    await main.activate({});

    assert.deepStrictEqual(global.__pulsarVscodeExtensionExports.get('test.module-wrap'), {
      loaded: true,
      sawProcess: 'object',
      sawBuffer: 'function',
      level: undefined
    });
    assert.strictEqual(Module.wrap, electronWrap, 'the host Module.wrap must be restored after loading the extension');
    console.log('ok - generated wrappers load extensions that compile with Module.wrap under Electron renderer wrappers');
  } finally {
    Module.prototype._compile = originalCompile;
    Module.wrap = originalWrap;
    global.atom = originalAtom;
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
