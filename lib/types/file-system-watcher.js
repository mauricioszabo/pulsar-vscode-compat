'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('./event-emitter');
const { Uri } = require('./uri');

const GLOB_REGEX_SPECIALS = /[|\{}()[\]^$+?.]/g;

function globToRegExp(pattern) {
  const normalizedPattern = normalizePath(pattern || '**/*');
  let source = '^';

  for (let i = 0; i < normalizedPattern.length; i++) {
    const char = normalizedPattern[i];
    const next = normalizedPattern[i + 1];

    if (char === '*') {
      if (next === '*') {
        const afterGlobstar = normalizedPattern[i + 2];
        if (afterGlobstar === '/') {
          source += '(?:.*\/)?';
          i += 2;
        } else {
          source += '.*';
          i += 1;
        }
      } else {
        source += '[^/]*';
      }
      continue;
    }

    if (char === '?') {
      source += '[^/]';
      continue;
    }

    if (char === '{') {
      const end = normalizedPattern.indexOf('}', i + 1);
      if (end !== -1) {
        const alternatives = normalizedPattern.slice(i + 1, end)
          .split(',')
          .map(part => part.replace(GLOB_REGEX_SPECIALS, '\$&'));
        source += `(?:${alternatives.join('|')})`;
        i = end;
        continue;
      }
    }

    source += char.replace(GLOB_REGEX_SPECIALS, '\$&');
  }

  source += '$';
  return new RegExp(source, process.platform === 'win32' ? 'i' : '');
}

function minimatch(filePath, pattern) {
  return globToRegExp(pattern).test(normalizePath(filePath));
}

const FileChangeType = Object.freeze({ Changed: 1, Created: 2, Deleted: 3 });

function normalizePath(filePath) {
  return String(filePath || '').replace(/\\/g, '/');
}

function basePathFromGlobPattern(globPattern) {
  if (!globPattern || typeof globPattern === 'string') return null;

  const base = globPattern.baseUri || globPattern.base;
  if (!base) return null;
  if (typeof base === 'string') return base;
  if (base.fsPath) return base.fsPath;
  if (base.uri && base.uri.fsPath) return base.uri.fsPath;
  return null;
}

function patternFromGlobPattern(globPattern) {
  if (typeof globPattern === 'string') return globPattern;
  return (globPattern && globPattern.pattern) || '**/*';
}

function isPathInsideBase(filePath, basePath) {
  const relative = path.relative(basePath, filePath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

// VSCode watches a RelativePattern whose pattern cannot reach below its base
// (no path separator, no globstar) non-recursively. Pulsar's watchPath is
// always recursive, so such patterns must not go through it: extensions use
// them for single files in large directories, e.g. Claude Code watches
// RelativePattern(homedir, '.claude.json'), which would otherwise make Pulsar's
// watcher worker crawl and watch the entire home directory.
function isSingleLevelPattern(pattern) {
  const normalized = normalizePath(pattern);
  return !normalized.includes('/') && !normalized.includes('**');
}

class FileSystemWatcher {
  constructor(globPattern, ignoreCreate, ignoreChange, ignoreDelete) {
    this._onCreate = new EventEmitter();
    this._onChange = new EventEmitter();
    this._onDelete = new EventEmitter();
    this.onDidCreate = this._onCreate.event;
    this.onDidChange = this._onChange.event;
    this.onDidDelete = this._onDelete.event;
    this._watchers = [];
    this._globPattern = patternFromGlobPattern(globPattern);
    this._basePath = basePathFromGlobPattern(globPattern);

    this._setupWatcher(ignoreCreate, ignoreChange, ignoreDelete);
  }

  _matches(filePath, watchDir) {
    if (!minimatch) return true;

    const basePath = this._basePath || watchDir;
    if (this._basePath && !isPathInsideBase(filePath, this._basePath)) return false;

    const normalizedAbsolute = normalizePath(filePath);
    const normalizedRelative = normalizePath(path.relative(basePath, filePath));
    const pattern = normalizePath(this._globPattern || '**/*');
    const options = { dot: true, matchBase: false, nocase: process.platform === 'win32' };

    return minimatch(normalizedRelative, pattern, options) ||
      minimatch(normalizedRelative + '/', pattern, options) ||
      minimatch(normalizedAbsolute, pattern, options) ||
      minimatch(normalizedAbsolute + '/', pattern, options);
  }

  _setupWatcher(ignoreCreate, ignoreChange, ignoreDelete) {
    if (this._basePath && isSingleLevelPattern(this._globPattern)) {
      this._setupSingleLevelWatcher(ignoreCreate, ignoreChange, ignoreDelete);
      return;
    }

    try {
      const { watchPath } = require('atom');
      const projectPaths = this._basePath ? [this._basePath] : atom.project.getPaths();
      const watchDirs = projectPaths.length ? projectPaths : [process.cwd()];

      for (const watchDir of watchDirs) {
        watchPath(watchDir, {}, events => {
          for (const event of events) {
            if (!this._matches(event.path, watchDir)) continue;

            const uri = Uri.file(event.path);
            if (event.action === 'created' && !ignoreCreate) this._onCreate.fire(uri);
            else if (event.action === 'modified' && !ignoreChange) this._onChange.fire(uri);
            else if (event.action === 'deleted' && !ignoreDelete) this._onDelete.fire(uri);
          }
        }).then(watcher => { this._watchers.push(watcher); }).catch(() => {});
      }
    } catch (e) {}
  }

  _setupSingleLevelWatcher(ignoreCreate, ignoreChange, ignoreDelete) {
    const basePath = this._basePath;
    const existing = new Set();
    try {
      for (const name of fs.readdirSync(basePath)) existing.add(name);
    } catch (e) {}

    let watcher;
    try {
      watcher = fs.watch(basePath, { persistent: false, recursive: false }, (eventType, fileName) => {
        if (!fileName) return;
        const name = String(fileName);
        const filePath = path.join(basePath, name);
        if (!this._matches(filePath, basePath)) return;

        const uri = Uri.file(filePath);
        if (!fs.existsSync(filePath)) {
          if (!existing.delete(name)) return;
          if (!ignoreDelete) this._onDelete.fire(uri);
        } else if (!existing.has(name)) {
          existing.add(name);
          if (!ignoreCreate) this._onCreate.fire(uri);
        } else if (!ignoreChange) {
          this._onChange.fire(uri);
        }
      });
    } catch (e) {
      // The base directory may not exist yet; VSCode reports nothing then too.
      return;
    }
    watcher.on('error', () => {});
    this._watchers.push({ dispose() { watcher.close(); } });
  }

  dispose() {
    for (const watcher of this._watchers) {
      try { watcher.dispose(); } catch (e) {}
    }
    this._watchers = [];
    this._onCreate.dispose();
    this._onChange.dispose();
    this._onDelete.dispose();
  }
}

module.exports = { FileSystemWatcher, FileChangeType };
