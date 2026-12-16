'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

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

function clearCommandsRequireCache() {
  delete require.cache[require.resolve('../lib/namespaces/commands')];
}

function createFixture() {
  const packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsar-vscode-command-metadata-'));
  const extensionRoot = path.join(packageRoot, 'extension');
  fs.mkdirSync(extensionRoot, { recursive: true });
  fs.writeFileSync(path.join(extensionRoot, 'package.json'), JSON.stringify({
    name: 'vscode-pi',
    publisher: 'cdervis',
    displayName: '%package.displayName%',
    contributes: {
      commands: [{
        command: 'pendant.newChat',
        title: '%commands.pendant.newChat.title%',
        category: '%commands.category%'
      }, {
        command: 'pendant.newChatBesideEditor',
        title: '%commands.pendant.newChatInEditor.title%',
        category: '%commands.category%'
      }],
      menus: {
        commandPalette: [{
          command: 'pendant.newChatBesideEditor',
          when: 'false'
        }]
      },
      views: {
        'pendant-container': [{
          type: 'webview',
          id: 'pendant.chatView',
          name: '%views.pendant.chatView.name%'
        }]
      }
    }
  }), 'utf8');
  fs.writeFileSync(path.join(extensionRoot, 'package.nls.json'), JSON.stringify({
    'package.displayName': 'Pendant - Pi Agent for VS Code',
    'commands.category': 'Pendant',
    'commands.pendant.newChat.title': 'New Chat',
    'commands.pendant.newChatInEditor.title': 'New Chat in Editor',
    'views.pendant.chatView.name': 'Pendant'
  }), 'utf8');
  return packageRoot;
}

function installAtom(packageRoot, listeners) {
  global.atom = {
    packages: {
      getLoadedPackages() { return [{ path: packageRoot }]; }
    },
    commands: {
      add(_target, commands) {
        for (const [command, listener] of Object.entries(commands)) listeners.set(command, listener);
        return { dispose() {} };
      },
      findCommands() { return []; }
    }
  };
}

test('localizes contributed command titles and categories from package.nls.json', () => {
  const packageRoot = createFixture();
  const listeners = new Map();
  installAtom(packageRoot, listeners);
  clearCommandsRequireCache();

  const commands = require('../lib/namespaces/commands');
  commands.registerCommand('pendant.newChat', () => {});

  const listener = listeners.get('pendant.newChat');
  assert.strictEqual(listener.displayName, 'Pendant: New Chat');
  assert.strictEqual(listener.hiddenInCommandPalette, undefined);
  assert.strictEqual(listener.vscodeExtensionName, 'Pendant - Pi Agent for VS Code');
});

test('hides commands excluded from VSCode commandPalette menus', () => {
  const packageRoot = createFixture();
  const listeners = new Map();
  installAtom(packageRoot, listeners);
  clearCommandsRequireCache();

  const commands = require('../lib/namespaces/commands');
  commands.registerCommand('pendant.newChatBesideEditor', () => {});

  const listener = listeners.get('pendant.newChatBesideEditor');
  assert.strictEqual(listener.displayName, 'Pendant: New Chat in Editor');
  assert.strictEqual(listener.hiddenInCommandPalette, true);
});

test('labels the implicit focus command generated for a contributed view', () => {
  const packageRoot = createFixture();
  const listeners = new Map();
  installAtom(packageRoot, listeners);
  clearCommandsRequireCache();

  const commands = require('../lib/namespaces/commands');
  commands.registerCommand('pendant.chatView.focus', () => {});

  const listener = listeners.get('pendant.chatView.focus');
  assert.strictEqual(listener.displayName, 'Focus on Pendant View');
  assert.strictEqual(listener.vscodeCommand, 'pendant.chatView.focus');
});
