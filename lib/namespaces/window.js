'use strict';

const { EventEmitter } = require('../types/event-emitter');
const { TextEditor, TextEditorDecorationType, ViewColumn } = require('../types/text-editor');
const { TextDocument } = require('../types/text-document');
const { OutputChannel, LogOutputChannel } = require('../types/output-channel');
const { StatusBarItem, StatusBarAlignment } = require('../types/status-bar-item');
const { Uri } = require('../types/uri');
const { TabInputText, TabInputWebview } = require('../types/tab-input');
const { Disposable } = require('../types/disposable');
const { CancellationTokenSource } = require('../types/cancellation');
const outlineService = require('../service/outline');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const vscodeThemeCss = require('../utils/vscode-theme-css');
const { readPackageMessages, localizeManifestString } = require('../utils/manifest-localization');
const { CompatSelectListView } = require('../ui/select-list-view');

let AnsiUpClass;
let _ansiUp;

function resolveRequireableAnsiUp() {
  try {
    const resolved = require.resolve('ansi-up');
    // ansi-up@1.0.0 advertises a CommonJS "main", but the file actually ends
    // with an ESM `export { AnsiUp }`. Pulsar's CommonJS compile cache logs a
    // noisy "Error running script" before our try/catch can handle that syntax
    // error, so inspect the source first and only require versions that are
    // actually CommonJS-loadable.
    const source = fs.readFileSync(resolved, 'utf8');
    if (/^\s*export\s+/m.test(source)) return null;
    return resolved;
  } catch (e) {
    return null;
  }
}

function getAnsiUp() {
  if (_ansiUp) return _ansiUp;
  if (AnsiUpClass === undefined) {
    const resolved = resolveRequireableAnsiUp();
    if (resolved) {
      try {
        const mod = require(resolved);
        AnsiUpClass = mod.AnsiUp || mod.default || mod;
      } catch (e) {
        AnsiUpClass = null;
      }
    } else {
      AnsiUpClass = null;
    }
  }
  if (AnsiUpClass) {
    try {
      _ansiUp = new AnsiUpClass();
      // Calva output runs in an editor-themed pane, so keep the host background.
      _ansiUp.use_classes = false;
      _ansiUp.useClasses = false;
      _ansiUp.escape_for_html = true;
      _ansiUp.escapeForHtml = true;
      return _ansiUp;
    } catch (e) {}
  }
  return null;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fallbackAnsiToHtml(value) {
  const colors = {
    30: '#000000', 31: '#cd3131', 32: '#0dbc79', 33: '#e5e510',
    34: '#2472c8', 35: '#bc3fbc', 36: '#11a8cd', 37: '#e5e5e5',
    90: '#666666', 91: '#f14c4c', 92: '#23d18b', 93: '#f5f543',
    94: '#3b8eea', 95: '#d670d6', 96: '#29b8db', 97: '#ffffff'
  };
  const bgColors = {
    40: '#000000', 41: '#cd3131', 42: '#0dbc79', 43: '#e5e510',
    44: '#2472c8', 45: '#bc3fbc', 46: '#11a8cd', 47: '#e5e5e5',
    100: '#666666', 101: '#f14c4c', 102: '#23d18b', 103: '#f5f543',
    104: '#3b8eea', 105: '#d670d6', 106: '#29b8db', 107: '#ffffff'
  };
  const state = { bold: false, italic: false, underline: false, foreground: null, background: null };
  let html = '';
  let open = false;
  const close = () => { if (open) { html += '</span>'; open = false; } };
  const style = () => {
    const parts = [];
    if (state.bold) parts.push('font-weight:bold');
    if (state.italic) parts.push('font-style:italic');
    if (state.underline) parts.push('text-decoration:underline');
    if (state.foreground) parts.push(`color:${state.foreground}`);
    if (state.background) parts.push(`background-color:${state.background}`);
    return parts.join(';');
  };
  const openSpan = () => {
    const css = style();
    if (css) { html += `<span style="${css}">`; open = true; }
  };
  String(value).split(/\x1b\[([0-9;]*)m/g).forEach((part, index) => {
    if (index % 2 === 0) {
      html += escapeHtml(part);
      return;
    }
    close();
    const codes = part === '' ? [0] : part.split(';').map(code => Number(code || 0));
    for (const code of codes) {
      if (code === 0) {
        state.bold = false; state.italic = false; state.underline = false;
        state.foreground = null; state.background = null;
      } else if (code === 1) state.bold = true;
      else if (code === 3) state.italic = true;
      else if (code === 4) state.underline = true;
      else if (code === 22) state.bold = false;
      else if (code === 23) state.italic = false;
      else if (code === 24) state.underline = false;
      else if (code === 39) state.foreground = null;
      else if (code === 49) state.background = null;
      else if (colors[code]) state.foreground = colors[code];
      else if (bgColors[code]) state.background = bgColors[code];
    }
    openSpan();
  });
  close();
  return html;
}

function terminalAnsiToHtml(value) {
  const ansiUp = getAnsiUp();
  if (ansiUp && typeof ansiUp.ansi_to_html === 'function') {
    return ansiUp.ansi_to_html(value);
  }
  if (ansiUp && typeof ansiUp.ansiToHtml === 'function') {
    return ansiUp.ansiToHtml(value);
  }
  return fallbackAnsiToHtml(value);
}

function stripUnsupportedTerminalSequences(value) {
  return String(value)
    // OSC sequences, including title-setting sequences, are not display text.
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    // Drop non-SGR CSI sequences that ansi-up does not render as colors/styles.
    .replace(/\x1b\[(?![0-9;]*m)[0-?]*[ -/]*[@-~]/g, '');
}

const _onDidChangeActiveTextEditor = new EventEmitter();
const _onDidChangeVisibleTextEditors = new EventEmitter();
const _onDidChangeTextEditorSelection = new EventEmitter();
const _onDidChangeTextEditorVisibleRanges = new EventEmitter();
const _onDidChangeTextEditorOptions = new EventEmitter();
const _onDidChangeTextEditorViewColumn = new EventEmitter();
const _onDidChangeWindowState = new EventEmitter();
const _onDidChangeActiveColorTheme = new EventEmitter();
const _onDidOpenTerminal = new EventEmitter();
const _onDidCloseTerminal = new EventEmitter();
const _onDidChangeTerminalState = new EventEmitter();
const _onDidStartTerminalShellExecution = new EventEmitter();
const _onDidEndTerminalShellExecution = new EventEmitter();
const _onDidChangeActiveNotebookEditor = new EventEmitter();
const _onDidChangeVisibleNotebookEditors = new EventEmitter();
const _onDidChangeNotebookEditorSelection = new EventEmitter();
const _onDidChangeNotebookEditorVisibleRanges = new EventEmitter();
const _onDidChangTextEditorViewColumn = new EventEmitter();

let _statusBarService = null;
let _initialized = false;
let _decorationCounter = 0;
let _terminalCounter = 0;
let _webviewCounter = 0;
let _activeTerminal = undefined;
let _lastActiveTextEditor = undefined;
let _activeTextEditorOverride = undefined;
const _textEditorWrappers = new WeakMap();
const _terminals = [];
const _terminalItemsByUri = new Map();
const _webviewItemsByUri = new Map();
const _webviewViewRegistrations = new Map();
let _terminalOpenerDisposable = null;
let _webviewOpenerDisposable = null;

function _init() {
  if (_initialized) return;
  _initialized = true;

  const activeEditor = atom.workspace.getActiveTextEditor && atom.workspace.getActiveTextEditor();
  if (isUsableAtomTextEditor(activeEditor)) {
    _lastActiveTextEditor = activeEditor;
  }

  atom.workspace.onDidChangeActiveTextEditor(editor => {
    const usableEditor = isUsableAtomTextEditor(editor) ? editor : undefined;
    if (usableEditor) _lastActiveTextEditor = usableEditor;
    _onDidChangeActiveTextEditor.fire(usableEditor ? wrapEditor(usableEditor) : undefined);
  });

  atom.workspace.observeTextEditors(editor => {
    if (!_lastActiveTextEditor && isUsableAtomTextEditor(editor)) _lastActiveTextEditor = editor;
    _onDidChangeVisibleTextEditors.fire(atom.workspace.getTextEditors().map(e => new TextEditor(e)));

    const selectionDisposable = observeAtomEditorSelection(editor, () => {
      fireTextEditorSelectionChange(editor);
    });

    editor.onDidDestroy(() => {
      if (selectionDisposable && typeof selectionDisposable.dispose === 'function') selectionDisposable.dispose();
      if (_lastActiveTextEditor === editor) _lastActiveTextEditor = undefined;
      _onDidChangeVisibleTextEditors.fire(atom.workspace.getTextEditors().map(e => new TextEditor(e)));
    });
  });

  try { vscodeThemeCss.applyCurrentHostTheme({ document, window, atom }); } catch (e) {}

  atom.themes.onDidChangeActiveThemes(() => {
    let ColorTheme;
    try { vscodeThemeCss.applyCurrentHostTheme({ document, window, atom }); } catch (e) {}
    try { ColorTheme = require('./window').activeColorTheme; } catch (e) { ColorTheme = { kind: 1, id: 'default' }; }
    _onDidChangeActiveColorTheme.fire(ColorTheme);
  });
}

function consumeStatusBar(service) { _statusBarService = service; }

function wrapEditor(atomEditor) {
  if (!atomEditor) return undefined;
  let wrapper = _textEditorWrappers.get(atomEditor);
  if (!wrapper) {
    wrapper = new TextEditor(atomEditor);
    _textEditorWrappers.set(atomEditor, wrapper);
  }
  return wrapper;
}

function observeAtomEditorSelection(editor, callback) {
  if (!editor || typeof callback !== 'function') return null;
  try {
    if (typeof editor.onDidChangeSelectionRange === 'function') {
      return editor.onDidChangeSelectionRange(callback);
    }
  } catch (e) {}
  try {
    if (typeof editor.onDidChangeCursorPosition === 'function') {
      return editor.onDidChangeCursorPosition(callback);
    }
  } catch (e) {}
  return null;
}

function fireTextEditorSelectionChange(atomEditor) {
  if (!isUsableAtomTextEditor(atomEditor)) return;
  _lastActiveTextEditor = atomEditor;
  const textEditor = wrapEditor(atomEditor);
  _onDidChangeTextEditorSelection.fire({
    textEditor,
    selections: textEditor.selections,
    kind: undefined
  });
}

function viewColumnToSplit(viewColumn) {
  if (viewColumn === ViewColumn.Beside) return 'right';
  if (typeof viewColumn === 'number' && viewColumn >= ViewColumn.Two) return 'right';
  return undefined;
}

function viewColumnToOpenOptions(viewColumn, preserveFocus) {
  const activate = !preserveFocus;
  const split = viewColumnToSplit(viewColumn);
  const options = {
    location: 'center',
    activatePane: activate,
    activateItem: activate,
    searchAllPanes: !split,
    pending: false
  };
  if (split) options.split = split;
  return options;
}

function getWorkspacePanes() {
  try {
    if (atom.workspace && typeof atom.workspace.getPanes === 'function') {
      return atom.workspace.getPanes().filter(Boolean);
    }
  } catch (e) {}
  try {
    const center = atom.workspace && typeof atom.workspace.getCenter === 'function' && atom.workspace.getCenter();
    if (center && typeof center.getPanes === 'function') return center.getPanes().filter(Boolean);
  } catch (e) {}
  try {
    const activePane = atom.workspace && typeof atom.workspace.getActivePane === 'function' && atom.workspace.getActivePane();
    return activePane ? [activePane] : [];
  } catch (e) {}
  return [];
}

function paneItems(pane) {
  try {
    if (pane && typeof pane.getItems === 'function') return pane.getItems();
  } catch (e) {}
  try {
    if (pane && Array.isArray(pane.items)) return pane.items;
  } catch (e) {}
  return [];
}

function viewColumnForPane(pane) {
  const panes = getWorkspacePanes();
  const index = panes.indexOf(pane);
  return index >= 0 ? index + 1 : undefined;
}

function viewColumnForItem(item) {
  try {
    const pane = atom.workspace && typeof atom.workspace.paneForItem === 'function' && atom.workspace.paneForItem(item);
    return pane ? viewColumnForPane(pane) : undefined;
  } catch (e) {
    return undefined;
  }
}

function tabInputForItem(item) {
  if (item && item._vscodeCompatWebviewViewType) return new TabInputWebview(item._vscodeCompatWebviewViewType);
  try {
    const uri = item && typeof item.getURI === 'function' && item.getURI();
    if (uri) return new TabInputText(typeof uri === 'string' ? Uri.parse(uri) : uri);
  } catch (e) {}
  return {};
}

function tabForItem(item, pane) {
  return {
    label: item && typeof item.getTitle === 'function' ? item.getTitle() : '',
    input: tabInputForItem(item),
    isActive: pane && typeof pane.getActiveItem === 'function' ? pane.getActiveItem() === item : false,
    isDirty: false,
    isPinned: true,
    isPreview: false
  };
}

function buildTabGroups() {
  const panes = getWorkspacePanes();
  return panes.map((pane, index) => {
    const tabs = paneItems(pane).map(item => tabForItem(item, pane));
    const activeTab = tabs.find(tab => tab.isActive) || tabs[0] || null;
    let isActive = false;
    try { isActive = atom.workspace.getActivePane && atom.workspace.getActivePane() === pane; } catch (e) {}
    return { viewColumn: index + 1, tabs, activeTab, isActive };
  });
}

async function showTextDocument(documentOrUri, optionsOrColumn, preserveFocus) {
  let filePath;
  let atomEditor;
  if (documentOrUri instanceof TextDocument) {
    atomEditor = documentOrUri._editor;
    filePath = documentOrUri.fileName;
  } else if (documentOrUri && documentOrUri.fsPath) {
    filePath = documentOrUri.fsPath;
  } else if (typeof documentOrUri === 'string') {
    filePath = documentOrUri;
  }
  const opts = typeof optionsOrColumn === 'object' ? optionsOrColumn : { viewColumn: optionsOrColumn };
  const activate = !(opts.preserveFocus || preserveFocus);

  if (atomEditor) {
    const openOptions = viewColumnToOpenOptions(opts.viewColumn, !activate);
    const previousPane = atom.workspace.getActivePane && atom.workspace.getActivePane();
    const previousItem = previousPane && previousPane.getActiveItem && previousPane.getActiveItem();
    const openedEditor = await atom.workspace.open(atomEditor, openOptions);
    if (!activate && previousPane && typeof previousPane.activate === 'function') {
      previousPane.activate();
      if (previousItem && typeof previousPane.activateItem === 'function') previousPane.activateItem(previousItem);
    }
    return wrapEditor(openedEditor || atomEditor);
  }

  const openOptions = viewColumnToOpenOptions(opts.viewColumn, !activate);
  const editor = await atom.workspace.open(filePath, openOptions);
  return wrapEditor(editor);
}

function _messageText(value) {
  if (value instanceof Error) return value.message || String(value);
  if (typeof value === 'string') return value;
  if (value && typeof value.message === 'string') return value.message;
  return String(value);
}

function _messageDetail(value) {
  if (value instanceof Error) return value.stack || value.message || String(value);
  if (value && typeof value.stack === 'string') return value.stack;
  if (value && typeof value.message === 'string') return value.message;
  return undefined;
}

// --- Notifications (Promise-based with button items) ---
function _showMessage(type, message, ...rest) {
  let items, options;
  if (rest.length && typeof rest[0] === 'object' && !Array.isArray(rest[0]) && !(rest[0] instanceof Error) && !rest[0].message && !rest[0].title && (rest[0].modal !== undefined || rest[0].detail !== undefined)) {
    options = rest[0];
    items = rest.slice(1);
  } else {
    items = rest;
    options = {};
  }

  const details = [];
  const buttonItems = [];
  for (const item of items) {
    if (item instanceof Error || (item && typeof item === 'object' && item.message && !item.title)) {
      const detail = _messageDetail(item);
      if (detail) details.push(detail);
    } else {
      buttonItems.push(item);
    }
  }

  const messageText = _messageText(message);
  const messageDetail = _messageDetail(message);
  if (messageDetail && messageDetail !== messageText) details.unshift(messageDetail);

  const buttons = buttonItems.map(item => {
    const label = typeof item === 'string' ? item : item.title || String(item);
    return { text: label, item };
  });

  return new Promise(resolve => {
    const notifOpts = { dismissable: true };
    if (buttons.length) {
      notifOpts.buttons = buttons.map(b => ({
        text: b.text,
        onDidClick: () => { resolve(b.item); notif.dismiss(); }
      }));
    }
    const optionDetail = options.detail ? _messageText(options.detail) : undefined;
    const allDetails = [...(optionDetail ? [optionDetail] : []), ...details].filter(Boolean);
    if (allDetails.length) notifOpts.detail = allDetails.join('\n\n');
    if (options.modal) notifOpts.dismissable = true;

    const notif = atom.notifications[`add${type}`](messageText, notifOpts);
    if (!buttons.length) resolve(undefined);
    notif.onDidDismiss(() => resolve(undefined));
  });
}

function showInformationMessage(message, ...rest) { return _showMessage('Info', message, ...rest); }
function showWarningMessage(message, ...rest) { return _showMessage('Warning', message, ...rest); }
function showErrorMessage(message, ...rest) { return _showMessage('Error', message, ...rest); }

// --- Quick pick ---
function showQuickPick(items, options) {
  return new Promise(resolve => {
    const resolvedItems = Promise.resolve(typeof items === 'function' ? items() : items);
    resolvedItems.then(resolvedList => {
      const list = resolvedList || [];
      const isMulti = options && options.canPickMany;
      const selected = [];

      const view = new CompatSelectListView({
        items: list,
        placeholder: options && options.placeHolder,
        filterKeyForItem: item => typeof item === 'string' ? item : ((item.label || '') + ' ' + (item.description || '')),
        elementForItem: (item) => {
          const li = document.createElement('li');
          li.classList.add('two-lines');
          const main = document.createElement('div');
          main.classList.add('select-list-item-main');
          if (typeof item === 'string') {
            const label = document.createElement('div');
            label.classList.add('primary-line');
            label.textContent = item;
            main.appendChild(label);
          } else {
            const label = document.createElement('div');
            label.classList.add('primary-line');
            label.textContent = item.label || '';
            main.appendChild(label);
            if (item.description || item.detail) {
              const detail = document.createElement('div');
              detail.classList.add('secondary-line');
              detail.textContent = item.description || item.detail || '';
              main.appendChild(detail);
            }
          }
          li.appendChild(main);
          return li;
        },
        didConfirmSelection: (item) => {
          panel.destroy();
          resolve(isMulti ? [item] : item);
        },
        didCancelSelection: () => {
          panel.destroy();
          resolve(undefined);
        }
      });

      const panel = atom.workspace.addModalPanel({ item: view.element });
      view.focus();
    });
  });
}

// --- Input box ---
function showInputBox(options = {}) {
  return new Promise(resolve => {
    const wrapper = document.createElement('div');
    wrapper.className = 'vscode-input-box';

    if (options.title) {
      const title = document.createElement('div');
      title.className = 'vscode-input-box-title';
      title.textContent = options.title;
      wrapper.appendChild(title);
    }

    if (options.prompt) {
      const prompt = document.createElement('div');
      prompt.className = 'vscode-input-box-prompt';
      prompt.textContent = options.prompt;
      wrapper.appendChild(prompt);
    }

    const input = document.createElement('input');
    input.className = 'input-text native-key-bindings vscode-input-box-input';
    input.type = options.password ? 'password' : 'text';
    input.value = options.value == null ? '' : String(options.value);
    input.placeholder = options.placeHolder || '';
    input.autocomplete = 'off';
    input.spellcheck = false;
    if (options.title || options.prompt) input.setAttribute('aria-label', options.prompt || options.title);
    wrapper.appendChild(input);

    const validation = document.createElement('div');
    validation.className = 'vscode-input-box-validation';
    validation.hidden = true;
    wrapper.appendChild(validation);

    const hint = document.createElement('div');
    hint.className = 'vscode-input-box-hint';
    hint.textContent = "Press 'Enter' to confirm your input or 'Escape' to cancel";
    wrapper.appendChild(hint);

    let panel;
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      if (panel) panel.destroy();
      resolve(value);
    };
    const renderValidation = result => {
      const message = typeof result === 'string' ? result : result && result.message;
      validation.textContent = message || '';
      validation.hidden = !message;
      return message;
    };
    const validate = async () => {
      if (typeof options.validateInput !== 'function') return undefined;
      try {
        return renderValidation(await options.validateInput(input.value));
      } catch (_) {
        return undefined;
      }
    };

    input.addEventListener('input', validate);
    input.addEventListener('keydown', async event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        if (!await validate()) finish(input.value);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(undefined);
      }
    });

    panel = atom.workspace.addModalPanel({ item: wrapper });
    input.focus();
    if (Array.isArray(options.valueSelection) && typeof input.setSelectionRange === 'function') {
      input.setSelectionRange(options.valueSelection[0], options.valueSelection[1]);
    }
  });
}

// --- File dialogs ---
function showOpenDialog(options) {
  return new Promise(resolve => {
    try {
      const { dialog } = require('@electron/remote') || require('electron').remote;
      const opts = {
        properties: ['openFile'],
        filters: options && options.filters ? options.filters.map(f => ({ name: f.name, extensions: f.extensions })) : [],
        defaultPath: options && options.defaultUri ? options.defaultUri.fsPath : undefined,
        title: options && options.openLabel
      };
      if (options && options.canSelectMany) opts.properties.push('multiSelections');
      if (options && options.canSelectFolders) opts.properties = ['openDirectory'];
      if (options && options.canSelectFiles === false) opts.properties = ['openDirectory'];

      dialog.showOpenDialog(opts).then(result => {
        if (result.canceled || !result.filePaths || !result.filePaths.length) {
          resolve(undefined);
        } else {
          resolve(result.filePaths.map(p => Uri.file(p)));
        }
      });
    } catch (e) {
      resolve(undefined);
    }
  });
}

function showSaveDialog(options) {
  return new Promise(resolve => {
    try {
      const { dialog } = require('@electron/remote') || require('electron').remote;
      const opts = {
        filters: options && options.filters ? options.filters.map(f => ({ name: f.name, extensions: f.extensions })) : [],
        defaultPath: options && options.defaultUri ? options.defaultUri.fsPath : undefined,
        title: options && options.saveLabel
      };
      dialog.showSaveDialog(opts).then(result => {
        if (result.canceled || !result.filePath) resolve(undefined);
        else resolve(Uri.file(result.filePath));
      });
    } catch (e) {
      resolve(undefined);
    }
  });
}

function showWorkspaceFolderPick(options) {
  const folders = atom.project.getPaths().map(p => ({ uri: Uri.file(p), name: path.basename(p), index: 0 }));
  return showQuickPick(folders.map(f => ({ label: f.name, description: f.uri.fsPath, _folder: f })), options)
    .then(item => item ? item._folder : undefined);
}

// --- Progress ---
function withProgress(options, task) {
  const tokenSource = new CancellationTokenSource();
  const progress = { report(value) {} };

  const notif = atom.notifications.addInfo(options.title || 'Working...', {
    dismissable: false,
    description: 'In progress...'
  });

  const result = task(progress, tokenSource.token);
  Promise.resolve(result).then(() => notif.dismiss()).catch(() => notif.dismiss());
  return result;
}

// --- Output channels ---
const outputChannels = new Map();

function createOutputChannel(name, options) {
  if (outputChannels.has(name)) return outputChannels.get(name);
  const languageId = typeof options === 'string' ? options : (options && options.log ? null : null);
  const ch = options && options.log ? new LogOutputChannel(name, options) : new OutputChannel(name, languageId);
  outputChannels.set(name, ch);
  return ch;
}

function findOutputChannelByName(name) {
  if (!name) return null;
  if (outputChannels.has(name)) return outputChannels.get(name);
  const normalized = String(name).toLowerCase();
  for (const [channelName, channel] of outputChannels) {
    if (String(channelName).toLowerCase() === normalized) return channel;
  }
  for (const [channelName, channel] of outputChannels) {
    const candidate = String(channelName).toLowerCase();
    if (candidate.includes(normalized) || normalized.includes(candidate)) return channel;
  }
  return null;
}

function getOutputChannel(name) {
  return findOutputChannelByName(name);
}

function showOutputChannel(name) {
  let channel = findOutputChannelByName(name);
  if (!channel && !name) {
    channel = findOutputChannelByName('Python Language Server')
      || findOutputChannelByName('Language Server')
      || (outputChannels.size === 1 ? Array.from(outputChannels.values())[0] : null);
  }
  if (!channel) return false;
  channel.show(true);
  return true;
}

// --- Decorations ---
let _styleCounter = 0;

function createTextEditorDecorationType(options) {
  const className = `vscode-decoration-${++_styleCounter}`;
  const styleEl = document.createElement('style');
  styleEl.dataset.decorationClass = className;

  const cssProps = [];
  if (options.backgroundColor) cssProps.push(`background-color:${cssColor(options.backgroundColor)}`);
  if (options.color) cssProps.push(`color:${cssColor(options.color)}`);
  if (options.border) cssProps.push(`border:${options.border}`);
  if (options.borderColor) cssProps.push(`border-color:${cssColor(options.borderColor)}`);
  if (options.borderStyle) cssProps.push(`border-style:${options.borderStyle}`);
  if (options.borderWidth) cssProps.push(`border-width:${options.borderWidth}`);
  if (options.borderRadius) cssProps.push(`border-radius:${options.borderRadius}`);
  if (options.fontStyle) cssProps.push(`font-style:${options.fontStyle}`);
  if (options.fontWeight) cssProps.push(`font-weight:${options.fontWeight}`);
  if (options.textDecoration) cssProps.push(`text-decoration:${options.textDecoration}`);
  if (options.cursor) cssProps.push(`cursor:${options.cursor}`);
  if (options.opacity) cssProps.push(`opacity:${options.opacity}`);
  if (options.letterSpacing) cssProps.push(`letter-spacing:${options.letterSpacing}`);
  if (options.outlineColor) cssProps.push(`outline-color:${cssColor(options.outlineColor)}`);

  let css = '';
  if (cssProps.length) css += `.${className} { ${cssProps.join(';')} }\n`;

  // Gutter icon
  if (options.gutterIconPath) {
    const iconPath = typeof options.gutterIconPath === 'string' ? options.gutterIconPath : options.gutterIconPath.fsPath || options.gutterIconPath.toString();
    const iconSize = options.gutterIconSize || 'contain';
    css += `.line-number.${className} { background-image:url('${iconPath}');background-size:${iconSize};background-repeat:no-repeat;background-position:center; }\n`;
  }

  // after/before pseudo-element content
  if (options.before && options.before.contentText) {
    css += `.${className}::before { content:'${options.before.contentText}';color:${options.before.color ? cssColor(options.before.color) : 'inherit'}; }\n`;
  }
  if (options.after && options.after.contentText) {
    css += `.${className}::after { content:'${options.after.contentText}';color:${options.after.color ? cssColor(options.after.color) : 'inherit'}; }\n`;
  }

  styleEl.textContent = css;
  document.head.appendChild(styleEl);

  return new TextEditorDecorationType(options, styleEl);
}

function cssColor(c) {
  if (!c) return 'transparent';
  if (typeof c === 'string') return c;
  if (c.id) return `var(--${c.id.replace(/\./g, '-')})`;
  return 'transparent';
}

// --- Status bar ---
function createStatusBarItem(alignmentOrId, priority) {
  let alignment, id;
  if (typeof alignmentOrId === 'object' && alignmentOrId !== null) {
    alignment = alignmentOrId.alignment;
    id = alignmentOrId.id;
    priority = alignmentOrId.priority;
  } else {
    alignment = alignmentOrId;
  }
  const item = new StatusBarItem(alignment, priority, _statusBarService);
  if (id) item.id = id;
  return item;
}

// --- Terminal ---
function registerTerminalLinkProvider(provider) {
  // Pulsar has no terminal link provider service equivalent. Keep the VSCode API
  // surface available so extensions can register best-effort providers without
  // failing activation.
  return new Disposable(() => {});
}

function createTerminal(options) {
  ensureTerminalOpener();
  const terminal = new CompatTerminal(normalizeTerminalOptions(...arguments));
  _terminals.push(terminal);
  _terminalItemsByUri.set(terminal._uri, terminal._item);
  _activeTerminal = terminal;
  _onDidOpenTerminal.fire(terminal);

  // VSCode terminals are often shown explicitly later, but Calva's pseudo-terminal
  // is user-facing output. In Pulsar, creating the pane without opening it makes the
  // terminal effectively invisible, so reveal it immediately unless the extension
  // explicitly asked for a hidden terminal.
  if (!terminal.creationOptions.hideFromUser) {
    terminal.show(true);
  }

  return terminal;
}

function normalizeTerminalOptions(options, shellPath, shellArgs) {
  if (typeof options === 'string') {
    return { name: options, shellPath, shellArgs };
  }
  return options || {};
}

function ensureTerminalOpener() {
  if (_terminalOpenerDisposable) return;
  _terminalOpenerDisposable = atom.workspace.addOpener(uri => {
    const value = typeof uri === 'string' ? uri : uri && uri.toString ? uri.toString() : String(uri);
    if (!value.startsWith('pulsar://pulsar-vscode-compat/terminal/')) return;
    return _terminalItemsByUri.get(value);
  });
}

function ensureWebviewOpener() {
  if (_webviewOpenerDisposable) return;
  _webviewOpenerDisposable = atom.workspace.addOpener(uri => {
    const value = typeof uri === 'string' ? uri : uri && uri.toString ? uri.toString() : String(uri);
    if (!value.startsWith('pulsar://pulsar-vscode-compat/webview/') &&
        !value.startsWith('pulsar://pulsar-vscode-compat/webview-view/')) return;
    return _webviewItemsByUri.get(value);
  });
}

class CompatTerminal {
  constructor(options) {
    this.name = options.name || 'Terminal';
    this.processId = Promise.resolve(undefined);
    this.creationOptions = options;
    this.exitStatus = undefined;
    this.state = { isInteractedWith: false };
    this.shellIntegration = undefined;
    this._id = ++_terminalCounter;
    this._uri = `pulsar://pulsar-vscode-compat/terminal/${this._id}`;
    this._pty = options.pty;
    this._disposed = false;
    this._opened = false;
    this._content = '';
    this._element = createTerminalElement(this);
    this._item = createTerminalPaneItem(this);

    if (this._pty && typeof this._pty.onDidWrite === 'function') {
      this._writeDisposable = this._pty.onDidWrite(data => this._append(data));
    }
    if (this._pty && typeof this._pty.onDidClose === 'function') {
      this._closeDisposable = this._pty.onDidClose(() => this.dispose());
    }
    if (this._pty && typeof this._pty.onDidExit === 'function') {
      this._exitDisposable = this._pty.onDidExit(code => {
        this.exitStatus = { code, reason: 2 };
        _onDidChangeTerminalState.fire(this);
      });
    }
  }

  sendText(text, addNewLine = true) {
    this.state.isInteractedWith = true;
    const data = String(text) + (addNewLine === false ? '' : '\r');
    if (this._pty && typeof this._pty.handleInput === 'function') {
      this._pty.handleInput(data);
    } else {
      this._append(data.replace(/\r/g, '\n'));
    }
    _onDidChangeTerminalState.fire(this);
  }

  show(preserveFocus) {
    if (this._disposed) return;
    if (!this._opened && this._pty && typeof this._pty.open === 'function') {
      this._opened = true;
      try { this._pty.open(this._initialDimensions()); } catch (e) {}
    }
    _activeTerminal = this;

    const bottomDock = atom.workspace.getBottomDock && atom.workspace.getBottomDock();
    if (bottomDock && typeof bottomDock.show === 'function') {
      bottomDock.show();
    }

    const opened = atom.workspace.open(this._uri, {
      location: 'bottom',
      activatePane: !preserveFocus,
      activateItem: true,
      searchAllPanes: true,
      pending: false
    });

    Promise.resolve(opened).then(() => {
      const dock = atom.workspace.getBottomDock && atom.workspace.getBottomDock();
      if (dock && typeof dock.show === 'function') dock.show();
      if (!preserveFocus) {
        if (dock && typeof dock.activate === 'function') dock.activate();
        this.focus();
      }
    }).catch(() => {});
  }

  focus() {
    if (this._outputElement && typeof this._outputElement.focus === 'function') {
      this._outputElement.focus();
    }
  }

  clear() {
    this._content = '';
    if (this._outputElement) this._outputElement.innerHTML = '';
  }

  _initialDimensions() {
    return { columns: 80, rows: 24 };
  }

  hide() {
    const dock = atom.workspace.getBottomDock && atom.workspace.getBottomDock();
    if (dock && typeof dock.hide === 'function') {
      dock.hide();
    }
  }

  dispose() {
    this._dispose(true, true);
  }

  _dispose(closePty, destroyPane) {
    if (this._disposed) return;
    this._disposed = true;
    try { if (this._writeDisposable) this._writeDisposable.dispose(); } catch (e) {}
    try { if (this._closeDisposable) this._closeDisposable.dispose(); } catch (e) {}
    try { if (this._exitDisposable) this._exitDisposable.dispose(); } catch (e) {}
    try { if (closePty && this._pty && typeof this._pty.close === 'function') this._pty.close(); } catch (e) {}
    _terminalItemsByUri.delete(this._uri);
    const idx = _terminals.indexOf(this);
    if (idx >= 0) _terminals.splice(idx, 1);
    if (_activeTerminal === this) _activeTerminal = _terminals[_terminals.length - 1];
    if (destroyPane) {
      const pane = atom.workspace.paneForItem(this._item);
      if (pane) pane.destroyItem(this._item);
    }
    _onDidCloseTerminal.fire(this);
  }

  _append(data) {
    const raw = String(data);
    if (raw.includes('\x1b[2J')) this._content = '';
    const text = stripUnsupportedTerminalSequences(raw)
      .replace(/\x1b\[2J\x1b\[H/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');
    this._content += text;
    this._outputElement.innerHTML = terminalAnsiToHtml(this._content);
    this._outputElement.scrollTop = this._outputElement.scrollHeight;
  }
}

function createTerminalElement(terminal) {
  const container = document.createElement('div');
  container.classList.add('pulsar-vscode-compat-terminal-container');
  container.dataset.terminalName = terminal.name;
  container.style.cssText = 'height:100%;min-height:180px;display:flex;flex-direction:column;background:var(--terminal-background-color,var(--base-background-color,#1e1e1e));color:var(--text-color,#d4d4d4);';

  const toolbar = document.createElement('div');
  toolbar.classList.add('pulsar-vscode-compat-terminal-toolbar');
  toolbar.style.cssText = 'display:flex;align-items:center;gap:4px;min-height:28px;padding:2px 6px;border-bottom:1px solid var(--base-border-color,#333);background:var(--tool-panel-background-color,var(--base-background-color,#252526));user-select:none;';

  const title = document.createElement('span');
  title.textContent = terminal.name;
  title.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;opacity:0.85;';
  toolbar.appendChild(title);

  toolbar.appendChild(createTerminalToolbarButton('↻', 'Clear Terminal', () => terminal.clear()));
  toolbar.appendChild(createTerminalToolbarButton('⌖', 'Focus Terminal', () => terminal.focus()));
  toolbar.appendChild(createTerminalToolbarButton('—', 'Hide Terminal', () => terminal.hide()));
  toolbar.appendChild(createTerminalToolbarButton('×', 'Close Terminal', () => terminal.dispose()));

  const output = document.createElement('pre');
  output.classList.add('pulsar-vscode-compat-terminal');
  output.tabIndex = 0;
  output.style.cssText = 'flex:1;height:100%;overflow:auto;margin:0;padding:8px 8px 32px;background:transparent;color:inherit;font-family:var(--editor-font-family,monospace);font-size:var(--editor-font-size,12px);white-space:pre-wrap;outline:none;';
  output.addEventListener('keydown', event => {
    if (!terminal._pty || typeof terminal._pty.handleInput !== 'function') return;
    if (event.key === 'Enter') terminal._pty.handleInput('\r');
    else if (event.key === 'Backspace') terminal._pty.handleInput('\x7f');
    else if (event.key === 'c' && event.ctrlKey) terminal._pty.handleInput('\x03');
    else if (event.key === 'l' && event.ctrlKey) terminal.clear();
    else if (event.key.length === 1) terminal._pty.handleInput(event.key);
    else return;
    event.preventDefault();
  });

  terminal._outputElement = output;
  container.appendChild(toolbar);
  container.appendChild(output);
  return container;
}

function createTerminalToolbarButton(label, title, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.title = title;
  button.setAttribute('aria-label', title);
  button.style.cssText = 'min-width:24px;height:22px;padding:0 5px;border:1px solid transparent;border-radius:3px;background:transparent;color:inherit;opacity:0.8;cursor:pointer;font:inherit;line-height:1;';
  button.addEventListener('mouseenter', () => {
    button.style.background = 'var(--button-background-color,var(--background-color-highlight,#3a3d41))';
    button.style.borderColor = 'var(--button-border-color,var(--base-border-color,#555))';
    button.style.opacity = '1';
  });
  button.addEventListener('mouseleave', () => {
    button.style.background = 'transparent';
    button.style.borderColor = 'transparent';
    button.style.opacity = '0.8';
  });
  button.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}

function createTerminalPaneItem(terminal) {
  return {
    getTitle() { return terminal.name; },
    getURI() { return terminal._uri; },
    getElement() { return terminal._element; },
    getDefaultLocation() { return 'bottom'; },
    getAllowedLocations() { return ['bottom', 'center']; },
    isPermanentDockItem() { return false; },
    destroy() { terminal._dispose(true, false); }
  };
}

// --- Webview ---
const WEBVIEW_API_SCRIPT_URL = pathToFileURL(path.join(__dirname, '..', 'webview-api.js')).href;

function extractWebviewNonce(html) {
  const source = String(html || '');
  let match = source.match(/<script\b[^>]*\bnonce=["']([^"']+)["']/i);
  if (match) return match[1];
  match = source.match(/script-src[^;>]*'nonce-([^'";\s>]+)'/i);
  if (match) return match[1];
  return '';
}

function serializeWebviewState(state) {
  if (state === undefined) return 'undefined';
  const serialized = JSON.stringify(state);
  if (serialized === undefined) return 'undefined';
  return serialized
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function buildWebviewApiScript(nonce, state) {
  const nonceAttribute = nonce ? ` nonce="${escapeHtml(nonce)}"` : '';
  const initialState = `globalThis.__pulsarVscodeCompatWebviewInitialState = ${serializeWebviewState(state)};`;
  try {
    // Inline this bootstrap instead of loading it as a file:// script. Chromium
    // may reuse a cached external file across webview reloads, which can leave
    // stale acquireVsCodeApi/EventTarget shims active while testing fixes.
    const source = fs.readFileSync(path.join(__dirname, '..', 'webview-api.js'), 'utf8')
      .replace(/<\/script/gi, '<\\/script');
    return `<script${nonceAttribute}>${initialState}${source}</script>`;
  } catch (error) {
    return `<script${nonceAttribute}>${initialState}</script><script${nonceAttribute} src="${WEBVIEW_API_SCRIPT_URL}?v=${Date.now()}"></script>`;
  }
}

function injectWebviewApiScript(html, state) {
  const source = String(html || '');
  if (source.includes(WEBVIEW_API_SCRIPT_URL) || source.includes('webview-api.js')) return source;
  const apiScript = buildWebviewApiScript(extractWebviewNonce(source), state);
  if (/<script\b/i.test(source)) {
    return source.replace(/<script\b/i, `${apiScript}<script`);
  }
  if (/<head\b[^>]*>/i.test(source)) {
    return source.replace(/<head\b[^>]*>/i, match => `${match}${apiScript}`);
  }
  if (/<html\b[^>]*>/i.test(source)) {
    return source.replace(/<html\b[^>]*>/i, match => `${match}<head>${apiScript}</head>`);
  }
  return `${apiScript}${source}`;
}

function ensureCspAllowsDataFonts(csp) {
  if (!csp) return csp;
  if (/\bfont-src\b/i.test(csp)) {
    return csp.replace(/\bfont-src\b([^;]*)/i, (match, sources) => {
      return /(?:^|\s)data:(?:\s|$)/.test(sources) ? match : `${match} data:`;
    });
  }
  const trimmed = csp.trim();
  return `${trimmed}${trimmed.endsWith(';') ? '' : ';'} font-src file: data:;`;
}

function ensureWebviewTitle(html, title) {
  const source = String(html || '');
  if (/<title\b/i.test(source)) return source;
  const titleTag = `<title>${escapeHtml(title || '')}</title>`;
  if (/<head\b[^>]*>/i.test(source)) {
    return source.replace(/<head\b[^>]*>/i, match => `${match}${titleTag}`);
  }
  if (/<html\b[^>]*>/i.test(source)) {
    return source.replace(/<html\b[^>]*>/i, match => `${match}<head>${titleTag}</head>`);
  }
  return `${titleTag}${source}`;
}

function normalizeWebviewHtml(html, title, state) {
  let source = ensureWebviewTitle(html, title);
  const nonce = extractWebviewNonce(source);
  const themePayload = vscodeThemeCss.buildCurrentThemePayload({ document, window, atom });
  source = vscodeThemeCss.injectThemeIntoHtml(source, {
    css: themePayload.css,
    themeClass: themePayload.themeClass,
    nonce
  });
  source = injectWebviewApiScript(source, state);
  source = source.replace(
    /(<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*\bcontent=)(["'])([\s\S]*?)(\2)([^>]*>)/i,
    (match, prefix, quote, csp, closeQuote, suffix) => `${prefix}${quote}${ensureCspAllowsDataFonts(csp)}${closeQuote}${suffix}`
  );
  return source;
}

function createWebviewPanel(viewType, title, showOptions, options) {
  title = title == null ? '' : String(title);
  ensureWebviewOpener();
  const column = typeof showOptions === 'number' ? showOptions : (showOptions && showOptions.viewColumn) || ViewColumn.One;
  const preserveFocus = showOptions && showOptions.preserveFocus;

  const container = document.createElement('div');
  container.style.cssText = 'position:relative;width:100%;height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden;';

  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'display:block;flex:1 1 auto;width:100%;height:100%;min-height:0;border:none;';
  // file:// webview documents must keep their same-origin privileges or
  // Chromium refuses to load their local CSS/JS resources. This combination
  // causes a Chromium sandbox warning, but without it the webview cannot boot.
  iframe.sandbox = 'allow-scripts allow-same-origin allow-forms';
  container.appendChild(iframe);

  const { EventEmitter: EE } = require('../types/event-emitter');
  const _onDidDispose = new EE();
  const _onDidChangeViewState = new EE();
  const _onDidReceiveMessage = new EE();

  const webviewUri = `pulsar://pulsar-vscode-compat/webview/${++_webviewCounter}`;
  const webviewHtmlPath = path.join(os.tmpdir(), 'pulsar-vscode-compat-webviews', `webview-${_webviewCounter}.html`);
  let _html = '';
  let _state;
  let _themeDisposable = null;
  const postThemeUpdate = () => {
    try {
      const payload = vscodeThemeCss.buildCurrentThemePayload({ document, window, atom });
      if (iframe.contentWindow && typeof iframe.contentWindow.postMessage === 'function') {
        iframe.contentWindow.postMessage(payload, '*');
      }
      return payload;
    } catch (e) {
      return null;
    }
  };
  if (atom.themes && typeof atom.themes.onDidChangeActiveThemes === 'function') {
    try { _themeDisposable = atom.themes.onDidChangeActiveThemes(postThemeUpdate); } catch (e) {}
  }
  const webview = {
    options: options && options.webviewOptions || {},
    html: '',
    cspSource: 'file:',
    onDidReceiveMessage: _onDidReceiveMessage.event,
    postMessage(message) {
      try { iframe.contentWindow.postMessage(message, '*'); } catch (e) {}
      return Promise.resolve();
    },
    asWebviewUri(uri) { return uri; }
  };

  Object.defineProperty(webview, 'html', {
    get() { return _html; },
    set(v) {
      _html = v;
      // about:srcdoc inherits Pulsar/Electron's parent CSP, which can block the
      // webview's own inline nonce scripts before extension code starts. Write a
      // temporary file:// document instead: file: frames are allowed, and the
      // document then enforces the extension-provided CSP rather than srcdoc's
      // inherited one.
      fs.mkdirSync(path.dirname(webviewHtmlPath), { recursive: true });
      fs.writeFileSync(webviewHtmlPath, normalizeWebviewHtml(v, title, _state), 'utf8');
      iframe.removeAttribute && iframe.removeAttribute('srcdoc');
      iframe.src = pathToFileURL(webviewHtmlPath).href;
    }
  });

  window.addEventListener('message', e => {
    if (e.source !== iframe.contentWindow) return;
    if (e.data && e.data.type === 'pulsar-vscode-compat:set-state') {
      _state = e.data.state;
      return;
    }
    _onDidReceiveMessage.fire(e.data);
  });

  const paneItem = {
    uri: webviewUri,
    getURI() { return webviewUri; },
    getTitle() { return title; },
    getElement() { return container; },
    getDefaultLocation() { return 'center'; },
    getAllowedLocations() { return ['center', 'left', 'right', 'bottom']; },
    _vscodeCompatWebviewViewType: viewType,
    isPermanentDockItem() { return false; },
    onDidDestroy(cb) { return _onDidDispose.event(cb); },
    destroy() {
      _webviewItemsByUri.delete(webviewUri);
      try { if (_themeDisposable && typeof _themeDisposable.dispose === 'function') _themeDisposable.dispose(); } catch (e) {}
      try { fs.unlinkSync(webviewHtmlPath); } catch (e) {}
      _onDidDispose.fire();
    }
  };

  _webviewItemsByUri.set(webviewUri, paneItem);
  atom.workspace.open(webviewUri, viewColumnToOpenOptions(column, preserveFocus));

  return {
    viewType,
    title,
    webview,
    options: options || {},
    get active() { return atom.workspace.getActivePaneItem() === paneItem; },
    get visible() { return true; },
    get viewColumn() { return viewColumnForItem(paneItem) || (typeof column === 'number' && column > 0 ? column : ViewColumn.One); },
    iconPath: undefined,
    reveal(viewColumn, pf) {
      const preserve = typeof pf === 'boolean' ? pf : false;
      const targetColumn = viewColumn === undefined ? ViewColumn.Active : viewColumn;
      atom.workspace.open(webviewUri, viewColumnToOpenOptions(targetColumn, preserve));
    },
    dispose() { paneItem.destroy(); },
    onDidDispose: _onDidDispose.event,
    onDidChangeViewState: _onDidChangeViewState.event
  };
}

// --- Tree view ---
const registerTreeDataProvider = outlineService.registerTreeDataProvider;
const createTreeView = outlineService.createTreeView;
const provideOutlines = outlineService.provideOutlines;

// --- URI handler ---
function registerUriHandler(handler) {
  const opener = atom.workspace.addOpener(uri => {
    if (handler.handleUri) {
      try { handler.handleUri(Uri.parse(uri)); } catch (e) {}
    }
  });
  return new Disposable(() => opener.dispose());
}

// --- Status bar message ---
function setStatusBarMessage(text, hideAfterOrThenable) {
  if (!_statusBarService) return new Disposable(() => {});
  const el = document.createElement('span');
  el.textContent = text;
  const tile = _statusBarService.addLeftTile({ item: el, priority: -1 });
  const dispose = () => tile.destroy();

  if (typeof hideAfterOrThenable === 'number') {
    setTimeout(dispose, hideAfterOrThenable);
  } else if (hideAfterOrThenable && typeof hideAfterOrThenable.then === 'function') {
    hideAfterOrThenable.then(dispose, dispose);
  }
  return new Disposable(dispose);
}

// --- Webview views and misc registration APIs ---
function readWebviewViewManifest(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    return null;
  }
}

function humanizeWebviewViewType(viewType) {
  return String(viewType || 'Webview')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .replace(/\b\w/g, value => value.toUpperCase());
}

function webviewViewMetadata(viewType) {
  const fallback = { title: humanizeWebviewViewType(viewType), location: 'left' };
  const packages = atom && atom.packages && typeof atom.packages.getLoadedPackages === 'function'
    ? atom.packages.getLoadedPackages()
    : [];

  for (const loadedPackage of packages || []) {
    if (!loadedPackage || !loadedPackage.path) continue;
    const extensionDirectory = path.join(loadedPackage.path, 'extension');
    const manifests = [
      {
        manifest: readWebviewViewManifest(path.join(extensionDirectory, 'package.json')),
        messages: readPackageMessages(extensionDirectory)
      },
      {
        manifest: readWebviewViewManifest(path.join(loadedPackage.path, 'package.json')),
        messages: readPackageMessages(loadedPackage.path)
      }
    ].filter(entry => entry.manifest);

    for (const { manifest, messages } of manifests) {
      const contributes = manifest.contributes;
      const contributedViews = contributes && contributes.views;
      if (!contributedViews || typeof contributedViews !== 'object') continue;

      for (const [containerId, views] of Object.entries(contributedViews)) {
        if (!Array.isArray(views)) continue;
        const contribution = views.find(view => view && view.id === viewType);
        if (!contribution) continue;

        const containers = contributes.viewsContainers || {};
        let location = 'left';
        if (Array.isArray(containers.secondarySidebar) && containers.secondarySidebar.some(container => container && container.id === containerId)) {
          location = 'right';
        } else if (Array.isArray(containers.panel) && containers.panel.some(container => container && container.id === containerId)) {
          location = 'bottom';
        }

        const containerContribution = Object.values(containers)
          .filter(Array.isArray)
          .flat()
          .find(container => container && container.id === containerId);
        const title = contribution.name || contribution.title || (containerContribution && containerContribution.title);
        return {
          title: localizeManifestString(title, messages) || fallback.title,
          location
        };
      }
    }
  }

  return fallback;
}

function dockForWebviewViewLocation(location) {
  const method = location === 'right'
    ? 'getRightDock'
    : location === 'bottom'
      ? 'getBottomDock'
      : 'getLeftDock';
  try {
    return atom.workspace && typeof atom.workspace[method] === 'function'
      ? atom.workspace[method]()
      : null;
  } catch (e) {
    return null;
  }
}

function createWebviewViewEntry(viewType, provider, _registrationOptions, metadata, initialState, onDidChangeState) {
  ensureWebviewOpener();

  const container = document.createElement('div');
  container.style.cssText = 'position:relative;width:100%;height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden;';
  if (typeof container.setAttribute === 'function') container.setAttribute('tabindex', '-1');

  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'display:block;flex:1 1 auto;width:100%;height:100%;min-height:0;border:none;';
  iframe.sandbox = 'allow-same-origin allow-forms';
  container.appendChild(iframe);

  const _onDidDispose = new EventEmitter();
  const _onDidChangeVisibility = new EventEmitter();
  const _onDidChangeTitle = new EventEmitter();
  const _onDidReceiveMessage = new EventEmitter();
  const webviewId = ++_webviewCounter;
  const webviewUri = `pulsar://pulsar-vscode-compat/webview-view/${encodeURIComponent(viewType)}`;
  const webviewTempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsar-vscode-compat-webview-view-'));
  try { fs.chmodSync(webviewTempDirectory, 0o700); } catch (e) {}
  const webviewHtmlPath = path.join(webviewTempDirectory, `webview-view-${webviewId}.html`);
  const cancellation = new CancellationTokenSource();
  let title = metadata.title;
  let description;
  let badge;
  let visible = false;
  let disposed = false;
  let html = '';
  let state = initialState;
  let themeDisposable = null;
  let paneVisibilityDisposable = null;
  let dockVisibilityDisposable = null;
  let workspaceVisibilityDisposable = null;
  let observedPane = null;
  let observedDock = null;
  let entry;

  const postThemeUpdate = () => {
    try {
      const payload = vscodeThemeCss.buildCurrentThemePayload({ document, window, atom });
      if (iframe.contentWindow && typeof iframe.contentWindow.postMessage === 'function') {
        iframe.contentWindow.postMessage(payload, '*');
      }
      return payload;
    } catch (e) {
      return null;
    }
  };
  if (atom.themes && typeof atom.themes.onDidChangeActiveThemes === 'function') {
    try { themeDisposable = atom.themes.onDidChangeActiveThemes(postThemeUpdate); } catch (e) {}
  }

  const messageListener = event => {
    if (event.source !== iframe.contentWindow) return;
    if (event.data && event.data.type === 'pulsar-vscode-compat:set-state') {
      state = event.data.state;
      onDidChangeState(state);
      return;
    }
    _onDidReceiveMessage.fire(event.data);
  };
  if (window && typeof window.addEventListener === 'function') window.addEventListener('message', messageListener);

  let webviewOptions = {};
  const updateIframeSandbox = () => {
    const permissions = ['allow-same-origin', 'allow-forms'];
    if (webviewOptions.enableScripts) permissions.unshift('allow-scripts');
    iframe.sandbox = permissions.join(' ');
  };
  updateIframeSandbox();

  const webview = {
    html: '',
    cspSource: 'file:',
    onDidReceiveMessage: _onDidReceiveMessage.event,
    postMessage(message) {
      if (disposed || !iframe.contentWindow || typeof iframe.contentWindow.postMessage !== 'function') {
        return Promise.resolve(false);
      }
      try {
        iframe.contentWindow.postMessage(message, '*');
        return Promise.resolve(true);
      } catch (e) {
        return Promise.resolve(false);
      }
    },
    asWebviewUri(uri) { return uri; }
  };

  Object.defineProperty(webview, 'options', {
    get() { return webviewOptions; },
    set(value) {
      if (disposed) return;
      webviewOptions = value && typeof value === 'object' ? value : {};
      updateIframeSandbox();
    }
  });

  Object.defineProperty(webview, 'html', {
    get() { return html; },
    set(value) {
      if (disposed) return;
      html = value == null ? '' : String(value);
      fs.writeFileSync(webviewHtmlPath, normalizeWebviewHtml(html, title, state), 'utf8');
      if (typeof iframe.removeAttribute === 'function') iframe.removeAttribute('srcdoc');
      iframe.src = pathToFileURL(webviewHtmlPath).href;
    }
  });

  const view = {
    viewType,
    webview,
    get title() { return title; },
    set title(value) {
      const nextTitle = value == null ? metadata.title : String(value);
      if (nextTitle === title) return;
      title = nextTitle;
      _onDidChangeTitle.fire(title);
    },
    get description() { return description; },
    set description(value) { description = value == null ? undefined : String(value); },
    get badge() { return badge; },
    set badge(value) { badge = value; },
    get visible() { return visible; },
    onDidChangeVisibility: _onDidChangeVisibility.event,
    onDidDispose: _onDidDispose.event,
    show(preserveFocus) {
      return showWebviewViewEntry(entry, !!preserveFocus);
    }
  };

  function setVisible(value) {
    const nextVisible = !!value && !disposed;
    if (visible === nextVisible) return;
    visible = nextVisible;
    _onDidChangeVisibility.fire();
  }

  function dispose() {
    if (disposed) return;
    setVisible(false);
    disposed = true;
    cancellation.cancel();
    _webviewItemsByUri.delete(webviewUri);
    try { if (themeDisposable && typeof themeDisposable.dispose === 'function') themeDisposable.dispose(); } catch (e) {}
    try { if (paneVisibilityDisposable && typeof paneVisibilityDisposable.dispose === 'function') paneVisibilityDisposable.dispose(); } catch (e) {}
    try { if (dockVisibilityDisposable && typeof dockVisibilityDisposable.dispose === 'function') dockVisibilityDisposable.dispose(); } catch (e) {}
    try { if (workspaceVisibilityDisposable && typeof workspaceVisibilityDisposable.dispose === 'function') workspaceVisibilityDisposable.dispose(); } catch (e) {}
    try { if (window && typeof window.removeEventListener === 'function') window.removeEventListener('message', messageListener); } catch (e) {}
    try { fs.rmSync(webviewTempDirectory, { recursive: true, force: true }); } catch (e) {}
    _onDidDispose.fire();
    _onDidDispose.dispose();
    _onDidChangeVisibility.dispose();
    _onDidChangeTitle.dispose();
    _onDidReceiveMessage.dispose();
  }

  const paneItem = {
    uri: webviewUri,
    getURI() { return webviewUri; },
    getTitle() { return title; },
    getElement() { return container; },
    getDefaultLocation() { return metadata.location; },
    getAllowedLocations() { return ['left', 'right', 'bottom']; },
    _vscodeCompatWebviewViewType: viewType,
    isPermanentDockItem() { return false; },
    onDidChangeTitle: _onDidChangeTitle.event,
    onDidDestroy(callback) { return _onDidDispose.event(callback); },
    destroy: dispose
  };

  entry = {
    view,
    paneItem,
    container,
    iframe,
    uri: webviewUri,
    location: metadata.location,
    get disposed() { return disposed; },
    setVisible,
    dispose,
    observeVisibility(pane, dock) {
      if (pane !== observedPane) {
        try { if (paneVisibilityDisposable && typeof paneVisibilityDisposable.dispose === 'function') paneVisibilityDisposable.dispose(); } catch (e) {}
        paneVisibilityDisposable = null;
        observedPane = pane;
        if (pane && typeof pane.onDidChangeActiveItem === 'function') {
          paneVisibilityDisposable = pane.onDidChangeActiveItem(() => entry.refreshVisibility());
        }
      }
      if (dock !== observedDock) {
        try { if (dockVisibilityDisposable && typeof dockVisibilityDisposable.dispose === 'function') dockVisibilityDisposable.dispose(); } catch (e) {}
        dockVisibilityDisposable = null;
        observedDock = dock;
        if (dock && typeof dock.onDidChangeVisible === 'function') {
          dockVisibilityDisposable = dock.onDidChangeVisible(() => entry.refreshVisibility());
        }
      }
    },
    refreshVisibility() {
      if (disposed) return;
      const workspace = atom.workspace;
      const pane = workspace && typeof workspace.paneForItem === 'function'
        ? workspace.paneForItem(paneItem)
        : observedPane;
      const paneContainer = workspace && typeof workspace.paneContainerForItem === 'function'
        ? workspace.paneContainerForItem(paneItem)
        : observedDock;
      const dock = paneContainer && typeof paneContainer.getLocation === 'function'
        ? paneContainer
        : observedDock;
      entry.observeVisibility(pane, dock);
      const activeItem = pane && typeof pane.getActiveItem === 'function' ? pane.getActiveItem() : paneItem;
      const dockVisible = !dock || typeof dock.isVisible !== 'function' || dock.isVisible();
      setVisible(dockVisible && activeItem === paneItem);
    }
  };

  if (atom.workspace && typeof atom.workspace.onDidChangeActivePaneItem === 'function') {
    try { workspaceVisibilityDisposable = atom.workspace.onDidChangeActivePaneItem(() => entry.refreshVisibility()); } catch (e) {}
  }

  _webviewItemsByUri.set(webviewUri, paneItem);

  try {
    const result = provider.resolveWebviewView(view, { state }, cancellation.token);
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(error => console.error(`[vscode-compat] Failed to resolve webview view ${viewType}:`, error));
    }
  } catch (error) {
    console.error(`[vscode-compat] Failed to resolve webview view ${viewType}:`, error);
  }

  return entry;
}

function showWebviewViewEntry(entry, preserveFocus) {
  if (!entry || entry.disposed) return Promise.resolve();
  const activate = !preserveFocus;
  const openOptions = {
    activatePane: activate,
    // preserveFocus still reveals/selects the item; it only prevents the dock
    // from stealing keyboard focus.
    activateItem: true,
    searchAllPanes: true,
    pending: false
  };

  return Promise.resolve(atom.workspace.open(entry.uri, openOptions)).then(() => {
    const workspace = atom.workspace;
    const pane = workspace && typeof workspace.paneForItem === 'function'
      ? workspace.paneForItem(entry.paneItem)
      : null;
    if (entry.disposed) {
      if (pane && typeof pane.destroyItem === 'function') {
        try { Promise.resolve(pane.destroyItem(entry.paneItem)).catch(() => {}); } catch (e) {}
      }
      return;
    }
    const paneContainer = workspace && typeof workspace.paneContainerForItem === 'function'
      ? workspace.paneContainerForItem(entry.paneItem)
      : null;
    const dock = paneContainer && typeof paneContainer.getLocation === 'function'
      ? paneContainer
      : dockForWebviewViewLocation(entry.location);
    try { if (dock && typeof dock.show === 'function') dock.show(); } catch (e) {}
    try { if (activate && dock && typeof dock.activate === 'function') dock.activate(); } catch (e) {}
    entry.observeVisibility(pane, dock);
    entry.refreshVisibility();
    if (activate) {
      try {
        if (entry.iframe.contentWindow && typeof entry.iframe.contentWindow.focus === 'function') entry.iframe.contentWindow.focus();
        else if (typeof entry.container.focus === 'function') entry.container.focus();
      } catch (e) {}
    }
  });
}

function registerWebviewPanelSerializer(viewType, serializer) { return new Disposable(() => {}); }
function registerWebviewViewProvider(viewType, provider, options) {
  if (!viewType || !provider || typeof provider.resolveWebviewView !== 'function') {
    throw new TypeError('registerWebviewViewProvider requires a view type and a provider with resolveWebviewView()');
  }
  if (_webviewViewRegistrations.has(viewType)) {
    throw new Error(`A webview view provider is already registered for ${viewType}`);
  }

  const metadata = webviewViewMetadata(viewType);
  let entry = null;
  let state;
  const ensureEntry = () => {
    if (!entry || entry.disposed) {
      entry = createWebviewViewEntry(
        viewType,
        provider,
        options || {},
        metadata,
        state,
        nextState => { state = nextState; }
      );
    }
    return entry;
  };
  const focusCommand = `${viewType}.focus`;
  let commandDisposable = null;
  try {
    // Use the VSCode command registry as well as Atom's command dispatcher so
    // executeCommand() adopts the asynchronous reveal operation.
    commandDisposable = require('./commands').registerCommand(focusCommand, () => ensureEntry().view.show(false));
  } catch (e) {
    commandDisposable = atom.commands && typeof atom.commands.add === 'function'
      ? atom.commands.add('atom-workspace', { [focusCommand]: () => ensureEntry().view.show(false) })
      : null;
  }

  const registration = new Disposable(() => {
    _webviewViewRegistrations.delete(viewType);
    try { if (commandDisposable && typeof commandDisposable.dispose === 'function') commandDisposable.dispose(); } catch (e) {}
    if (entry && !entry.disposed) {
      let pane = null;
      try { pane = atom.workspace && typeof atom.workspace.paneForItem === 'function' ? atom.workspace.paneForItem(entry.paneItem) : null; } catch (e) {}
      // Invalidate the view immediately so late provider/open promises cannot
      // recreate its document or post into it while Pane removes the item.
      entry.dispose();
      if (pane && typeof pane.destroyItem === 'function') {
        try { Promise.resolve(pane.destroyItem(entry.paneItem)).catch(() => {}); } catch (e) {}
      }
    }
  });
  _webviewViewRegistrations.set(viewType, registration);
  return registration;
}
function registerCustomEditorProvider(viewType, provider, options) { return new Disposable(() => {}); }
function registerFileDecorationProvider(provider) { return new Disposable(() => {}); }

function workspaceTextEditors() {
  try {
    return atom.workspace.getTextEditors ? atom.workspace.getTextEditors() : [];
  } catch (e) {
    return [];
  }
}

function isUsableAtomTextEditor(editor) {
  if (!editor ||
    typeof editor.getBuffer !== 'function' ||
    typeof editor.isDestroyed !== 'function' ||
    editor.isDestroyed() ||
    !workspaceTextEditors().includes(editor)) {
    return false;
  }

  try {
    return !atom.workspace.paneForItem || !!atom.workspace.paneForItem(editor);
  } catch (e) {
    return false;
  }
}

function activePaneTextEditor() {
  const panes = atom.workspace.getPanes ? atom.workspace.getPanes() : [];
  for (const pane of panes) {
    const item = pane && pane.getActiveItem && pane.getActiveItem();
    if (isUsableAtomTextEditor(item)) return item;
  }
  return undefined;
}

function getActiveAtomTextEditor() {
  if (isUsableAtomTextEditor(_activeTextEditorOverride)) {
    return _activeTextEditorOverride;
  }

  const activeEditor = atom.workspace.getActiveTextEditor && atom.workspace.getActiveTextEditor();
  if (isUsableAtomTextEditor(activeEditor)) return activeEditor;

  const activePaneItem = atom.workspace.getActivePaneItem && atom.workspace.getActivePaneItem();
  if (isUsableAtomTextEditor(activePaneItem)) {
    _lastActiveTextEditor = activePaneItem;
    return activePaneItem;
  }

  if (isUsableAtomTextEditor(_lastActiveTextEditor)) {
    return _lastActiveTextEditor;
  }

  const paneEditor = activePaneTextEditor();
  if (paneEditor) return paneEditor;

  const editors = workspaceTextEditors();
  return editors.find(isUsableAtomTextEditor) || undefined;
}

function _withActiveTextEditorOverride(editor, callback) {
  const previous = _activeTextEditorOverride;
  if (isUsableAtomTextEditor(editor)) {
    _activeTextEditorOverride = editor;
    _lastActiveTextEditor = editor;
  }

  let result;
  try {
    result = callback();
  } catch (e) {
    _activeTextEditorOverride = previous;
    throw e;
  }

  if (result && typeof result.then === 'function') {
    return result.finally(() => {
      _activeTextEditorOverride = previous;
    });
  }

  _activeTextEditorOverride = previous;
  return result;
}

module.exports = {
  get activeTextEditor() { return wrapEditor(getActiveAtomTextEditor()); },
  get visibleTextEditors() { return atom.workspace.getTextEditors().map(wrapEditor); },
  get activeTerminal() { return _activeTerminal; },
  get terminals() { return _terminals.slice(); },
  get activeNotebookEditor() { return undefined; },
  get visibleNotebookEditors() { return []; },
  get tabGroups() {
    const groups = buildTabGroups();
    return {
      all: groups,
      activeTabGroup: groups.find(group => group.isActive) || groups[0] || null,
      onDidChangeTabGroups: new EventEmitter().event,
      onDidChangeTabs: new EventEmitter().event
    };
  },
  get state() { return { focused: document.hasFocus() }; },
  get activeColorTheme() {
    try {
      const snapshot = vscodeThemeCss.buildPulsarThemeSnapshot({ document, window, atom });
      const names = (atom.themes.getActiveThemeNames && atom.themes.getActiveThemeNames()) || [];
      return { kind: snapshot.themeClass === 'vscode-dark' ? 2 : 1, id: names[0] || 'default' };
    } catch (e) {
      const names = (atom.themes.getActiveThemeNames && atom.themes.getActiveThemeNames()) || [];
      const isDark = names.some(n => n.includes('dark'));
      return { kind: isDark ? 2 : 1, id: names[0] || 'default' };
    }
  },

  showTextDocument,
  showInformationMessage,
  showWarningMessage,
  showErrorMessage,
  showQuickPick,
  showInputBox,
  showOpenDialog,
  showSaveDialog,
  showWorkspaceFolderPick,
  withProgress,
  createOutputChannel,
  getOutputChannel,
  showOutputChannel,
  createTextEditorDecorationType,
  registerTerminalLinkProvider,
  createTerminal,
  createWebviewPanel,
  createStatusBarItem,
  TabInputWebview,
  TabInputText,
  registerTreeDataProvider,
  createTreeView,
  provideOutlines,
  registerUriHandler,
  registerWebviewPanelSerializer,
  registerWebviewViewProvider,
  registerCustomEditorProvider,
  registerFileDecorationProvider,
  setStatusBarMessage,

  onDidChangeActiveTextEditor: _onDidChangeActiveTextEditor.event,
  onDidChangeVisibleTextEditors: _onDidChangeVisibleTextEditors.event,
  onDidChangeTextEditorSelection: _onDidChangeTextEditorSelection.event,
  onDidChangeTextEditorVisibleRanges: _onDidChangeTextEditorVisibleRanges.event,
  onDidChangeTextEditorOptions: _onDidChangeTextEditorOptions.event,
  onDidChangeTextEditorViewColumn: _onDidChangeTextEditorViewColumn.event,
  onDidChangeWindowState: _onDidChangeWindowState.event,
  onDidChangeActiveColorTheme: _onDidChangeActiveColorTheme.event,
  onDidOpenTerminal: _onDidOpenTerminal.event,
  onDidCloseTerminal: _onDidCloseTerminal.event,
  onDidChangeTerminalState: _onDidChangeTerminalState.event,
  onDidStartTerminalShellExecution: _onDidStartTerminalShellExecution.event,
  onDidEndTerminalShellExecution: _onDidEndTerminalShellExecution.event,
  onDidChangeActiveNotebookEditor: _onDidChangeActiveNotebookEditor.event,
  onDidChangeVisibleNotebookEditors: _onDidChangeVisibleNotebookEditors.event,
  onDidChangeNotebookEditorSelection: _onDidChangeNotebookEditorSelection.event,
  onDidChangeNotebookEditorVisibleRanges: _onDidChangeNotebookEditorVisibleRanges.event,

  consumeStatusBar,
  _init,
  _withActiveTextEditorOverride
};
