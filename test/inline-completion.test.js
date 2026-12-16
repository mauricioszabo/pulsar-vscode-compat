'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

function disposable(dispose = () => {}) {
  return { dispose };
}

function fakeElement(tag = 'div') {
  const classes = new Set();
  const eventListeners = new Map();
  return {
    tagName: tag.toUpperCase(),
    children: [],
    style: {},
    textContent: '',
    classList: {
      add(...names) { names.forEach(name => classes.add(name)); },
      remove(...names) { names.forEach(name => classes.delete(name)); },
      toggle(name, force) {
        const enabled = force === undefined ? !classes.has(name) : !!force;
        if (enabled) classes.add(name); else classes.delete(name);
        return enabled;
      },
      contains(name) { return classes.has(name); }
    },
    appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
    setAttribute(name, value) { this[name] = value; },
    addEventListener(type, callback) { eventListeners.set(type, callback); },
    emitEvent(type) {
      const callback = eventListeners.get(type) || this[`on${type}`];
      if (callback) callback({ preventDefault() {}, stopPropagation() {} });
    },
    closest() { return null; }
  };
}

function offsetForPoint(text, point) {
  const lines = text.split('\n');
  let offset = 0;
  for (let row = 0; row < point.row; row++) offset += lines[row].length + 1;
  return offset + point.column;
}

function pointForOffset(text, offset) {
  const before = text.slice(0, offset).split('\n');
  return { row: before.length - 1, column: before[before.length - 1].length };
}

function makeEditor(initialText = 'const answer = ', options = {}) {
  let text = initialText;
  let cursor = pointForOffset(text, text.length);
  const listeners = new Map();
  const decorations = [];
  const element = fakeElement('atom-text-editor');
  const buffer = {
    getText() { return text; },
    characterIndexForPosition(point) { return offsetForPoint(text, point); },
    positionForCharacterIndex(offset) { return pointForOffset(text, offset); },
    getPreferredLineEnding() { return '\n'; }
  };

  const editor = {
    element,
    decorations,
    getPath() { return '/tmp/inline-completion.js'; },
    getTitle() { return 'inline-completion.js'; },
    isMini() { return false; },
    getGrammar() { return { scopeName: 'source.js' }; },
    getBuffer() { return buffer; },
    getText() { return text; },
    getLineCount() { return text.split('\n').length; },
    lineTextForBufferRow(row) { return text.split('\n')[row] || ''; },
    getTextInBufferRange(range) {
      const start = Array.isArray(range[0]) ? { row: range[0][0], column: range[0][1] } : range.start;
      const end = Array.isArray(range[1]) ? { row: range[1][0], column: range[1][1] } : range.end;
      return text.slice(offsetForPoint(text, start), offsetForPoint(text, end));
    },
    setTextInBufferRange(range, value) {
      const start = Array.isArray(range[0]) ? { row: range[0][0], column: range[0][1] } : range.start;
      const end = Array.isArray(range[1]) ? { row: range[1][0], column: range[1][1] } : range.end;
      const startOffset = offsetForPoint(text, start);
      const endOffset = offsetForPoint(text, end);
      text = text.slice(0, startOffset) + value + text.slice(endOffset);
      if (options.moveCursorOnEdit !== false) cursor = pointForOffset(text, startOffset + value.length);
    },
    getCursorBufferPosition() { return { ...cursor }; },
    setCursorBufferPosition(point) { cursor = { row: point.row, column: point.column }; },
    getLastCursor() {
      return {
        getPixelPosition() { return { left: options.cursorPixelLeft || 0 }; }
      };
    },
    pixelPositionForBufferPosition(point) {
      const column = Array.isArray(point) ? point[1] : point.column;
      return { left: options.pixelPositionForColumn ? options.pixelPositionForColumn(column) : 0 };
    },
    getSelectedBufferRange() { return [[cursor.row, cursor.column], [cursor.row, cursor.column]]; },
    getLastSelection() {
      return {
        isEmpty() { return true; },
        getBufferRange() { return editor.getSelectedBufferRange(); },
        cursor: { isAtEndOfSelection: true }
      };
    },
    getSelections() { return [this.getLastSelection()]; },
    isModified() { return false; },
    isDestroyed() { return false; },
    transact(callback) { callback(); },
    markBufferRange(range) {
      return { range, destroyed: false, destroy() { this.destroyed = true; } };
    },
    markBufferPosition(point) { return this.markBufferRange([point, point]); },
    decorateMarker(marker, options) {
      const record = { marker, options, destroyed: false, destroy() { this.destroyed = true; } };
      decorations.push(record);
      return record;
    },
    onDidStopChanging(callback) { listeners.set('stop', callback); return disposable(); },
    onDidChangeCursorPosition(callback) { listeners.set('cursor', callback); return disposable(); },
    onDidChangeSelectionRange(callback) { listeners.set('selection', callback); return disposable(); },
    onDidDestroy(callback) { listeners.set('destroy', callback); return disposable(); },
    emit(name) { const callback = listeners.get(name); if (callback) callback(); }
  };
  return editor;
}

function clearCompatRequireCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.includes('/lib/adapters/inline-completion-adapter') ||
        key.includes('/lib/namespaces/languages') ||
        key.includes('/lib/namespaces/commands')) {
      delete require.cache[key];
    }
  }
}

function packageMeta() {
  delete require.cache[require.resolve('../package.json')];
  return require('../package.json');
}

function installGlobals(editor, config = {}) {
  const commands = new Map();
  const configObservers = new Map();
  const workspaceElement = fakeElement('atom-workspace');
  const configValues = {
    'pulsar-vscode-compat.enableInlineCompletions': true,
    'pulsar-vscode-compat.automaticInlineCompletions': true,
    'pulsar-vscode-compat.inlineCompletionRenderMode': 'inline',
    ...config
  };

  global.document = {
    body: fakeElement('body'),
    createElement: fakeElement
  };
  global.atom = {
    config: {
      get(key) { return configValues[key]; },
      observe(key, callback) {
        configObservers.set(key, callback);
        callback(configValues[key]);
        return disposable(() => configObservers.delete(key));
      }
    },
    workspace: {
      observeTextEditors(callback) { callback(editor); return disposable(); },
      onDidChangeActiveTextEditor() { return disposable(); },
      getActiveTextEditor() { return editor; },
      getTextEditors() { return [editor]; },
      paneForItem() { return {}; }
    },
    views: {
      getView(value) { return value === editor ? editor.element : workspaceElement; }
    },
    commands: {
      add(_target, entries) {
        for (const [name, handler] of Object.entries(entries)) commands.set(name, handler);
        return disposable(() => entries && Object.keys(entries).forEach(name => commands.delete(name)));
      },
      dispatch(_target, name, detail) {
        const handler = commands.get(name);
        if (!handler) return undefined;
        if (typeof handler === 'function') return handler({ detail });
        return handler.didDispatch({ detail, target: editor.element, currentTarget: editor.element });
      },
      findCommands() { return []; }
    },
    packages: {
      getLoadedPackages() { return []; }
    }
  };

  return {
    commandNames() { return [...commands.keys()]; },
    setConfig(key, value) {
      configValues[key] = value;
      const observer = configObservers.get(key);
      if (observer) observer(value);
    }
  };
}

async function test(name, callback) {
  try {
    await callback();
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  }
}

(async () => {
  await test('inline completion renders an overlay and a layout-reserving block with customizable classes', async () => {
    clearCompatRequireCache();
    const editor = makeEditor();
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');
    let calls = 0;

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems(_document, position, context) {
        calls += 1;
        assert.deepStrictEqual([position.line, position.character], [0, 15]);
        assert.strictEqual(context.triggerKind, 0);
        return [{ insertText: '42;\nconsole.log(answer);' }];
      }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');

    assert.strictEqual(calls, 1);
    const overlay = editor.decorations.find(record =>
      record.options.type === 'overlay' &&
      record.options.item.classList.contains('vscode-inline-completion-overlay')
    );
    const block = editor.decorations.find(record =>
      record.options.type === 'block' &&
      record.options.item.classList.contains('vscode-inline-completion-block')
    );
    assert.ok(overlay, 'the first line should use an overlay decoration');
    assert.ok(block, 'continuation lines should reserve their own preview row');
    assert.strictEqual(overlay.options.item.textContent, '42;');
    assert.strictEqual(block.options.item.textContent, 'console.log(answer);');
    assert.strictEqual(overlay.options.avoidOverflow, false);
    assert.strictEqual(overlay.options.class, 'vscode-inline-completion-element');
    assert.strictEqual(block.options.position, 'after');
    assert.strictEqual(block.options.class, 'vscode-inline-completion-element');
    assert.ok(overlay.options.item.classList.contains('vscode-inline-completion-element'));
    assert.ok(block.options.item.classList.contains('vscode-inline-completion-element'));
    assert.ok(editor.element.classList.contains('vscode-inline-completion-visible'));
  });

  await test('catch-all document selectors from LSP clients match every grammar', async () => {
    const { matchesSelector } = require('../lib/utils/selector');

    // language-server-client registers with `documentSelector ?? ["**"]`,
    // and LSP filters often constrain only scheme/pattern. All of these mean
    // "every document" and must match, or the provider is never consulted.
    for (const selector of [['**'], ['*'], ['**/*'], '**',
                            [{ language: '*' }], [{ pattern: '**' }],
                            [{ scheme: 'file' }], [{ scheme: 'file', pattern: '**' }]]) {
      assert.strictEqual(matchesSelector('source.elixir', selector), 1,
        `${JSON.stringify(selector)} should match any grammar`);
    }

    for (const selector of [['javascript'], [{ language: 'python' }],
                            [{ scheme: 'file', pattern: '**/*.py' }]]) {
      assert.strictEqual(matchesSelector('source.elixir', selector), 0,
        `${JSON.stringify(selector)} should not match source.elixir`);
    }
  });

  await test('a provider registered with a catch-all selector renders ghost text', async () => {
    clearCompatRequireCache();
    const editor = makeEditor();
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');
    let calls = 0;

    languages.registerInlineCompletionItemProvider(['**'], {
      async provideInlineCompletionItems() {
        calls += 1;
        return [{ insertText: '42;' }];
      }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');

    assert.strictEqual(calls, 1, 'the provider must be consulted');
    const overlay = editor.decorations.find(record => record.options.type === 'overlay');
    assert.ok(overlay, 'ghost text should render');
    assert.strictEqual(overlay.options.item.textContent, '42;');
    assert.ok(editor.element.classList.contains('vscode-inline-completion-visible'),
      'the visible class gates the tab/escape keybindings');
  });

  await test('block render mode always previews the full suggestion below the current line', async () => {
    clearCompatRequireCache();
    const editor = makeEditor();
    installGlobals(editor, { 'pulsar-vscode-compat.inlineCompletionRenderMode': 'block' });
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() {
        return [{ insertText: '42;\nconsole.log(answer);' }];
      }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');

    const overlay = editor.decorations.find(record =>
      record.options.type === 'overlay' &&
      record.options.item.classList.contains('vscode-inline-completion-overlay')
    );
    const block = editor.decorations.find(record =>
      record.options.type === 'block' &&
      record.options.item.classList.contains('vscode-inline-completion-block')
    );
    assert.ok(!overlay, 'block mode must not render a same-line ghost overlay');
    assert.ok(block, 'block mode should reserve a row for the whole suggestion');
    assert.strictEqual(block.options.item.textContent, '42;\nconsole.log(answer);');

    const schema = packageMeta().configSchema;
    assert.ok(['inline', 'block'].includes(schema.inlineCompletionRenderMode.default));
  });

  await test('block preview offsets itself from the insertion column', async () => {
    clearCompatRequireCache();
    const editor = makeEditor('      "imp"');
    editor.setCursorBufferPosition({ row: 0, column: 10 });
    installGlobals(editor, { 'pulsar-vscode-compat.inlineCompletionRenderMode': 'block' });
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() { return [{ insertText: 'ortantly\n  continued' }]; }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');

    const preview = editor.decorations.find(record =>
      record.options.type === 'block' &&
      record.options.item.classList.contains('vscode-inline-completion-block')
    );
    assert.ok(preview, 'a block preview must reserve a dedicated editor row');
    assert.strictEqual(preview.options.position, 'after');
    assert.strictEqual(preview.options.item.textContent, 'ortantly\n  continued');
  });

  await test('block preview reserves its own row and offsets to the cursor column', async () => {
    clearCompatRequireCache();
    const editor = makeEditor('      "imp" (msz "")', {
      pixelPositionForColumn(column) { return column === 6 ? 70 : column === 10 ? 126 : 0; }
    });
    editor.setCursorBufferPosition({ row: 0, column: 10 });
    installGlobals(editor, { 'pulsar-vscode-compat.inlineCompletionRenderMode': 'block' });
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() { return [{ insertText: 'ortantly' }]; }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');

    const preview = editor.decorations.find(record => record.options.type === 'block');
    assert.ok(preview, 'the preview must reserve a row instead of overlaying the next source line');
    assert.strictEqual(preview.options.position, 'after');
    assert.strictEqual(preview.options.item.style.marginLeft, '126px');
  });

  await test('inline completion settings support disabled and manual-only modes', async () => {
    clearCompatRequireCache();
    const editor = makeEditor();
    const state = installGlobals(editor, {
      'pulsar-vscode-compat.automaticInlineCompletions': false
    });
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');
    let calls = 0;

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() {
        calls += 1;
        return [{ insertText: '42' }];
      }
    });

    editor.emit('stop');
    await Promise.resolve();
    assert.strictEqual(calls, 0, 'manual-only mode must not request automatically');

    await commands.executeCommand('editor.action.inlineSuggest.trigger');
    assert.strictEqual(calls, 1, 'manual trigger remains available');
    assert.ok(editor.element.classList.contains('vscode-inline-completion-visible'));

    state.setConfig('pulsar-vscode-compat.enableInlineCompletions', false);
    assert.ok(!editor.element.classList.contains('vscode-inline-completion-visible'));
    await commands.executeCommand('editor.action.inlineSuggest.trigger');
    assert.strictEqual(calls, 1, 'disabled mode rejects manual requests too');

    const schema = packageMeta().configSchema;
    assert.strictEqual(schema.enableInlineCompletions.default, true);
    assert.strictEqual(schema.automaticInlineCompletions.default, true);
  });

  await test('committing an inline completion edits the buffer and runs the item command', async () => {
    clearCompatRequireCache();
    const editor = makeEditor();
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');
    let commandArgument;

    commands.registerCommand('test.inlineCompletionAccepted', argument => {
      commandArgument = argument;
    });
    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() {
        return [{
          insertText: '42;',
          command: {
            command: 'test.inlineCompletionAccepted',
            title: 'accepted',
            arguments: ['done']
          }
        }];
      }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');
    await commands.executeCommand('editor.action.inlineSuggest.commit');

    assert.strictEqual(editor.getText(), 'const answer = 42;');
    assert.strictEqual(commandArgument, 'done');
    assert.ok(!editor.element.classList.contains('vscode-inline-completion-visible'));
  });

  await test('committing explicitly places the cursor after inserted text', async () => {
    clearCompatRequireCache();
    const editor = makeEditor('const answer = ', { moveCursorOnEdit: false });
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() { return [{ insertText: '42;\nnext' }]; }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');
    await commands.executeCommand('editor.action.inlineSuggest.commit');

    assert.deepStrictEqual(editor.getCursorBufferPosition(), { row: 1, column: 4 });
  });

  await test('multiple inline suggestions render a selectable overlay controller', async () => {
    clearCompatRequireCache();
    const editor = makeEditor();
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() { return [{ insertText: 'first' }, { insertText: 'second' }]; }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');

    const controller = editor.decorations.find(record =>
      record.options.item.classList.contains('vscode-inline-completion-selector')
    );
    assert.ok(controller, 'multiple suggestions need a visible selector');
    assert.strictEqual(controller.options.item['aria-label'], 'Inline suggestion 1 of 2');
    assert.strictEqual(controller.options.item.children.length, 3);
    controller.options.item.children[2].emitEvent('click');
    const visibleOverlay = editor.decorations.filter(record =>
      record.options.item.classList.contains('vscode-inline-completion-overlay') &&
      !record.destroyed && !record.marker.destroyed
    )[0];
    assert.strictEqual(visibleOverlay.options.item.textContent, 'second');
  });

  await test('inline suggestion commands are registered as rebindable Pulsar editor commands', async () => {
    clearCompatRequireCache();
    const editor = makeEditor();
    const state = installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const inlineCompletions = require('../lib/adapters/inline-completion-adapter');
    let calls = 0;

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() {
        calls += 1;
        return [{ insertText: '42' }];
      }
    });
    inlineCompletions.activate();

    const expectedCommands = [
      'editor.action.inlineSuggest.trigger',
      'editor.action.inlineSuggest.commit',
      'editor.action.inlineSuggest.acceptNextWord',
      'editor.action.inlineSuggest.acceptNextLine',
      'editor.action.inlineSuggest.hide',
      'editor.action.inlineSuggest.showNext',
      'editor.action.inlineSuggest.showPrevious'
    ];
    for (const command of expectedCommands) {
      assert.ok(state.commandNames().includes(command), `${command} should be registered`);
    }

    await atom.commands.dispatch(editor.element, 'editor.action.inlineSuggest.trigger');
    assert.strictEqual(calls, 1);
    assert.ok(editor.element.classList.contains('vscode-inline-completion-visible'));
    await atom.commands.dispatch(editor.element, 'editor.action.inlineSuggest.hide');
    assert.ok(!editor.element.classList.contains('vscode-inline-completion-visible'));
  });

  await test('inline completion elements have a package stylesheet and scoped keybindings', async () => {
    const packageManifest = packageMeta();
    assert.ok(packageManifest.styleSheets.includes('inline-completions.less'));

    const stylesheet = fs.readFileSync(path.join(__dirname, '..', 'styles', 'inline-completions.less'), 'utf8');
    assert.match(stylesheet, /\.vscode-inline-completion-element/);
    assert.match(stylesheet, /\.vscode-inline-completion-overlay/);
    assert.match(stylesheet, /\.vscode-inline-completion-block/);
    assert.match(stylesheet, /\.vscode-inline-completion-selector/);
    assert.match(stylesheet, /pointer-events:\s*none/);

    const keymap = fs.readFileSync(path.join(__dirname, '..', 'keymaps', 'inline-completions.cson'), 'utf8');
    assert.match(keymap, /\.vscode-inline-completion-visible/);
    assert.match(keymap, /editor\.action\.inlineSuggest\.commit/);
    assert.match(keymap, /editor\.action\.inlineSuggest\.trigger/);
  });

  await test('inline completion displays only text beyond the already-typed range prefix', async () => {
    clearCompatRequireCache();
    const editor = makeEditor('const answer = ');
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() {
        return [{
          insertText: 'answer = 42;',
          range: {
            start: { line: 0, character: 6 },
            end: { line: 0, character: 15 }
          }
        }];
      }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');
    const overlay = editor.decorations.find(record => record.options.type === 'overlay');
    assert.strictEqual(overlay.options.item.textContent, '42;');

    await commands.executeCommand('editor.action.inlineSuggest.commit');
    assert.strictEqual(editor.getText(), 'const answer = 42;');
  });

  await test('inline suggestion navigation cycles through provider items', async () => {
    clearCompatRequireCache();
    const editor = makeEditor();
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() {
        return [{ insertText: 'first' }, { insertText: 'second' }];
      }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');
    await commands.executeCommand('editor.action.inlineSuggest.showNext');
    let visibleOverlay = editor.decorations.filter(record =>
      record.options.type === 'overlay' && !record.destroyed && !record.marker.destroyed)[0];
    assert.strictEqual(visibleOverlay.options.item.textContent, 'second');

    await commands.executeCommand('editor.action.inlineSuggest.showPrevious');
    visibleOverlay = editor.decorations.filter(record =>
      record.options.type === 'overlay' && !record.destroyed && !record.marker.destroyed)[0];
    assert.strictEqual(visibleOverlay.options.item.textContent, 'first');
  });

  await test('inline suggestion partial-accept commands preserve and re-render the remainder', async () => {
    clearCompatRequireCache();
    const editor = makeEditor('');
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() {
        return [{ insertText: 'hello world\nnext line' }];
      }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');
    await commands.executeCommand('editor.action.inlineSuggest.acceptNextWord');
    assert.strictEqual(editor.getText(), 'hello ');
    let visible = editor.decorations.filter(record =>
      record.options.type === 'overlay' && !record.destroyed && !record.marker.destroyed)[0];
    assert.strictEqual(visible.options.item.textContent, 'world');

    await commands.executeCommand('editor.action.inlineSuggest.acceptNextLine');
    assert.strictEqual(editor.getText(), 'hello world\n');
    visible = editor.decorations.filter(record =>
      record.options.type === 'overlay' && !record.destroyed && !record.marker.destroyed)[0];
    assert.strictEqual(visible.options.item.textContent, 'next line');

    await commands.executeCommand('editor.action.inlineSuggest.commit');
    assert.strictEqual(editor.getText(), 'hello world\nnext line');
  });

  await test('inline completion falls back to a block preview when same-line content would collide', async () => {
    clearCompatRequireCache();
    const editor = makeEditor('const answer = existing');
    editor.setCursorBufferPosition({ row: 0, column: 15 });
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() {
        return [{ insertText: '42' }];
      }
    });

    assert.strictEqual(await commands.executeCommand('editor.action.inlineSuggest.trigger'), true);
    const inlineOverlay = editor.decorations.find(record =>
      record.options.item.classList.contains('vscode-inline-completion-overlay')
    );
    const blockPreview = editor.decorations.find(record =>
      record.options.item.classList.contains('vscode-inline-completion-block')
    );
    assert.ok(!inlineOverlay, 'a ghost overlay must not collide with real text');
    assert.ok(blockPreview, 'the suggestion remains available as a block preview');
    assert.strictEqual(blockPreview.options.item.textContent, '42');
  });

  await test('ghost text renders when only closing delimiters follow the cursor', async () => {
    clearCompatRequireCache();
    const editor = makeEditor('(defn foo [] )');
    editor.setCursorBufferPosition({ row: 0, column: 12 });
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');

    languages.registerInlineCompletionItemProvider('javascript', {
      async provideInlineCompletionItems() {
        return [{ insertText: '(+ 1 2)' }];
      }
    });

    await commands.executeCommand('editor.action.inlineSuggest.trigger');

    const overlay = editor.decorations.find(record => record.options.type === 'overlay');
    assert.ok(overlay, 'a trailing ")" must not suppress ghost text');
    assert.strictEqual(overlay.options.item.textContent, '(+ 1 2)');
  });

  await test('inline completion discards a response when the cursor moved during the request', async () => {
    clearCompatRequireCache();
    const editor = makeEditor();
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');
    let resolveRequest;

    languages.registerInlineCompletionItemProvider('javascript', {
      provideInlineCompletionItems() {
        return new Promise(resolve => { resolveRequest = resolve; });
      }
    });

    const request = commands.executeCommand('editor.action.inlineSuggest.trigger');
    editor.setCursorBufferPosition({ row: 0, column: 0 });
    resolveRequest([{ insertText: 'stale' }]);

    assert.strictEqual(await request, false);
    assert.strictEqual(editor.decorations.length, 0);
  });
})();
