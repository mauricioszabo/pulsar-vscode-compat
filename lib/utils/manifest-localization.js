'use strict';

const fs = require('fs');
const path = require('path');

function readPackageMessages(manifestDirectory) {
  try {
    return JSON.parse(fs.readFileSync(path.join(manifestDirectory, 'package.nls.json'), 'utf8'));
  } catch (e) {
    return null;
  }
}

function localizeManifestString(value, messages) {
  if (typeof value !== 'string' || !messages) return value;
  const match = value.match(/^%([^%]+)%$/);
  if (!match) return value;
  const localized = messages[match[1]];
  return typeof localized === 'string' ? localized : value;
}

function localizeManifestValue(value, messages) {
  if (typeof value === 'string') return localizeManifestString(value, messages);
  if (Array.isArray(value)) return value.map(item => localizeManifestValue(item, messages));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, localizeManifestValue(item, messages)])
  );
}

module.exports = { readPackageMessages, localizeManifestString, localizeManifestValue };
