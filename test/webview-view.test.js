'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');

function fakeElement(tag) {
  const listeners = new Map();
  const element = {
    tagName: tag.toUpperCase(),
    style: {},
    children: [],
    attributes: {},
    className: '',
    dataset: {},
    focused: false,
    classList: {
      add(name) { element.className = [element.className, name].filter(Boolean).join(' '); },
      remove(name) { element.className = element.className.split(/\s+/).filter(value => value && value !== name).join(' '); }
    },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    addEventListener(type, listener) { listeners.set(type, listener); },
    setAttribute(name, value) { this.attributes[name] = value; this[name] = value; },
    removeAttribute(name) { delete this[name]; delete this.attributes[name]; },
    focus() { this.focused = true; },
    contentWindow: {
      messages: [],
      focused: false,
      postMessage(message) { this.messages.push(message); },
      focus() { this.focused = true; }
    }
  };
  return element;
}

function clearCompatRequireCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.includes('/lib/namespaces/window.js') ||
        key.includes('/lib/namespaces/commands.js') ||
        key.endsWith('/lib/vscode.js')) {
      delete require.cache[key];
    }
  }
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
  await test('registerWebviewViewProvider resolves a contributed view in the sidebar when its focus command runs', async () => {
    clearCompatRequireCache();

    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsar-vscode-webview-view-'));
    const extensionRoot = path.join(fixtureRoot, 'extension');
    const assetsRoot = path.join(extensionRoot, 'src', 'assets');
    fs.mkdirSync(extensionRoot, { recursive: true });
    fs.mkdirSync(assetsRoot, { recursive: true });
    fs.writeFileSync(path.join(assetsRoot, 'sidebar.css'), 'body { color: white; }', 'utf8');
    fs.writeFileSync(path.join(assetsRoot, 'sidebar.js'), 'acquireVsCodeApi().postMessage({ command: "ready" });', 'utf8');
    fs.writeFileSync(path.join(extensionRoot, 'package.json'), JSON.stringify({
      contributes: {
        viewsContainers: {
          activitybar: [{ id: 'hermes', title: '%viewsContainers.hermes.title%' }]
        },
        views: {
          hermes: [{ type: 'webview', id: 'hermesSidebar', name: '%views.hermesSidebar.name%' }]
        }
      }
    }), 'utf8');
    fs.writeFileSync(path.join(extensionRoot, 'package.nls.json'), JSON.stringify({
      'viewsContainers.hermes.title': 'Hermes Agent',
      'views.hermesSidebar.name': 'Hermes'
    }), 'utf8');

    const commandHandlers = new Map();
    const openers = [];
    const openCalls = [];
    const paneItems = new Map();
    const leftDockCalls = [];
    const dockVisibilityListeners = new Set();
    let activeItem = null;
    let dockVisible = false;
    let nextOpenGate = null;
    let windowMessageListener = null;
    const leftDock = {
      getLocation() { return 'left'; },
      show() {
        leftDockCalls.push('show');
        dockVisible = true;
        for (const listener of dockVisibilityListeners) listener(true);
      },
      activate() { leftDockCalls.push('activate'); },
      isVisible() { return dockVisible; },
      onDidChangeVisible(callback) {
        dockVisibilityListeners.add(callback);
        return { dispose() { dockVisibilityListeners.delete(callback); } };
      }
    };

    global.document = {
      createElement: fakeElement,
      documentElement: fakeElement('html'),
      body: fakeElement('body'),
      head: fakeElement('head'),
      querySelector(selector) {
        if (selector === 'atom-workspace') return this.body;
        if (selector === 'atom-text-editor:not([mini])') return null;
        return null;
      },
      getElementById() { return null; }
    };
    global.window = {
      addEventListener(type, listener) { if (type === 'message') windowMessageListener = listener; },
      removeEventListener(type, listener) {
        if (type === 'message' && windowMessageListener === listener) windowMessageListener = null;
      },
      getComputedStyle() {
        return {
          color: 'rgb(220, 221, 222)',
          backgroundColor: 'rgb(30, 31, 32)',
          fontSize: '13px',
          fontFamily: 'system-ui',
          borderColor: 'rgb(70, 71, 72)',
          getPropertyValue() { return ''; }
        };
      }
    };
    global.atom = {
      packages: {
        getLoadedPackages() { return [{ path: fixtureRoot }]; }
      },
      views: {
        getView() { return document.body; }
      },
      commands: {
        add(_selector, commands) {
          for (const [name, handler] of Object.entries(commands)) commandHandlers.set(name, handler);
          return {
            dispose() {
              for (const name of Object.keys(commands)) commandHandlers.delete(name);
            }
          };
        },
        dispatch(_target, name) {
          const handler = commandHandlers.get(name);
          return handler ? handler() : undefined;
        },
        findCommands() { return []; }
      },
      workspace: {
        addOpener(opener) { openers.push(opener); return { dispose() {} }; },
        open(uri, options) {
          openCalls.push([uri, options]);
          const item = openers.map(opener => opener(uri)).find(Boolean);
          const finishOpen = () => {
            if (options.activateItem !== false) activeItem = item;
            paneItems.set(item, { getActiveItem() { return activeItem; } });
            return item;
          };
          if (nextOpenGate) {
            const gate = nextOpenGate;
            nextOpenGate = null;
            return gate.then(finishOpen);
          }
          return Promise.resolve(finishOpen());
        },
        getActivePaneItem() { return activeItem; },
        paneForItem(item) { return paneItems.get(item) || null; },
        paneContainerForItem(item) { return paneItems.has(item) ? leftDock : null; },
        getLeftDock() { return leftDock; }
      },
      themes: {
        getActiveThemeNames() { return ['one-dark-ui']; },
        onDidChangeActiveThemes() { return { dispose() {} }; }
      }
    };

    const vscode = require('../lib/vscode');
    let resolveCount = 0;
    let resolvedView;
    const resolveContexts = [];
    const visibilityEvents = [];
    const disposeEvents = [];
    const cancellationEvents = [];
    const receivedMessages = [];
    const registration = vscode.window.registerWebviewViewProvider('hermesSidebar', {
      resolveWebviewView(view, context, token) {
        resolveCount += 1;
        resolvedView = view;
        resolveContexts.push(context);
        assert.strictEqual(token.isCancellationRequested, false);
        token.onCancellationRequested(() => cancellationEvents.push('cancelled'));
        view.onDidChangeVisibility(() => visibilityEvents.push(view.visible));
        view.onDidDispose(() => disposeEvents.push('disposed'));
        view.webview.onDidReceiveMessage(message => receivedMessages.push(message));
        view.webview.options = { enableScripts: true };
        const stylesUri = view.webview.asWebviewUri(vscode.Uri.file(path.join(assetsRoot, 'sidebar.css')));
        const scriptUri = view.webview.asWebviewUri(vscode.Uri.file(path.join(assetsRoot, 'sidebar.js')));
        view.webview.html = `<!DOCTYPE html><html><head>
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src ${view.webview.cspSource};">
          <link rel="stylesheet" href="${stylesUri}">
        </head><body>Hermes<script src="${scriptUri}"></script></body></html>`;
      }
    });

    assert.ok(commandHandlers.has('hermesSidebar.focus'));
    assert.strictEqual(openCalls.length, 0);

    await vscode.commands.executeCommand('hermesSidebar.focus');
    await Promise.resolve();

    assert.strictEqual(resolveCount, 1);
    assert.strictEqual(resolvedView.viewType, 'hermesSidebar');
    assert.deepStrictEqual(resolveContexts, [{ state: undefined }]);
    assert.strictEqual(resolvedView.title, 'Hermes');
    assert.strictEqual(resolvedView.visible, true);
    assert.deepStrictEqual(visibilityEvents, [true]);
    assert.strictEqual(openCalls.length, 1);
    assert.strictEqual(openCalls[0][0], 'pulsar://pulsar-vscode-compat/webview-view/hermesSidebar');
    assert.strictEqual(openCalls[0][1].location, undefined);
    assert.strictEqual(openCalls[0][1].activatePane, true);
    assert.strictEqual(openCalls[0][1].activateItem, true);
    assert.deepStrictEqual(leftDockCalls, ['show', 'activate']);

    const paneItem = openers.map(opener => opener(openCalls[0][0])).find(Boolean);
    assert.strictEqual(paneItem.getTitle(), 'Hermes');
    assert.strictEqual(paneItem.getDefaultLocation(), 'left');
    assert.strictEqual(paneItem.getElement().children[0].tagName, 'IFRAME');
    assert.match(paneItem.getElement().children[0].sandbox, /allow-scripts/);
    assert.match(paneItem.getElement().children[0].sandbox, /allow-forms/);
    const iframe = paneItem.getElement().children[0];
    windowMessageListener({ source: iframe.contentWindow, data: { command: 'ready' } });
    assert.deepStrictEqual(receivedMessages, [{ command: 'ready' }]);
    assert.strictEqual(await resolvedView.webview.postMessage({ command: 'settings' }), true);
    assert.deepStrictEqual(iframe.contentWindow.messages, [{ command: 'settings' }]);

    await vscode.commands.executeCommand('hermesSidebar.focus');
    await Promise.resolve();
    assert.strictEqual(resolveCount, 1);
    assert.strictEqual(openCalls.length, 2);

    let releaseOpen;
    nextOpenGate = new Promise(resolve => { releaseOpen = resolve; });
    let focusCommandSettled = false;
    const focusCommandPromise = vscode.commands.executeCommand('hermesSidebar.focus')
      .then(() => { focusCommandSettled = true; });
    await Promise.resolve();
    assert.strictEqual(focusCommandSettled, false);
    releaseOpen();
    await focusCommandPromise;
    assert.strictEqual(focusCommandSettled, true);

    await resolvedView.show(true);
    assert.strictEqual(openCalls[3][1].activatePane, false);
    assert.strictEqual(openCalls[3][1].activateItem, true);

    const renderedPath = fileURLToPath(paneItem.getElement().children[0].src);
    assert.strictEqual(fs.existsSync(renderedPath), true);
    const renderedHtml = fs.readFileSync(renderedPath, 'utf8');
    assert.match(renderedHtml, /acquireVsCodeApi/);
    assert.match(renderedHtml, /sidebar\.css/);
    assert.match(renderedHtml, /sidebar\.js/);

    dockVisible = false;
    for (const listener of dockVisibilityListeners) listener(false);
    assert.strictEqual(resolvedView.visible, false);
    dockVisible = true;
    for (const listener of dockVisibilityListeners) listener(true);
    assert.strictEqual(resolvedView.visible, true);

    windowMessageListener({
      source: iframe.contentWindow,
      data: {
        type: 'pulsar-vscode-compat:set-state',
        state: { sessionID: 'session-1', permissionMode: 'plan' }
      }
    });
    assert.deepStrictEqual(receivedMessages, [{ command: 'ready' }]);

    paneItem.destroy();
    assert.deepStrictEqual(disposeEvents, ['disposed']);
    assert.deepStrictEqual(cancellationEvents, ['cancelled']);

    await vscode.commands.executeCommand('hermesSidebar.focus');
    await Promise.resolve();
    assert.strictEqual(resolveCount, 2);
    assert.deepStrictEqual(resolveContexts[1], {
      state: { sessionID: 'session-1', permissionMode: 'plan' }
    });

    registration.dispose();
    assert.ok(!commandHandlers.has('hermesSidebar.focus'));
    assert.deepStrictEqual(disposeEvents, ['disposed', 'disposed']);
    assert.deepStrictEqual(cancellationEvents, ['cancelled', 'cancelled']);
    assert.strictEqual(resolvedView.visible, false);
    assert.strictEqual(await resolvedView.webview.postMessage({ command: 'late' }), false);
    resolvedView.webview.html = '<html><body>late</body></html>';
    assert.strictEqual(fs.existsSync(renderedPath), false);

    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });
})();
