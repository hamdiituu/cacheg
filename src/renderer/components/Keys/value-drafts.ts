import { confirmAction } from '../../confirm-action.js';

const drafts = new Map<string, { busy: boolean; discard(): void }>();

export function registerValueDraft(id: string, busy: boolean, discard: () => void) {
  const entry = { busy, discard };
  drafts.set(id, entry);
  return () => { if (drafts.get(id) === entry) drafts.delete(id); };
}

export async function canLeaveValues(ids?: readonly string[], discard = false): Promise<boolean> {
  const active = ids ? ids.flatMap((id) => drafts.get(id) ?? []) : [...drafts.values()];
  if (active.some((draft) => draft.busy)) return false;
  if (!active.length) return true;
  if (!await confirmAction('Discard unsaved key changes?')) return false;
  if (discard) for (const draft of active) draft.discard();
  return true;
}
