'use strict';

function iconName(iconPath) {
  if (!iconPath || typeof iconPath !== 'object' || typeof iconPath.id !== 'string') return null;
  const aliases = {
    add: 'plus',
    'comment-discussion': 'comment-discussion',
    'debug-disconnect': 'plug',
    loading: 'sync',
    output: 'list-unordered',
    settings: 'gear',
    'settings-edit': 'pencil',
    'settings-remove': 'trashcan',
    warning: 'alert'
  };
  return aliases[iconPath.id] || iconPath.id;
}

function fuzzyMatch(value, query) {
  const haystack = String(value || '').toLowerCase();
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  let index = 0;
  for (const character of needle) {
    index = haystack.indexOf(character, index);
    if (index < 0) return false;
    index += 1;
  }
  return true;
}

function isSeparator(item) {
  return Boolean(item && item.kind === -1);
}

class CompatSelectListView {
  constructor(props = {}) {
    this.props = { items: [], ...props };
    this.query = props.query || '';
    this.selectionIndex = Number.isInteger(props.initialSelectionIndex) ? props.initialSelectionIndex : 0;
    this.filteredItems = [];

    this.element = document.createElement('div');
    this.element.classList.add('select-list', 'popover-list', 'vscode-quick-pick');

    if (props.title) {
      this.titleElement = document.createElement('div');
      this.titleElement.classList.add('select-list-title');
      this.titleElement.textContent = props.title;
      this.element.appendChild(this.titleElement);
    }

    this.input = document.createElement('input');
    this.input.classList.add('input-text', 'native-key-bindings');
    this.input.type = 'text';
    this.input.value = this.query;
    if (props.placeholder) this.input.placeholder = props.placeholder;
    this.element.appendChild(this.input);

    this.list = document.createElement('ol');
    this.list.classList.add('list-group');
    this.element.appendChild(this.list);

    this.input.addEventListener('input', () => {
      this.query = this.input.value || '';
      if (typeof this.props.didChangeQuery === 'function') this.props.didChangeQuery(this.query);
      this.render();
    });
    this.input.addEventListener('keydown', event => {
      if (event.key === 'ArrowUp') {
        this.moveSelection(-1);
        event.preventDefault();
      } else if (event.key === 'ArrowDown') {
        this.moveSelection(1);
        event.preventDefault();
      } else if (event.key === 'Enter') {
        this.confirmSelection();
        event.preventDefault();
      } else if (event.key === 'Escape') {
        if (typeof this.props.didCancelSelection === 'function') this.props.didCancelSelection();
        event.preventDefault();
      }
    });

    this.render();
  }

  update(props = {}) {
    this.props = { ...this.props, ...props };
    if (Object.prototype.hasOwnProperty.call(props, 'query')) {
      this.query = props.query || '';
      this.input.value = this.query;
    }
    if (Object.prototype.hasOwnProperty.call(props, 'placeholder')) {
      this.input.placeholder = props.placeholder || '';
    }
    if (Object.prototype.hasOwnProperty.call(props, 'title') && this.titleElement) {
      this.titleElement.textContent = props.title || '';
    }
    this.render();
    return Promise.resolve();
  }

  focus() {
    this.input.focus();
  }

  destroy() {
    if (typeof this.element.remove === 'function') this.element.remove();
  }

  filtered() {
    const items = Array.isArray(this.props.items) ? this.props.items : [];
    if (!this.query) return items.slice();
    return items.filter(item => {
      if (isSeparator(item) || (item && item.alwaysShow)) return true;
      const value = this.props.filterKeyForItem ? this.props.filterKeyForItem(item) : item;
      return fuzzyMatch(value, this.query);
    });
  }

  selectableIndexes() {
    const indexes = [];
    this.filteredItems.forEach((item, index) => {
      if (!isSeparator(item) && !(item && item.disabled)) indexes.push(index);
    });
    return indexes;
  }

  normalizeSelection() {
    const selectable = this.selectableIndexes();
    if (!selectable.length) {
      this.selectionIndex = -1;
      return;
    }
    if (!selectable.includes(this.selectionIndex)) this.selectionIndex = selectable[0];
  }

  selectedItem() {
    return this.selectionIndex >= 0 ? this.filteredItems[this.selectionIndex] : undefined;
  }

  moveSelection(delta) {
    const selectable = this.selectableIndexes();
    if (!selectable.length) return;
    const current = selectable.indexOf(this.selectionIndex);
    const next = current < 0 ? 0 : (current + delta + selectable.length) % selectable.length;
    this.selectionIndex = selectable[next];
    this.updateRenderedSelection();
    if (typeof this.props.didChangeSelection === 'function') {
      this.props.didChangeSelection(this.selectedItem());
    }
  }

  updateRenderedSelection() {
    let selectedRow = null;
    for (const row of this.list.children) {
      const selected = Number(row.dataset.quickPickIndex) === this.selectionIndex;
      row.classList.toggle('selected', selected);
      if (selected) selectedRow = row;
    }
    if (selectedRow && typeof selectedRow.scrollIntoView === 'function') {
      selectedRow.scrollIntoView({ block: 'nearest' });
    }
  }

  confirmSelection() {
    const selected = this.selectedItem();
    if (selected && typeof this.props.didConfirmSelection === 'function') {
      this.props.didConfirmSelection(selected);
    } else if (!selected && typeof this.props.didConfirmEmptySelection === 'function') {
      this.props.didConfirmEmptySelection();
    }
  }

  render() {
    const previous = this.selectedItem();
    this.filteredItems = this.filtered();
    if (previous && this.filteredItems.includes(previous)) {
      this.selectionIndex = this.filteredItems.indexOf(previous);
    }
    this.normalizeSelection();
    this.renderItems();
    if (typeof this.props.didChangeSelection === 'function') {
      this.props.didChangeSelection(this.selectedItem());
    }
  }

  renderItems() {
    this.list.replaceChildren();
    let groupLabel = null;
    this.filteredItems.forEach((item, index) => {
      if (isSeparator(item)) {
        groupLabel = item && item.label ? item.label : null;
        return;
      }
      const row = this.createItem(item, index, groupLabel);
      groupLabel = null;
      this.list.appendChild(row);
    });
  }

  createSeparator(item) {
    const row = document.createElement('li');
    row.classList.add('list-nested-item', 'select-list-separator');
    row.textContent = item && item.label ? item.label : '';
    return row;
  }

  createItem(item, index, groupLabel) {
    const row = this.props.elementForItem
      ? this.props.elementForItem(item)
      : this.defaultElementForItem(item);
    row.dataset.quickPickIndex = String(index);
    row.classList.add('select-list-item');
    if (index === this.selectionIndex) row.classList.add('selected');
    if (item && item.disabled) row.classList.add('disabled');
    row.addEventListener('mouseenter', () => {
      if (item && item.disabled) return;
      this.selectionIndex = index;
      this.updateRenderedSelection();
      if (typeof this.props.didChangeSelection === 'function') this.props.didChangeSelection(item);
    });
    row.addEventListener('click', () => {
      if (item && item.disabled) return;
      this.selectionIndex = index;
      if (typeof this.props.didChangeSelection === 'function') this.props.didChangeSelection(item);
      if (typeof this.props.didConfirmSelection === 'function') this.props.didConfirmSelection(item);
    });
    const name = iconName(item && item.iconPath);
    if (name) {
      const icon = document.createElement('span');
      icon.classList.add('icon', `icon-${name}`, 'select-list-item-icon');
      row.classList.add('has-icon');
      row.prepend(icon);
    }
    if (groupLabel) {
      const group = document.createElement('span');
      group.classList.add('select-list-item-group');
      group.textContent = groupLabel;
      row.classList.add('has-group');
      row.appendChild(group);
    }
    if (item && Array.isArray(item.buttons)) {
      const buttons = document.createElement('span');
      buttons.classList.add('select-list-item-buttons');
      item.buttons.forEach(button => {
        const element = document.createElement('button');
        element.type = 'button';
        element.classList.add('btn', 'btn-sm', 'icon-only');
        const name = iconName(button && button.iconPath);
        if (name) element.classList.add('icon', `icon-${name}`);
        if (button && button.tooltip) element.title = button.tooltip;
        element.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          if (typeof this.props.didTriggerItemButton === 'function') {
            this.props.didTriggerItemButton({ item, button });
          }
        });
        buttons.appendChild(element);
      });
      row.appendChild(buttons);
    }
    return row;
  }

  defaultElementForItem(item) {
    const row = document.createElement('li');
    const main = document.createElement('div');
    main.classList.add('select-list-item-main');
    const label = document.createElement('div');
    label.classList.add('primary-line');
    label.textContent = typeof item === 'string' ? item : ((item && item.label) || '');
    main.appendChild(label);
    row.appendChild(main);
    return row;
  }
}

module.exports = { CompatSelectListView };
