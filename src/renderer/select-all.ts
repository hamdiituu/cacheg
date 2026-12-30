const TEXT_FIELDS = 'textarea, [contenteditable], .monaco-editor, [role="textbox"], ' +
  'input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="range"], [type="color"], [type="file"])';
const MODAL = 'dialog[open], [role="dialog"][aria-modal="true"]';

/** Selects the text view the user is in, and nothing anywhere else. */
function selectWithin(target: Element) {
  const selection = window.getSelection();
  const anchor = selection?.anchorNode;
  // A click on plain text leaves the focus on an ancestor, so the caret says more.
  const node = anchor && target.contains(anchor) ? anchor : target;
  const area = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('pre, [data-select-all]');
  const modal = document.querySelector(MODAL);
  if (!area || (modal && !modal.contains(area))) return;
  selection?.selectAllChildren(area);
}

/** Keeps Cmd/Ctrl+A from selecting the whole interface as if it were a web page. */
export function installSelectAll() {
  const keydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
      event.key.toLowerCase() !== 'a' || !(event.target instanceof Element) || event.target.closest(TEXT_FIELDS)) return;
    event.preventDefault();
    selectWithin(event.target);
  };
  // Select All in the macOS Edit menu sends no key. It starts at the body, unlike a drag.
  const select = (event: Event) => {
    if (event.target !== document.body && event.target !== document.documentElement) return;
    event.preventDefault();
    selectWithin(document.activeElement ?? document.body);
  };
  window.addEventListener('keydown', keydown);
  document.addEventListener('selectstart', select);
  return () => {
    window.removeEventListener('keydown', keydown);
    document.removeEventListener('selectstart', select);
  };
}
