const drafts = new Map<symbol, { id: string; tabId: string; busy: boolean; dirty: boolean; discard(): void }>();
const listeners = new Set<() => void>();
let notifying = false;
function notify() {
  if (notifying) return;
  notifying = true;
  queueMicrotask(() => {
    notifying = false;
    for (const listener of listeners) listener();
  });
}

export function subscribeValueDrafts(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

let confirmation: Promise<boolean> | undefined;

export function registerValueDraft(id: string, tabId: string, busy: boolean, dirty: boolean, discard: () => void) {
  const token = Symbol();
  drafts.set(token, { id, tabId, busy, dirty, discard });
  notify();
  return () => { drafts.delete(token); notify(); };
}

function confirmDiscard(): Promise<boolean> {
  if (confirmation) return Promise.resolve(false);
  confirmation = new Promise<boolean>((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'keys-write-dialog';
    dialog.setAttribute('aria-label', 'Discard unsaved key changes?');
    const title = document.createElement('strong');
    title.textContent = 'Discard unsaved key changes?';
    const message = document.createElement('p');
    message.textContent = 'Your changes to the key will be lost.';
    const actions = document.createElement('div');
    actions.className = 'keys-value-actions';
    const finish = (discard: boolean) => {
      dialog.close();
      dialog.remove();
      resolve(discard);
    };
    for (const [label, discard] of [['Keep editing', false], ['Discard changes', true]] as const) {
      const button = document.createElement('button');
      button.className = discard ? 'btn btn-danger' : 'btn';
      button.textContent = label;
      button.autofocus = !discard;
      button.onclick = () => finish(discard);
      actions.append(button);
    }
    dialog.append(title, message, actions);
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(false);
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  }).finally(() => { confirmation = undefined; });
  return confirmation;
}

export function hasValueDraft(tabId: string) {
  return [...drafts.values()].some((draft) => draft.tabId === tabId && (draft.busy || draft.dirty));
}

export function canLeaveValueTabs(ids: readonly string[]) {
  return canLeave([...drafts.values()].filter((draft) => ids.includes(draft.tabId)), false);
}

export function canLeaveValues(ids?: readonly string[], discard = false) {
  return canLeave([...drafts.values()].filter((draft) => !ids || ids.includes(draft.id)), discard);
}

async function canLeave(active: { busy: boolean; dirty: boolean; discard(): void }[], discard: boolean) {
  if (active.some((draft) => draft.busy)) return false;
  if (active.some((draft) => draft.dirty) && !await confirmDiscard()) return false;
  if (discard) for (const draft of active) draft.discard();
  return true;
}
