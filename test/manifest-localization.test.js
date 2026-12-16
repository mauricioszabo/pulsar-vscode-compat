'use strict';

const assert = require('assert');
const { localizeManifestValue } = require('../lib/utils/manifest-localization');

const localized = localizeManifestValue({
  displayName: '%package.displayName%',
  description: '%package.description%',
  contributes: {
    views: {
      sidebar: [{ id: 'pendant.chatView', name: '%views.pendant.chatView.name%' }]
    },
    commands: [{
      command: 'pendant.newChat',
      title: '%commands.pendant.newChat.title%'
    }]
  }
}, {
  'package.displayName': 'Pendant - Pi Agent for VS Code',
  'package.description': 'Pi for VS Code and VSCodium.',
  'views.pendant.chatView.name': 'Pendant',
  'commands.pendant.newChat.title': 'New Chat'
});

assert.strictEqual(localized.displayName, 'Pendant - Pi Agent for VS Code');
assert.strictEqual(localized.description, 'Pi for VS Code and VSCodium.');
assert.strictEqual(localized.contributes.views.sidebar[0].name, 'Pendant');
assert.strictEqual(localized.contributes.commands[0].title, 'New Chat');

console.log('VSCode manifest localization resolves package and contribution strings');
