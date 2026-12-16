'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { wrapAndInstall } = require('../lib/ui/install-vsx');

(async () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsar-vscode-localized-vsix-'));
  const extensionRoot = path.join(fixtureRoot, 'extension');
  const installRoot = path.join(fixtureRoot, 'packages');
  const vsixPath = path.join(fixtureRoot, 'pendant.vsix');
  fs.mkdirSync(extensionRoot, { recursive: true });
  fs.mkdirSync(installRoot, { recursive: true });

  fs.writeFileSync(path.join(extensionRoot, 'package.json'), JSON.stringify({
    name: 'vscode-pi',
    publisher: 'cdervis',
    version: '1.0.0',
    main: './dist/extension.js',
    displayName: '%package.displayName%',
    description: '%package.description%'
  }), 'utf8');
  fs.writeFileSync(path.join(extensionRoot, 'package.nls.json'), JSON.stringify({
    'package.displayName': 'Pendant - Pi Agent for VS Code',
    'package.description': 'Pi for VS Code and VSCodium.'
  }), 'utf8');

  execFileSync('zip', ['-qr', vsixPath, 'extension'], { cwd: fixtureRoot });
  const packageName = await wrapAndInstall(vsixPath, installRoot);
  const wrapperManifest = JSON.parse(fs.readFileSync(path.join(installRoot, packageName, 'package.json'), 'utf8'));

  assert.strictEqual(wrapperManifest.displayName, 'Pendant - Pi Agent for VS Code');
  assert.strictEqual(wrapperManifest.description, '[VSCode compat] Pi for VS Code and VSCodium.');
  assert.strictEqual(wrapperManifest._vscodeExtension.displayName, 'Pendant - Pi Agent for VS Code');
  assert.strictEqual(wrapperManifest._vscodeExtension.description, 'Pi for VS Code and VSCodium.');

  console.log('generated wrapper manifests contain localized package metadata');
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
