import { canLeaveValueTabs } from './components/Keys/value-drafts.js';
import { canDiscardProfileDraft } from './stores/connections.js';
import { useWorkspaceStore } from './stores/workspace.js';

export async function requestCloseTabs(ids: string[]) {
  const { tabs } = useWorkspaceStore.getState();
  const closingProfile = tabs.some((tab) => tab.kind === 'connections' && ids.includes(tab.id));
  if (closingProfile && !await canDiscardProfileDraft()) return;
  if (await canLeaveValueTabs(ids)) useWorkspaceStore.getState().closeTabs(ids);
}
