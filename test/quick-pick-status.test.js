'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

function fakeElement(tag) {
  const listeners = new Map();
  const classes = new Set();
  const element = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attributes: {},
    dataset: {},
    style: {},
    textContent: '',
    value: '',
    classList: {
      add(...names) { names.forEach(name => classes.add(name)); },
      remove(...names) { names.forEach(name => classes.delete(name)); },
      toggle(name, force) {
        const enabled = force === undefined ? !classes.has(name) : force;
        if (enabled) classes.add(name); else classes.delete(name);
        return enabled;
      },
      contains(name) { return classes.has(name); }
    },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    prepend(child) { this.children.unshift(child); child.parentNode = this; return child; },
    replaceChildren(...children) {
      this.children = [];
      children.forEach(child => this.appendChild(child));
    },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    removeEventListener(type, listener) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter(candidate => candidate !== listener));
    },
    dispatch(type, event = {}) {
      event.target = event.target || this;
      event.currentTarget = this;
      event.preventDefault = event.preventDefault || (() => {});
      event.stopPropagation = event.stopPropagation || (() => {});
      for (const listener of listeners.get(type) || []) listener(event);
    },
    setAttribute(name, value) { this.attributes[name] = value; this[name] = value; },
    focus() { this.focused = true; },
    remove() { this.removed = true; },
    querySelector(selector) {
      const wanted = selector.toUpperCase();
      const queue = [...this.children];
      while (queue.length) {
        const child = queue.shift();
        if (child.tagName === wanted) return child;
        queue.push(...(child.children || []));
      }
      return null;
    },
    get className() { return [...classes].join(' '); },
    set className(value) {
      classes.clear();
      String(value).split(/\s+/).filter(Boolean).forEach(name => classes.add(name));
    }
  };
  return element;
}

function findElements(root, predicate) {
  const matches = [];
  const queue = [root];
  while (queue.length) {
    const element = queue.shift();
    if (predicate(element)) matches.push(element);
    queue.push(...(element.children || []));
  }
  return matches;
}

function clearCompatRequireCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.includes('/lib/')) delete require.cache[key];
  }
}

function installGlobals() {
  let modalPanel;
  const commandHandlers = new Map();
  const dispatches = [];

  global.document = {
    body: fakeElement('body'),
    head: fakeElement('head'),
    documentElement: fakeElement('html'),
    createElement: fakeElement,
    querySelector() { return null; },
    getElementById() { return null; },
    hasFocus() { return true; }
  };
  global.window = {
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle() {
      return {
        color: 'rgb(220, 220, 220)',
        backgroundColor: 'rgb(30, 30, 30)',
        fontSize: '14px',
        fontFamily: 'sans-serif',
        borderColor: 'rgb(60, 60, 60)',
        getPropertyValue() { return ''; }
      };
    }
  };
  global.atom = {
    getVersion() { return 'test'; },
    project: {
      getPaths() { return []; },
      getDirectories() { return []; },
      onDidChangePaths() { return { dispose() {} }; }
    },
    workspace: {
      getActiveTextEditor() { return null; },
      getTextEditors() { return []; },
      observeTextEditors() { return { dispose() {} }; },
      onDidChangeActiveTextEditor() { return { dispose() {} }; },
      addOpener() { return { dispose() {} }; },
      open() { return Promise.resolve(); },
      addModalPanel({ item }) {
        modalPanel = {
          item,
          destroyed: false,
          destroy() { this.destroyed = true; }
        };
        return modalPanel;
      }
    },
    views: { getView() { return document.body; } },
    commands: {
      add(_target, commands) {
        for (const [name, handler] of Object.entries(commands)) commandHandlers.set(name, handler);
        return { dispose() {} };
      },
      dispatch(_target, name) {
        dispatches.push(name);
        const handler = commandHandlers.get(name);
        return handler ? handler() : undefined;
      },
      findCommands() { return []; }
    },
    config: {
      get() {},
      set() { return Promise.resolve(); },
      observe() { return { dispose() {} }; },
      onDidChange() { return { dispose() {} }; }
    },
    notifications: {
      addInfo() { return { onDidDismiss() {} }; },
      addWarning() { return { onDidDismiss() {} }; },
      addError() { return { onDidDismiss() {} }; }
    },
    packages: { getLoadedPackages() { return []; } },
    themes: {
      getActiveThemeNames() { return []; },
      onDidChangeActiveThemes() { return { dispose() {} }; }
    }
  };

  return {
    get modalPanel() { return modalPanel; },
    dispatches
  };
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

(async () => {
  await test('createQuickPick opens without an installed atom-select-list dependency', async () => {
    clearCompatRequireCache();
    const state = installGlobals();
    const vscode = require('../lib/vscode');
    const quickPick = vscode.window.createQuickPick();
    const selected = { label: 'http://localhost:8080' };
    let accepted = false;

    quickPick.items = [selected];
    quickPick.onDidAccept(() => { accepted = true; });
    quickPick.show();

    assert.ok(state.modalPanel, 'a modal quick-pick panel should be created');
    assert.ok(state.modalPanel.item.classList.contains('vscode-quick-pick'));
    assert.deepStrictEqual(quickPick.activeItems, [selected]);

    const input = state.modalPanel.item.querySelector('input');
    assert.ok(input, 'the quick pick should have a focused input');
    input.dispatch('keydown', { key: 'Enter' });

    assert.strictEqual(accepted, true);
    assert.deepStrictEqual(quickPick.selectedItems, [selected]);
  });

  await test('createQuickPick updates items while the user types a server URL', async () => {
    clearCompatRequireCache();
    const state = installGlobals();
    const vscode = require('../lib/vscode');
    const quickPick = vscode.window.createQuickPick();
    const customServer = { label: 'https://tabby.example.test', endpoint: 'https://tabby.example.test' };

    quickPick.items = [{ label: 'http://localhost:8080', endpoint: 'http://localhost:8080' }];
    quickPick.onDidChangeValue(value => {
      quickPick.items = value === customServer.endpoint ? [customServer] : [];
    });
    quickPick.show();

    const input = state.modalPanel.item.querySelector('input');
    input.value = customServer.endpoint;
    input.dispatch('input');

    assert.deepStrictEqual(quickPick.activeItems, [customServer]);
  });

  await test('createQuickPick reports item-button clicks', async () => {
    clearCompatRequireCache();
    const state = installGlobals();
    const vscode = require('../lib/vscode');
    const quickPick = vscode.window.createQuickPick();
    const button = { iconPath: new vscode.ThemeIcon('settings-remove'), tooltip: 'Remove server' };
    const item = { label: 'https://tabby.example.test', buttons: [button] };
    let event;

    quickPick.items = [item];
    quickPick.onDidTriggerItemButton(value => { event = value; });
    quickPick.show();

    const buttonElement = state.modalPanel.item.querySelector('button');
    assert.ok(buttonElement, 'the item button should be rendered');
    buttonElement.dispatch('click');
    assert.deepStrictEqual(event, { item, button });
  });

  await test('createQuickPick renders ThemeIcon entries', async () => {
    clearCompatRequireCache();
    const state = installGlobals();
    const vscode = require('../lib/vscode');
    const quickPick = vscode.window.createQuickPick();
    quickPick.items = [{ label: 'Settings', iconPath: new vscode.ThemeIcon('settings') }];
    quickPick.show();

    const icon = state.modalPanel.item.querySelector('span');
    assert.ok(icon, 'the item icon should be rendered');
    assert.ok(icon.classList.contains('icon-gear'));
    const row = findElements(state.modalPanel.item, element => element.classList && element.classList.contains('has-icon'))[0];
    assert.ok(row);
    assert.ok(row.children[0].classList.contains('select-list-item-icon'));
    assert.ok(row.children[1].classList.contains('select-list-item-main'));
  });

  await test('createQuickPick attaches section labels to the next item and omits empty groups', async () => {
    clearCompatRequireCache();
    const state = installGlobals();
    const vscode = require('../lib/vscode');
    const quickPick = vscode.window.createQuickPick();
    quickPick.items = [
      { label: 'status', kind: vscode.QuickPickItemKind.Separator },
      { label: 'Status: Disconnected', description: 'Update the settings to connect to Tabby Server' },
      { label: 'chat', kind: vscode.QuickPickItemKind.Separator },
      { label: 'code completion', kind: vscode.QuickPickItemKind.Separator },
      { label: 'settings', kind: vscode.QuickPickItemKind.Separator },
      { label: 'Connect to Server' },
      { label: 'Settings' }
    ];
    quickPick.show();

    const groups = findElements(state.modalPanel.item, element => element.classList && element.classList.contains('select-list-item-group'));
    assert.deepStrictEqual(groups.map(element => element.textContent), ['status', 'settings']);
    const separators = findElements(state.modalPanel.item, element => element.classList && element.classList.contains('select-list-separator'));
    assert.strictEqual(separators.length, 0);
    const mains = findElements(state.modalPanel.item, element => element.classList && element.classList.contains('select-list-item-main'));
    assert.strictEqual(mains.length, 3);
  });

  await test('createQuickPick keeps the hovered row stable so mouse clicks execute commands', async () => {
    clearCompatRequireCache();
    const state = installGlobals();
    const vscode = require('../lib/vscode');
    let commandCalls = 0;
    vscode.commands.registerCommand('tabby.connectToServer', () => { commandCalls += 1; });
    const quickPick = vscode.window.createQuickPick();
    quickPick.items = [{ label: 'Connect to Server', command: 'tabby.connectToServer' }];
    quickPick.onDidAccept(() => {
      const command = quickPick.activeItems[0] && quickPick.activeItems[0].command;
      quickPick.hide();
      if (command) vscode.commands.executeCommand(command);
    });
    quickPick.show();

    const row = findElements(state.modalPanel.item, element => element.classList && element.classList.contains('select-list-item'))[0];
    row.dispatch('mouseenter');
    const currentRow = findElements(state.modalPanel.item, element => element.classList && element.classList.contains('select-list-item'))[0];
    assert.strictEqual(currentRow, row, 'hovering must not replace the pending click target');
    row.dispatch('click');
    await Promise.resolve();
    assert.strictEqual(commandCalls, 1);
  });

  await test('QuickPick uses a dedicated polished modal stylesheet', async () => {
    const packageMeta = require('../package.json');
    assert.ok(packageMeta.styleSheets.includes('quick-pick.less'));
    const stylesheet = fs.readFileSync(path.join(__dirname, '..', 'styles', 'quick-pick.less'), 'utf8');
    assert.match(stylesheet, /\.vscode-quick-pick/);
    assert.match(stylesheet, /min\(720px, calc\(100vw - 12px\)\)/);
    assert.match(stylesheet, /\.select-list-separator/);
    assert.match(stylesheet, /&\.selected/);
    assert.match(stylesheet, /--vscode-quickInput-background/);
    assert.doesNotMatch(stylesheet, /--vscode-font-size/);
    assert.match(stylesheet, /font-size:\s*@font-size;/);
  });

  await test('showInputBox renders VSCode title, placeholder, and keyboard hint', async () => {
    clearCompatRequireCache();
    const state = installGlobals();
    const vscode = require('../lib/vscode');
    const result = vscode.window.showInputBox({
      title: 'Connect to Tabby Server',
      prompt: 'Enter your authentication token',
      placeHolder: 'auth_*****',
      password: true
    });

    assert.ok(state.modalPanel, 'a modal input panel should be created');
    assert.ok(state.modalPanel.item.classList.contains('vscode-input-box'));

    const title = findElements(state.modalPanel.item, element =>
      element.classList && element.classList.contains('vscode-input-box-title'))[0];
    const prompt = findElements(state.modalPanel.item, element =>
      element.classList && element.classList.contains('vscode-input-box-prompt'))[0];
    const hint = findElements(state.modalPanel.item, element =>
      element.classList && element.classList.contains('vscode-input-box-hint'))[0];
    const input = state.modalPanel.item.querySelector('input');

    assert.strictEqual(title.textContent, 'Connect to Tabby Server');
    assert.strictEqual(prompt.textContent, 'Enter your authentication token');
    assert.strictEqual(input.placeholder, 'auth_*****');
    assert.strictEqual(input.type, 'password');
    assert.strictEqual(hint.textContent, "Press 'Enter' to confirm your input or 'Escape' to cancel");

    input.value = 'auth_secret';
    input.dispatch('keydown', { key: 'Enter' });
    assert.strictEqual(await result, 'auth_secret');
    assert.strictEqual(state.modalPanel.destroyed, true);
  });

  await test('showInputBox cancels on Escape', async () => {
    clearCompatRequireCache();
    const state = installGlobals();
    const vscode = require('../lib/vscode');
    const result = vscode.window.showInputBox({ placeHolder: 'auth_*****' });
    const input = state.modalPanel.item.querySelector('input');

    input.dispatch('keydown', { key: 'Escape' });
    assert.strictEqual(await result, undefined);
  });

  await test('StatusBarItem renders codicons and dispatches its command', async () => {
    clearCompatRequireCache();
    const state = installGlobals();
    const { StatusBarItem, StatusBarAlignment } = require('../lib/types/status-bar-item');
    const statusBar = {
      addRightTile({ item }) { this.item = item; return { destroy() {} }; }
    };
    const item = new StatusBarItem(StatusBarAlignment.Right, 0, statusBar);
    item.text = '$(loading~spin) Tabby';
    item.command = { command: 'tabby.commandPalette.trigger', title: 'Show Tabby Command Palette' };
    item.show();

    assert.strictEqual(statusBar.item.children.length, 2);
    assert.ok(statusBar.item.children[0].classList.contains('icon'));
    assert.ok(statusBar.item.children[0].classList.contains('icon-sync'));
    assert.ok(statusBar.item.children[0].classList.contains('vscode-status-bar-icon-spin'));
    assert.strictEqual(statusBar.item.children[1].textContent, ' Tabby');

    statusBar.item.dispatch('click');
    assert.deepStrictEqual(state.dispatches, ['tabby.commandPalette.trigger']);
  });
})();
