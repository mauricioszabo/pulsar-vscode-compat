'use strict';

const assert = require('assert');

function clearCommandsRequireCache() {
  delete require.cache[require.resolve('../lib/namespaces/commands')];
}

async function test(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  }
}

global.atom = {
  packages: {
    getLoadedPackages() { return []; }
  },
  commands: {
    add() { return { dispose() {} }; },
    findCommands() { return []; }
  }
};

(async () => {
  await test('Pendant New Chat reveals its webview after creating the session', async () => {
    clearCommandsRequireCache();
    const commands = require('../lib/namespaces/commands');
    const calls = [];

    commands.registerCommand('pendant.chatView.focus', async () => {
      calls.push('focus');
    });
    commands.registerCommand('pendant.newChat', async () => {
      calls.push('newChat');
      return 'created';
    });

    const result = await commands.executeCommand('pendant.newChat');
    assert.strictEqual(result, 'created');
    assert.deepStrictEqual(calls, ['newChat', 'focus']);
  });
})();
