'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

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

test('webview API shim makes AbortSignal acceptable to events.setMaxListeners fallback', () => {
  const events = {
    calls: [],
    setMaxListeners(maxListeners, ...targets) {
      this.calls.push([maxListeners, targets]);
      const target = targets[0];
      if (target && typeof target.setMaxListeners === 'function') return target.setMaxListeners(maxListeners);
      throw new TypeError('The "eventTargets" argument must be an instance of EventEmitter or EventTarget. Received an instance of AbortSignal');
    }
  };
  class AbortSignal {
    addEventListener() {}
    removeEventListener() {}
  }
  class AbortController {
    constructor() { this.signal = new AbortSignal(); }
  }
  function EventTarget() {}

  const context = {
    window: { parent: { postMessage() {} } },
    globalThis: null,
    AbortSignal,
    AbortController,
    EventTarget,
    Function,
    Object,
    Array,
    Symbol,
    require(name) {
      if (name === 'events' || name === 'node:events') return events;
      throw new Error(`unexpected require ${name}`);
    }
  };
  context.globalThis = context;
  context.window.acquireVsCodeApi = undefined;
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'webview-api.js'), 'utf8');
  vm.runInContext(source, context);

  const signal = new context.AbortController().signal;
  assert.strictEqual(typeof signal.setMaxListeners, 'function');
  assert.doesNotThrow(() => events.setMaxListeners(20, signal));
  assert.strictEqual(typeof context.acquireVsCodeApi, 'function');
});

test('webview API shim applies live theme update messages', () => {
  let messageListener;
  const styleElement = { id: '', textContent: '' };
  const bodyClasses = [];
  const rootProperties = [];
  const bodyProperties = [];
  const context = {
    window: {
      parent: { postMessage() {} },
      addEventListener(type, listener) { if (type === 'message') messageListener = listener; }
    },
    document: {
      head: { appendChild(element) { this.child = element; } },
      documentElement: {
        style: { setProperty(name, value, priority) { rootProperties.push([name, value, priority]); } }
      },
      body: {
        style: { setProperty(name, value, priority) { bodyProperties.push([name, value, priority]); } },
        classList: {
          add(value) { bodyClasses.push(value); },
          remove(value) {
            const index = bodyClasses.indexOf(value);
            if (index >= 0) bodyClasses.splice(index, 1);
          }
        }
      },
      getElementById() { return null; },
      createElement(tag) { return tag === 'style' ? styleElement : {}; }
    },
    globalThis: null,
    require(name) { throw new Error(`unexpected require ${name}`); }
  };
  context.globalThis = context;
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'webview-api.js'), 'utf8');
  vm.runInContext(source, context);

  assert.strictEqual(typeof messageListener, 'function');
  messageListener({ data: { type: 'pulsar-vscode-compat:update-theme', css: ':root{--vscode-foreground:red; --vscode-editor-background: rgb(1, 2, 3) !important;}', themeClass: 'vscode-dark' } });

  assert.strictEqual(context.document.head.child, styleElement);
  assert.strictEqual(styleElement.id, 'pulsar-vscode-compat-theme');
  assert.strictEqual(styleElement.textContent, ':root{--vscode-foreground:red; --vscode-editor-background: rgb(1, 2, 3) !important;}');
  assert.deepStrictEqual(bodyClasses, ['vscode-dark']);
  assert.deepStrictEqual(rootProperties, [
    ['--vscode-foreground', 'red', 'important'],
    ['--vscode-editor-background', 'rgb(1, 2, 3)', 'important']
  ]);
  assert.deepStrictEqual(bodyProperties, [
    ['background-color', 'var(--vscode-editor-background)', 'important'],
    ['color', 'var(--vscode-foreground)', 'important']
  ]);
});

test('webview API shim delivers host messages with the webview origin, like VSCode', () => {
  const listeners = [];
  class MessageEvent {
    constructor(type, init) {
      this.type = type;
      this.data = init.data;
      this.origin = init.origin;
      this.source = init.source;
      this.ports = init.ports;
      this.stopped = false;
    }
    stopImmediatePropagation() { this.stopped = true; }
  }
  const parent = { postMessage() {} };
  parent.parent = parent;
  const window = {
    origin: 'file://',
    parent,
    addEventListener(type, listener, options) {
      if (type !== 'message') return;
      const capture = options === true || !!(options && options.capture);
      listeners.push({ listener, capture });
    },
    dispatchEvent(event) {
      const ordered = listeners.filter(entry => entry.capture).concat(listeners.filter(entry => !entry.capture));
      for (const entry of ordered) {
        entry.listener(event);
        if (event.stopped) break;
      }
      return true;
    }
  };
  const context = {
    window,
    MessageEvent,
    globalThis: null,
    require(name) { throw new Error(`unexpected require ${name}`); }
  };
  context.globalThis = context;
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'webview-api.js'), 'utf8');
  vm.runInContext(source, context);

  // Claude Code's panel ignores messages unless they come from its own origin.
  const received = [];
  window.addEventListener('message', event => {
    if (event.origin === window.origin) received.push(event.data);
  });

  // Chromium reports the file:// Pulsar host's origin as "null".
  const hostMessage = { type: 'from-extension', message: { type: 'response', requestId: 'init-1' } };
  window.dispatchEvent(new MessageEvent('message', { data: hostMessage, origin: 'null', source: parent, ports: [] }));

  assert.deepStrictEqual(received, [hostMessage]);
});

test('webview API shim restores state and sends state changes to the host', () => {
  const parentMessages = [];
  const context = {
    window: {
      parent: {
        postMessage(message) { parentMessages.push(message); }
      }
    },
    globalThis: null,
    __pulsarVscodeCompatWebviewInitialState: {
      sessionID: 'session-1',
      permissionMode: 'plan'
    },
    require(name) { throw new Error(`unexpected require ${name}`); }
  };
  context.globalThis = context;
  vm.createContext(context);
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'webview-api.js'), 'utf8');
  vm.runInContext(source, context);

  const api = context.acquireVsCodeApi();
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(api.getState())),
    { sessionID: 'session-1', permissionMode: 'plan' }
  );

  const nextState = { sessionID: 'session-1', permissionMode: 'acceptEdits' };
  assert.strictEqual(api.setState(nextState), nextState);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(parentMessages)), [{
    type: 'pulsar-vscode-compat:set-state',
    state: nextState
  }]);
});
