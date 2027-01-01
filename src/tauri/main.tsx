import type { ConnectionEvent } from '../shared/domain/index.js';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createRoot } from 'react-dom/client';
import type { IpcResult } from '../shared/errors/index.js';
import { IpcEvents, type CacheGDesktopApi, type ipcSchemas } from '../shared/ipc/index.js';
import { AreaBoundary, reportRenderError } from '../renderer/components/AreaBoundary.js';
import App from '../renderer/App.js';
import '../renderer/global.css';

async function call<T>(channel: keyof typeof ipcSchemas, payload: object = {}): Promise<T> {
  const result = await invoke<IpcResult<T>>('ipc', { channel, payload });
  if (!result.ok) throw result.error;
  return result.value;
}

function subscribe<T>(event: string, callback: (payload: T) => void): () => void {
  let disposed = false;
  const subscription = listen<T>(event, ({ payload }) => { if (!disposed) callback(payload); });
  return () => {
    disposed = true;
    void subscription.then((unlisten) => unlisten());
  };
}

const api: CacheGDesktopApi = {
  system: { info: () => call('cacheg:system:info') },
  window: {
    show: () => invoke('show_window'),
    close: () => invoke('close_window'),
    confirm: (message) => invoke('confirm', { message }),
  },
  connections: {
    listGroups: () => call('cacheg:conn:list-groups'),
    createGroup: (name) => call('cacheg:conn:create-group', { name }),
    updateGroup: (input) => call('cacheg:conn:update-group', input),
    deleteGroup: (id) => call('cacheg:conn:delete-group', { id }),
    states: () => call('cacheg:conn:states'),
    listProfiles: () => call('cacheg:conn:list-profiles'),
    createProfile: (input) => call('cacheg:conn:create-profile', input),
    updateProfile: (id, input) => call('cacheg:conn:update-profile', { id, ...input }),
    deleteProfile: (id) => call('cacheg:conn:delete-profile', { id }),
    connect: (id) => call('cacheg:conn:connect', { id }),
    disconnect: (id) => call('cacheg:conn:disconnect', { id }),
    summary: (id) => call('cacheg:conn:summary', { id }),
    test: (input, requestId, id) => call('cacheg:conn:test', { ...input, requestId, ...(id ? { id } : {}) }),
    cancelTest: (requestId) => call('cacheg:conn:cancel-test', { requestId }),
  },
  console: {
    open: (id, sessionId, database) => call('cacheg:console:open', { id, sessionId, database }),
    run: (id, sessionId, sequence, line, confirmation) => call('cacheg:console:run', { id, sessionId, sequence, line, confirmation }),
    stop: (id, sessionId, sequence) => call('cacheg:console:stop', { id, sessionId, sequence }),
    close: (id, sessionId) => call('cacheg:console:close', { id, sessionId }),
    catalog: (id) => call('cacheg:console:catalog', { id }),
    commands: () => call('cacheg:console:commands'),
  },
  keys: {
    start: (id, requestId, search) => call('cacheg:keys:start', { id, requestId, ...search }),
    next: (id, requestId) => call('cacheg:keys:next', { id, requestId }),
    stop: (id, requestId) => call('cacheg:keys:stop', { id, requestId }),
    write: (id, requestId, input) => call('cacheg:keys:write', { id, requestId, ...input }),
    startValue: (id, requestId, request) => call('cacheg:keys:value-start', { id, requestId, ...request }),
    nextValue: (id, requestId) => call('cacheg:keys:value-next', { id, requestId }),
    stopValue: (id, requestId) => call('cacheg:keys:value-stop', { id, requestId }),
    preview: (id, scope, names) => call('cacheg:keys:preview', { id, scope, names }),
    databases: (id) => call('cacheg:keys:databases', { id }),
    maps: (id) => call('cacheg:keys:maps', { id }),
    inspect: (id, scope, names, includeSize) => call('cacheg:keys:inspect', { id, scope, names, includeSize }),
  },
  workspace: {
    load: () => call('cacheg:workspace:load'),
    recover: () => call('cacheg:workspace:recover'),
    remember: (state) => call('cacheg:workspace:remember', { state }),
    save: (state) => call('cacheg:workspace:save', { state }),
  },
  settings: {
    load: () => call('cacheg:settings:load'),
    save: (settings) => call('cacheg:settings:save', { settings }),
  },
  saved: {
    list: () => call('cacheg:saved:list'),
    createFolder: (input) => call('cacheg:saved:folder:create', input),
    updateFolder: (input) => call('cacheg:saved:folder:update', input),
    deleteFolder: (id) => call('cacheg:saved:folder:delete', { id }),
    createItem: (input) => call('cacheg:saved:item:create', input),
    updateItem: (input) => call('cacheg:saved:item:update', input),
    deleteItem: (id) => call('cacheg:saved:item:delete', { id }),
  },
  audit: {
    list: (input) => call('cacheg:audit:list', input),
    summary: (input) => call('cacheg:audit:summary', input),
    delete: (id) => call('cacheg:audit:delete', { id }),
    clear: (input) => call('cacheg:audit:clear', input),
  },
  updates: {
    check: () => call('cacheg:updates:check'),
    install: () => call('cacheg:updates:install'),
    dismiss: () => call('cacheg:updates:dismiss'),
  },
  events: {
    onConnectionState: (callback) => listen<ConnectionEvent>(IpcEvents.connectionState, ({ payload }) => callback(payload)),
    onAuditChanged: (callback) => subscribe(IpcEvents.auditChanged, callback),
    onUpdateStatus: (callback) => subscribe(IpcEvents.updateStatus, callback),
    onClosing: (callback) => subscribe(IpcEvents.closing, callback),
    onMenu: (callback) => subscribe(IpcEvents.menu, callback),
  },
};

window.cacheg = api;
createRoot(document.getElementById('root')!, {
  onCaughtError: () => {},
  onUncaughtError: (error) => reportRenderError(error, 'root'),
  onRecoverableError: (error) => reportRenderError(error, 'root'),
}).render(<AreaBoundary area="workspace"><App /></AreaBoundary>);
