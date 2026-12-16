# NEXT

# 2026.12.15-22
- Add keymaps for inline AI autocomplete, working find references, and improved inline hints and decorations.
- Expand the webview API with editor, selection, theme, hover, service, and output-channel integrations.
- Add configuration support and a `SharedArrayBuffer` shim; prevent runtime configuration changes.
- Fix extension loading, completion items, overlays, off-screen decorations
- Fixed also some errors regarding commands (still some to fix)

# 2026.7.28-14
- Initial commit - added some APIs for LSP
- Added an installer of packages, under the "Browse Extensions" command
- Adapted extensions' configs to Pulsar's
- Webview API (probably still things missing)
- Theme adaptation (also listening to theme changes)
- Pulsar service integrations for autocomplete-plus, symbols-view, linter-indie,
status-bar, atom-select-list, notifications, and commands
- Pseudoterminal-backed terminal support for extensions that expose REPL/status terminals
