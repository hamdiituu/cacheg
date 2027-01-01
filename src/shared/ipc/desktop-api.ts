import type {
  ConsoleCommands, ConsoleOutput, ConsoleSuggestion, ServerSummary,
  ApplicationSettings, AuditBucket, AuditChangedEvent, AuditFilter, AuditListPage, AuditSummary,
  ConnectionEvent, ConnectionGroup, ServerDetails, ConnectionProfile, CreateSavedFolderInput, CreateSavedItemInput, DeleteSavedFolderResult,
  KeyDatabase, KeyMetadata, KeyPreview, KeyWrite, KeyPage, KeyScope, KeySearch, ValuePage, ValueRequest, PersistedWorkspace, RecoveryWorkspace, ProfileInput, SavedFolder, SavedItem, SavedLibrarySnapshot, UpdateSavedFolderInput, UpdateSavedItemInput,
} from '../domain/index.js';
import type { UpdateCheckResult, UpdateStatusPayload } from './index.js';

export type MenuAction = 'welcome' | 'note' | 'connections' | 'settings' | 'activity' | 'release-notes' |
  'palette' | 'close-tab' | 'split' | 'save' | 'save-as';

export interface CacheGDesktopApi {
  system: { info(): Promise<{ appVersion: string; platform: string; updatesConfigured: boolean }> };
  window: {
    show(): Promise<void>;
    close(): Promise<void>;
    confirm(message: string): Promise<boolean>;
  };
  connections: {
    listGroups(): Promise<ConnectionGroup[]>;
    createGroup(name: string): Promise<ConnectionGroup>;
    updateGroup(input: Pick<ConnectionGroup, 'id' | 'name' | 'collapsed' | 'sortOrder'>): Promise<void>;
    deleteGroup(id: string): Promise<void>;
    states(): Promise<ConnectionEvent[]>;
    listProfiles(): Promise<ConnectionProfile[]>;
    createProfile(input: ProfileInput): Promise<ConnectionProfile>;
    updateProfile(id: string, input: ProfileInput): Promise<ConnectionProfile>;
    deleteProfile(id: string): Promise<void>;
    connect(id: string): Promise<ServerDetails>;
    disconnect(id: string): Promise<void>;
    summary(id: string): Promise<ServerSummary>;
    test(input: ProfileInput, requestId: string, id?: string): Promise<ServerDetails>;
    cancelTest(requestId: string): Promise<void>;
  };
  console: {
    open(id: string, sessionId: string, database: number): Promise<void>;
    run(id: string, sessionId: string, sequence: number, line: string, confirmation?: string): Promise<ConsoleOutput>;
    stop(id: string, sessionId: string, sequence: number): Promise<void>;
    close(id: string, sessionId: string): Promise<void>;
    catalog(id: string): Promise<ConsoleSuggestion[]>;
    commands(): Promise<ConsoleCommands>;
  };
  keys: {
    start(id: string, requestId: string, search: KeySearch): Promise<void>;
    next(id: string, requestId: string): Promise<KeyPage>;
    stop(id: string, requestId: string): Promise<void>;
    write(id: string, requestId: string, input: KeyWrite): Promise<{ name: string }>;
    startValue(id: string, requestId: string, request: ValueRequest): Promise<void>;
    nextValue(id: string, requestId: string): Promise<ValuePage>;
    stopValue(id: string, requestId: string): Promise<void>;
    preview(id: string, scope: KeyScope, names: string[]): Promise<KeyPreview[]>;
    databases(id: string): Promise<KeyDatabase[] | null>;
    maps(id: string): Promise<string[]>;
    inspect(id: string, scope: KeyScope, names: string[], includeSize: boolean): Promise<KeyMetadata[]>;
  };
  workspace: {
    load(): Promise<PersistedWorkspace | null>;
    save(state: PersistedWorkspace): Promise<void>;
    recover(): Promise<RecoveryWorkspace | null>;
    remember(state: RecoveryWorkspace): Promise<void>;
  };
  settings: { load(): Promise<ApplicationSettings>; save(settings: ApplicationSettings): Promise<void> };
  saved: {
    list(): Promise<SavedLibrarySnapshot>;
    createFolder(input: CreateSavedFolderInput): Promise<SavedFolder>;
    updateFolder(input: UpdateSavedFolderInput): Promise<SavedFolder>;
    deleteFolder(id: string): Promise<DeleteSavedFolderResult>;
    createItem(input: CreateSavedItemInput): Promise<SavedItem>;
    updateItem(input: UpdateSavedItemInput): Promise<SavedItem>;
    deleteItem(id: string): Promise<void>;
  };
  audit: {
    list(input: { filter?: AuditFilter; limit?: number; offset?: number }): Promise<AuditListPage>;
    summary(input: { filter?: AuditFilter; bucket?: AuditBucket }): Promise<AuditSummary>;
    delete(id: string): Promise<{ deleted: number }>;
    clear(input: { filter?: AuditFilter }): Promise<{ deleted: number }>;
  };
  updates: { check(): Promise<UpdateCheckResult>; install(): Promise<void>; dismiss(): Promise<void> };
  events: {
    onConnectionState(callback: (event: ConnectionEvent) => void): Promise<() => void>;
    onAuditChanged(callback: (event: AuditChangedEvent) => void): () => void;
    onUpdateStatus(callback: (event: UpdateStatusPayload) => void): () => void;
    onClosing(callback: () => void): () => void;
    onMenu(callback: (event: MenuAction) => void): () => void;
  };
}
