const drafts = new Map<string, { busy: boolean; dirty: boolean; discard(): void }>();
let confirmation: Promise<boolean> | undefined;

export function registerValueDraft(id: string, busy: boolean, dirty: boolean, discard: () => void) {
  const entry = { busy, dirty, discard };
  drafts.set(id, entry);
  return () => { if (drafts.get(id) === entry) drafts.delete(id); };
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

export async function canLeaveValues(ids?: readonly string[], discard = false): Promise<boolean> {
  const active = ids ? ids.flatMap((id) => drafts.get(id) ?? []) : [...drafts.values()];
  if (active.some((draft) => draft.busy)) return false;
  if (active.some((draft) => draft.dirty) && !await confirmDiscard()) return false;
  if (discard) for (const draft of active) draft.discard();
  return true;
}
