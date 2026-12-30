import { canDiscardProfileDraft } from './stores/connections.js';
import { useWorkspaceStore } from './stores/workspace.js';

export async function requestCloseTabs(ids: string[]) {
  const closingProfile = useWorkspaceStore.getState().tabs.some((tab) => tab.kind === 'connections' && ids.includes(tab.id));
  if (closingProfile && !await canDiscardProfileDraft()) return;
  useWorkspaceStore.getState().closeTabs(ids);
}
