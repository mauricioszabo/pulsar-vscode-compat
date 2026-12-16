'use strict';

const { CancellationTokenSource } = require('../types/cancellation');
const { Disposable } = require('../types/disposable');
const { getTextDocument } = require('../types/text-document');
const { atomPointToPosition } = require('../utils/position-range');
const { matchesSelector } = require('../utils/selector');

const InlineCompletionTriggerKind = Object.freeze({ Invoke: 0, Automatic: 1 });
const providers = [];
const editorStates = new WeakMap();
const trackedEditors = new Map();
let initialized = false;
let observeEditorsDisposable = null;
let observeActiveEditorDisposable = null;
let commandDisposable = null;
const configDisposables = [];

function safeDispose(value) {
  if (value && typeof value.dispose === 'function') value.dispose();
  else if (value && typeof value.destroy === 'function') value.destroy();
}

function configEnabled() {
  const value = atom.config.get('pulsar-vscode-compat.enableInlineCompletions');
  return value !== false;
}

function automaticEnabled() {
  const value = atom.config.get('pulsar-vscode-compat.automaticInlineCompletions');
  return value !== false;
}

function renderMode() {
  const value = atom.config.get('pulsar-vscode-compat.inlineCompletionRenderMode');
  return value === 'block' ? 'block' : 'inline';
}

function stateForEditor(editor) {
  return editorStates.get(editor);
}

function clearInlineCompletion(editor) {
  const state = stateForEditor(editor);
  if (!state) return;
  state.requestSerial += 1;
  if (state.cancellation) {
    state.cancellation.cancel();
    state.cancellation.dispose();
    state.cancellation = null;
  }
  if (state.current) {
    for (const resource of state.current.resources || []) safeDispose(resource);
    state.current = null;
  }
  atom.views.getView(editor).classList.remove('vscode-inline-completion-visible');
}

function setupEditor(editor) {
  // Mini editors are the find box, command palette input, etc. A catch-all
  // provider would otherwise suggest into them.
  if (editor.isMini() || editorStates.has(editor)) return;
  const state = {
    requestSerial: 0,
    cancellation: null,
    current: null,
    disposables: []
  };
  editorStates.set(editor, state);
  trackedEditors.set(editor, state);

  state.disposables.push(editor.onDidStopChanging(() => {
    if (configEnabled() && automaticEnabled()) {
      requestInlineCompletion(editor, InlineCompletionTriggerKind.Automatic);
    }
  }));
  state.disposables.push(editor.onDidChangeCursorPosition(() => clearInlineCompletion(editor)));
  state.disposables.push(editor.onDidChangeSelectionRange(() => clearInlineCompletion(editor)));
  state.disposables.push(editor.onDidDestroy(() => {
    clearInlineCompletion(editor);
    for (const disposable of state.disposables) safeDispose(disposable);
    trackedEditors.delete(editor);
    editorStates.delete(editor);
  }));
}

function ensureInitialized() {
  if (initialized) return;
  initialized = true;
  configDisposables.push(atom.config.observe('pulsar-vscode-compat.enableInlineCompletions', enabled => {
    if (enabled === false) {
      for (const editor of trackedEditors.keys()) clearInlineCompletion(editor);
    }
  }));
  configDisposables.push(atom.config.observe('pulsar-vscode-compat.automaticInlineCompletions', automatic => {
    if (automatic === false) {
      for (const editor of trackedEditors.keys()) clearInlineCompletion(editor);
    }
  }));
  observeEditorsDisposable = atom.workspace.observeTextEditors(setupEditor);
  observeActiveEditorDisposable = atom.workspace.onDidChangeActiveTextEditor(activeEditor => {
    for (const editor of trackedEditors.keys()) {
      if (editor !== activeEditor) clearInlineCompletion(editor);
    }
  });
}

function registerInlineCompletionItemProvider(documentSelector, provider) {
  const entry = { documentSelector, provider };
  providers.push(entry);
  ensureInitialized();
  return new Disposable(() => {
    const index = providers.indexOf(entry);
    if (index >= 0) providers.splice(index, 1);
    for (const editor of trackedEditors.keys()) clearInlineCompletion(editor);
  });
}

function isSelectionEmpty(editor) {
  return editor.getLastSelection().isEmpty();
}

function matchingProviders(editor) {
  const scopeName = editor.getGrammar().scopeName;
  return providers.filter(entry => matchesSelector(scopeName, entry.documentSelector));
}

function normalizeItems(result) {
  if (!result) return [];
  if (Array.isArray(result)) return result;
  return Array.isArray(result.items) ? result.items : [];
}

function samePoint(left, right) {
  return !!left && !!right && left.row === right.row && left.column === right.column;
}

function insertTextValue(insertText) {
  if (typeof insertText === 'string') return insertText;
  if (insertText && typeof insertText.value === 'string') return insertText.value;
  return '';
}

function displayTextValue(insertText) {
  return insertTextValue(insertText)
    .replace(/\$\{\d+:([^}]*)\}/g, '$1')
    .replace(/\$\{\d+\}/g, '')
    .replace(/\$\d+/g, '');
}

// Ghost text is drawn at the cursor, so it visually collides with anything
// real that follows on the same line. Closing delimiters don't count: in
// Lisps (and any bracket-heavy code) the cursor nearly always sits before
// some, and suppressing there would disable inline completions entirely.
function trailingTextConflicts(lineText, column) {
  return /[^\s)\]}>'"`;,]/.test(lineText.slice(column));
}

function ghostTextForItem(editor, item, cursor) {
  const text = displayTextValue(item && item.insertText);
  const range = item && item.range;
  if (!range || !range.start || !range.end) return text;

  // Providers commonly return the range their text replaces, which starts
  // before the cursor (the prefix already typed) and may end after it. Strip
  // whatever of that range is already in the buffer up to the cursor, and
  // show the rest as ghost text.
  const replacedBeforeCursor = editor.getTextInBufferRange([
    [range.start.line, range.start.character],
    [cursor.row, cursor.column]
  ]);
  if (!replacedBeforeCursor) return text;
  return text.startsWith(replacedBeforeCursor) ? text.slice(replacedBeforeCursor.length) : '';
}

function createCompletionElement(className, text) {
  const element = document.createElement('span');
  element.classList.add('vscode-inline-completion-element', className);
  element.textContent = text;
  element.style.pointerEvents = 'none';
  return element;
}

function blockMarginLeft(editor, cursor) {
  return editor.pixelPositionForBufferPosition([cursor.row, cursor.column]).left;
}

function createSuggestionSelector(items, index, previous, next) {
  const element = document.createElement('span');
  element.classList.add('vscode-inline-completion-selector');
  element.setAttribute('role', 'group');
  element.setAttribute('aria-label', `Inline suggestion ${index + 1} of ${items.length}`);

  const count = document.createElement('span');
  count.classList.add('vscode-inline-completion-selector-count');
  count.textContent = `${index + 1}/${items.length}`;
  element.appendChild(count);

  for (const [label, title, callback] of [
    ['‹', 'Previous inline suggestion', previous],
    ['›', 'Next inline suggestion', next]
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.classList.add('vscode-inline-completion-selector-button');
    button.textContent = label;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.addEventListener('mousedown', event => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      callback();
    };
    element.appendChild(button);
  }
  return element;
}

function renderInlineCompletion(editor, items, index, cursor) {
  const state = stateForEditor(editor);
  if (!state || !items.length) return false;
  clearInlineCompletion(editor);

  const item = items[index];
  const insertText = insertTextValue(item && item.insertText);
  if (!insertText) return false;
  const ghostText = ghostTextForItem(editor, item, cursor);
  if (!ghostText) return false;
  const lines = ghostText.split(/\r?\n/);
  const resources = [];
  const mode = renderMode();
  const lineText = editor.lineTextForBufferRow(cursor.row);
  const showAsBlock = mode === 'block' || trailingTextConflicts(lineText, cursor.column);
  const editorElement = atom.views.getView(editor);

  const marker = editor.markBufferRange([[cursor.row, cursor.column], [cursor.row, cursor.column]], { invalidate: 'touch' });
  resources.push(marker);

  // Pulsar's overlay decorations are hardcoded to render one full line
  // height below the target row (they're built for popups, not inline
  // text). `.vscode-inline-completion-overlay` cancels that out with a
  // matching negative top margin so the ghost text lands on the same row
  // as the cursor instead of the line below it. `avoidOverflow: false`
  // is required so Pulsar doesn't "flip" the overlay to try to keep the
  // (deliberately offset) element on screen.
  let overlayElement = null;
  if (!showAsBlock && lines[0]) {
    overlayElement = createCompletionElement('vscode-inline-completion-overlay', lines[0]);
    resources.push(editor.decorateMarker(marker, {
      type: 'overlay',
      position: 'tail',
      item: overlayElement,
      class: 'vscode-inline-completion-element',
      avoidOverflow: false
    }));
  }

  // In block mode (or when inline mode has nothing left over after the
  // first line), show the whole suggestion below the current line. A block
  // decoration always starts at column zero; a cursor-tail overlay retains
  // the insertion column, which makes the first preview line match the edit.
  const blockLines = showAsBlock ? lines : lines.slice(1);
  const blockText = blockLines.join('\n');
  let blockElement = null;
  if (blockText) {
    blockElement = createCompletionElement('vscode-inline-completion-block', blockText);
    blockElement.style.marginLeft = `${blockMarginLeft(editor, cursor)}px`;
    resources.push(editor.decorateMarker(marker, {
      type: 'block',
      position: 'after',
      item: blockElement,
      class: 'vscode-inline-completion-element'
    }));
  }

  let selector = null;
  if (items.length > 1) {
    selector = createSuggestionSelector(
      items,
      index,
      () => cycleInlineCompletion(editor, -1),
      () => cycleInlineCompletion(editor, 1)
    );
    if (blockElement) {
      blockElement.appendChild(selector);
    } else {
      resources.push(editor.decorateMarker(marker, {
        type: 'overlay',
        position: 'tail',
        item: selector,
        class: 'vscode-inline-completion-element',
        avoidOverflow: false
      }));
    }
  }

  state.current = {
    items,
    index,
    item,
    insertText,
    ghostText,
    cursor,
    resources,
    showAsBlock,
    inlineElement: !showAsBlock && lines[0] ? overlayElement : null,
    blockElement,
    selector
  };
  editorElement.classList.add('vscode-inline-completion-visible');
  return true;
}

function atomRangeForItem(item, cursor) {
  const range = item && item.range;
  if (!range || !range.start || !range.end) {
    return [[cursor.row, cursor.column], [cursor.row, cursor.column]];
  }
  return [
    [range.start.line, range.start.character],
    [range.end.line, range.end.character]
  ];
}

function pointAfterText(start, text) {
  const lines = String(text).split(/\r?\n/);
  if (lines.length === 1) return { row: start.row, column: start.column + lines[0].length };
  return { row: start.row + lines.length - 1, column: lines[lines.length - 1].length };
}

async function commitInlineCompletion(editor) {
  const state = stateForEditor(editor);
  const current = state && state.current;
  if (!current) return false;
  const { item, insertText, cursor } = current;
  const range = atomRangeForItem(item, cursor);
  clearInlineCompletion(editor);

  if (item.insertText && typeof item.insertText !== 'string') {
    editor.setSelectedBufferRange(range);
    const { TextEditor } = require('../types/text-editor');
    await new TextEditor(editor).insertSnippet(item.insertText);
  } else {
    editor.setTextInBufferRange(range, insertText);
    const start = { row: range[0][0], column: range[0][1] };
    editor.setCursorBufferPosition(pointAfterText(start, insertText));
  }

  if (item.command && item.command.command) {
    await require('../namespaces/commands').executeCommand(
      item.command.command,
      ...(item.command.arguments || [])
    );
  }
  return true;
}

function cycleInlineCompletion(editor, delta) {
  const state = stateForEditor(editor);
  const current = state && state.current;
  if (!current || current.items.length < 2) return false;
  const index = (current.index + delta + current.items.length) % current.items.length;

  const item = current.items[index];
  const insertText = insertTextValue(item && item.insertText);
  const ghostText = ghostTextForItem(editor, item, current.cursor);
  const lines = ghostText.split(/\r?\n/);
  const blockText = (current.showAsBlock ? lines : lines.slice(1)).join('\n');

  // Pulsar does not reliably repaint replacement block decorations at the
  // same marker position. Update the existing DOM in place for navigation so
  // the selector visibly changes instead of leaving the first candidate drawn.
  if ((!!current.inlineElement) === (!current.showAsBlock && !!lines[0]) &&
      (!!current.blockElement) === !!blockText) {
    if (current.inlineElement) current.inlineElement.textContent = lines[0];
    if (current.blockElement) {
      current.blockElement.textContent = blockText;
      current.selector = createSuggestionSelector(
        current.items,
        index,
        () => cycleInlineCompletion(editor, -1),
        () => cycleInlineCompletion(editor, 1)
      );
      current.blockElement.appendChild(current.selector);
    } else if (current.selector) {
      current.selector.setAttribute('aria-label', `Inline suggestion ${index + 1} of ${current.items.length}`);
      current.selector.children[0].textContent = `${index + 1}/${current.items.length}`;
    }
    Object.assign(current, { index, item, insertText, ghostText });
    return true;
  }

  return renderInlineCompletion(editor, current.items, index, current.cursor);
}

function nextWordChunk(text) {
  const match = String(text).match(/^(?:\s+|[A-Za-z0-9_$]+|[^A-Za-z0-9_$\s]+)(?:[ \t]+)?/);
  return match ? match[0] : String(text);
}

async function acceptInlineCompletionPart(editor, kind) {
  const state = stateForEditor(editor);
  const current = state && state.current;
  if (!current || !current.ghostText) return false;
  const newline = current.ghostText.indexOf('\n');
  const chunk = kind === 'line'
    ? (newline >= 0 ? current.ghostText.slice(0, newline + 1) : current.ghostText)
    : nextWordChunk(current.ghostText);
  if (!chunk) return false;

  const remainder = current.ghostText.slice(chunk.length);
  const originalItem = current.item;
  const cursor = current.cursor;
  clearInlineCompletion(editor);
  editor.setTextInBufferRange(
    [[cursor.row, cursor.column], [cursor.row, cursor.column]],
    chunk
  );

  if (remainder) {
    const nextCursor = editor.getCursorBufferPosition();
    const remainingItem = { ...originalItem, insertText: remainder, range: undefined };
    return renderInlineCompletion(editor, [remainingItem], 0, nextCursor);
  }

  if (originalItem.command && originalItem.command.command) {
    await require('../namespaces/commands').executeCommand(
      originalItem.command.command,
      ...(originalItem.command.arguments || [])
    );
  }
  return true;
}

async function requestInlineCompletion(editor, triggerKind = InlineCompletionTriggerKind.Invoke) {
  ensureInitialized();
  editor = editor || atom.workspace.getActiveTextEditor();
  if (!editor || !configEnabled() || !isSelectionEmpty(editor)) return false;
  setupEditor(editor);
  const state = stateForEditor(editor);
  if (!state) return false;

  const matching = matchingProviders(editor);
  if (!matching.length) return false;
  clearInlineCompletion(editor);
  const requestSerial = ++state.requestSerial;
  const cancellation = new CancellationTokenSource();
  state.cancellation = cancellation;
  const cursor = editor.getCursorBufferPosition();
  const position = atomPointToPosition(cursor);
  const document = getTextDocument(editor);
  const context = { triggerKind, selectedCompletionInfo: undefined };

  for (const entry of matching) {
    // Only a third-party provider rejecting is tolerated here, so one broken
    // extension can't block the others. Everything after the await is ours
    // and is left to throw into DevTools.
    let result;
    try {
      result = await entry.provider.provideInlineCompletionItems(
        document,
        position,
        context,
        cancellation.token
      );
    } catch (error) {
      if (!cancellation.token.isCancellationRequested) {
        console.error('[vscode-compat] inline completion provider failed:', error);
      }
      continue;
    }

    const liveCursor = editor.getCursorBufferPosition();
    const activeEditor = atom.workspace.getActiveTextEditor();
    if (cancellation.token.isCancellationRequested ||
        requestSerial !== state.requestSerial ||
        !samePoint(cursor, liveCursor) ||
        activeEditor !== editor) {
      if (state.cancellation === cancellation) state.cancellation = null;
      cancellation.dispose();
      return false;
    }
    const items = normalizeItems(result);
    if (items.length) {
      state.cancellation = null;
      cancellation.dispose();
      return renderInlineCompletion(editor, items, 0, cursor);
    }
  }

  if (state.cancellation === cancellation) state.cancellation = null;
  cancellation.dispose();
  return false;
}

function executeInlineCompletionCommand(command) {
  const editor = atom.workspace.getActiveTextEditor();
  if (command === 'editor.action.inlineSuggest.trigger') {
    return requestInlineCompletion(editor, InlineCompletionTriggerKind.Invoke);
  }
  if (command === 'editor.action.inlineSuggest.hide') {
    clearInlineCompletion(editor);
    return false;
  }
  if (command === 'editor.action.inlineSuggest.commit') {
    return commitInlineCompletion(editor);
  }
  if (command === 'editor.action.inlineSuggest.showNext') {
    return cycleInlineCompletion(editor, 1);
  }
  if (command === 'editor.action.inlineSuggest.showPrevious') {
    return cycleInlineCompletion(editor, -1);
  }
  if (command === 'editor.action.inlineSuggest.acceptNextWord') {
    return acceptInlineCompletionPart(editor, 'word');
  }
  if (command === 'editor.action.inlineSuggest.acceptNextLine') {
    return acceptInlineCompletionPart(editor, 'line');
  }
  return false;
}

function activate() {
  ensureInitialized();
  if (commandDisposable) return;
  const displayNames = {
    'editor.action.inlineSuggest.trigger': 'Inline Suggestion: Trigger',
    'editor.action.inlineSuggest.commit': 'Inline Suggestion: Accept',
    'editor.action.inlineSuggest.acceptNextWord': 'Inline Suggestion: Accept Next Word',
    'editor.action.inlineSuggest.acceptNextLine': 'Inline Suggestion: Accept Next Line',
    'editor.action.inlineSuggest.hide': 'Inline Suggestion: Hide',
    'editor.action.inlineSuggest.showNext': 'Inline Suggestion: Show Next',
    'editor.action.inlineSuggest.showPrevious': 'Inline Suggestion: Show Previous'
  };
  const commands = {};
  for (const [command, displayName] of Object.entries(displayNames)) {
    commands[command] = {
      displayName,
      didDispatch() {
        return executeInlineCompletionCommand(command);
      }
    };
  }
  commandDisposable = atom.commands.add('atom-text-editor', commands);
}

function dispose() {
  safeDispose(commandDisposable);
  commandDisposable = null;
  safeDispose(observeEditorsDisposable);
  safeDispose(observeActiveEditorDisposable);
  observeEditorsDisposable = null;
  observeActiveEditorDisposable = null;
  for (const disposable of configDisposables.splice(0)) safeDispose(disposable);
  for (const [editor, state] of trackedEditors) {
    clearInlineCompletion(editor);
    for (const disposable of state.disposables) safeDispose(disposable);
  }
  trackedEditors.clear();
  providers.length = 0;
  initialized = false;
}

module.exports = {
  registerInlineCompletionItemProvider,
  requestInlineCompletion,
  commitInlineCompletion,
  clearInlineCompletion,
  executeInlineCompletionCommand,
  activate,
  dispose,
  InlineCompletionTriggerKind
};
