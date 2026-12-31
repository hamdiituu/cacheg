import { canLeaveValues } from './components/Keys/value-drafts.js';
import { canDiscardProfileDraft } from './stores/connections.js';
import { useWorkspaceStore } from './stores/workspace.js';

export async function requestCloseTabs(ids: string[]) {
  const { tabs } = useWorkspaceStore.getState();
  const closingProfile = tabs.some((tab) => tab.kind === 'connections' && ids.includes(tab.id));
  if (closingProfile && !await canDiscardProfileDraft()) return;
  const connections = tabs.flatMap((tab) => tab.kind === 'keys' && ids.includes(tab.id) && tab.connectionId ? [tab.connectionId] : []);
  if (await canLeaveValues(connections)) useWorkspaceStore.getState().closeTabs(ids);
}
