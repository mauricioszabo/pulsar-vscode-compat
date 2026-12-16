'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SAMPLE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-compat-')), 'sample.clj');
fs.writeFileSync(SAMPLE_PATH, '(defn foo [])\n');

function disposable(dispose = () => {}) {
  return { dispose };
}

function makeEditor(text, scopeName) {
  return {
    getPath() { return SAMPLE_PATH; },
    getTitle() { return 'sample.clj'; },
    getGrammar() { return { scopeName }; },
    getText() { return text; },
    getLineCount() { return text.split('\n').length; },
    lineTextForBufferRow(row) { return text.split('\n')[row] || ''; },
    getCursorBufferPosition() { return { row: 0, column: 0 }; },
    isDestroyed() { return false; },
    getBuffer() {
      return {
        getText() { return text; },
        characterIndexForPosition() { return 0; },
        positionForCharacterIndex() { return { row: 0, column: 0 }; },
        getPreferredLineEnding() { return '\n'; }
      };
    }
  };
}

function installGlobals(editor) {
  global.atom = {
    workspace: {
      getActiveTextEditor() { return editor; },
      getTextEditors() { return [editor]; },
      observeTextEditors() { return disposable(); },
      onDidChangeActiveTextEditor() { return disposable(); },
      open() { return Promise.resolve(editor); },
      createItemForURI() { return Promise.resolve(editor); }
    },
    grammars: { getGrammars() { return [editor.getGrammar()]; } },
    commands: { add() { return disposable(); } },
    config: { get() { return true; }, observe() { return disposable(); } },
    views: { getView() { return {}; } },
    packages: { getLoadedPackages() { return []; } }
  };
}

function clearCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.includes('/lib/namespaces/') || key.includes('/lib/types/') || key.includes('/lib/adapters/')) {
      delete require.cache[key];
    }
  }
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
  await test('vscode.executeDefinitionProvider reaches registered definition providers', async () => {
    clearCache();
    const editor = makeEditor('(defn foo [])', 'source.clojure');
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');
    const workspace = require('../lib/namespaces/workspace');
    let seen = null;

    languages.registerDefinitionProvider([{ scheme: 'file' }], {
      provideDefinition(document, position) {
        seen = { uri: document.uri.toString(), line: position.line };
        return [{ uri: document.uri, range: { start: { line: 4, character: 2 }, end: { line: 4, character: 5 } } }];
      }
    });

    const document = await workspace.openTextDocument(SAMPLE_PATH);
    const result = await commands.executeCommand(
      'vscode.executeDefinitionProvider', document.uri, { line: 0, character: 6 });

    assert.ok(seen, 'the definition provider must be invoked');
    assert.strictEqual(seen.line, 0);
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].range.start.line, 4);
  });

  await test('definition providers whose selector does not match are skipped', async () => {
    clearCache();
    const editor = makeEditor('(defn foo [])', 'source.clojure');
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');
    const workspace = require('../lib/namespaces/workspace');
    let called = false;

    languages.registerDefinitionProvider([{ language: 'python' }], {
      provideDefinition() { called = true; return []; }
    });

    const document = await workspace.openTextDocument(SAMPLE_PATH);
    const result = await commands.executeCommand(
      'vscode.executeDefinitionProvider', document.uri, { line: 0, character: 6 });

    assert.strictEqual(called, false, 'a python-only provider must not run for clojure');
    assert.deepStrictEqual(result, []);
  });

  await test('semantic tokens providers are registered and reachable by command', async () => {
    clearCache();
    const editor = makeEditor('(defn foo [])', 'source.clojure');
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');
    const workspace = require('../lib/namespaces/workspace');
    const legend = { tokenTypes: ['function', 'variable'], tokenModifiers: [] };
    let rangeSeen;

    languages.registerDocumentRangeSemanticTokensProvider([{ scheme: 'file' }], {
      provideDocumentRangeSemanticTokens(document, range) {
        rangeSeen = range;
        return { data: new Uint32Array([0, 6, 3, 0, 0]) };
      }
    }, legend);

    const document = await workspace.openTextDocument(SAMPLE_PATH);
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 13 } };

    // Callers fetch tokens and legend as two independent commands and
    // assemble them; returning one combined object satisfies neither.
    const tokens = await commands.executeCommand(
      'vscode.provideDocumentRangeSemanticTokens', document.uri, range);
    const returnedLegend = await commands.executeCommand(
      'vscode.provideDocumentRangeSemanticTokensLegend', document.uri, range);

    assert.ok(tokens, 'the tokens command must return tokens');
    assert.strictEqual(tokens.data.length, 5);
    assert.strictEqual(returnedLegend, legend, 'the legend command must return the registered legend');
    assert.ok(rangeSeen, 'the provider must receive the requested range');
    assert.strictEqual(rangeSeen.end.character, 13);
  });

  await test('semantic tokens accept a vscode.Range built with four numbers', async () => {
    clearCache();
    const editor = makeEditor('(defn foo [])', 'source.clojure');
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');
    const workspace = require('../lib/namespaces/workspace');
    const { Range } = require('../lib/types/range');
    let rangeSeen;

    languages.registerDocumentRangeSemanticTokensProvider([{ scheme: 'file' }], {
      provideDocumentRangeSemanticTokens(document, range) {
        rangeSeen = range;
        return { data: new Uint32Array([0, 6, 3, 0, 0]) };
      }
    }, { tokenTypes: ['function'], tokenModifiers: [] });

    const document = await workspace.openTextDocument(SAMPLE_PATH);
    // This is how the caller constructs it: new Range(line, char, line, char).
    const tokens = await commands.executeCommand(
      'vscode.provideDocumentRangeSemanticTokens', document.uri, new Range(0, 0, 0, 13));

    assert.ok(tokens, 'a four-number Range must be accepted');
    assert.strictEqual(rangeSeen.start.line, 0);
    assert.strictEqual(rangeSeen.end.character, 13);
  });

  await test('registering a semantic tokens provider returns a working disposable', async () => {
    clearCache();
    const editor = makeEditor('(defn foo [])', 'source.clojure');
    installGlobals(editor);
    const languages = require('../lib/namespaces/languages');
    const commands = require('../lib/namespaces/commands');
    const workspace = require('../lib/namespaces/workspace');

    const registration = languages.registerDocumentSemanticTokensProvider([{ scheme: 'file' }], {
      provideDocumentSemanticTokens() { return { data: new Uint32Array([0, 0, 1, 0, 0]) }; }
    }, { tokenTypes: [], tokenModifiers: [] });

    const document = await workspace.openTextDocument(SAMPLE_PATH);
    assert.ok(await commands.executeCommand('vscode.provideDocumentSemanticTokens', document.uri));

    registration.dispose();
    const afterDispose = await commands.executeCommand('vscode.provideDocumentSemanticTokens', document.uri);
    assert.strictEqual(afterDispose, undefined, 'a disposed provider must no longer be consulted');
  });
})();
