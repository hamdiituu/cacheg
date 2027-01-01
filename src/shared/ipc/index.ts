import { z } from 'zod';
import { AUDIT_CATEGORIES, AUDIT_ORIGINS, AUDIT_STATUSES, JSON_KEY_TYPE, KEY_VIEWS, KEY_WRITE_ITEMS, VALUE_VIEWS, SERVER_TYPES, PERSISTED_TAB_KINDS, TAB_KINDS } from '../domain/index.js';

const empty = z.strictObject({});
const id = z.string().min(1).max(120);
const byId = z.strictObject({ id });
const name = z.string().trim().min(1).max(120).meta({ 'x-trim': true });
const text = z.string().max(1_048_576);
const commonFields = {
  name,
  groupId: id.nullable(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable(),
  host: z.string().trim().min(1).max(253).regex(/^[a-zA-Z0-9._:\[\]%-]+$/).meta({ 'x-trim': true }),
  port: z.number().int().min(1).max(65535),
  readOnly: z.boolean(),
};
const redisFields = {
  username: z.string().trim().max(255).meta({ 'x-trim': true }),
  database: z.number().int().min(0).max(2_147_483_647),
  clusterName: z.literal(''),
  secret: z.union([
    z.strictObject({ action: z.enum(['keep', 'clear']) }),
    z.strictObject({ action: z.literal('replace'), password: z.string().min(1).max(4096) }),
  ]),
};
const disabledTls = { tls: z.literal(false), caFile: z.null(), tlsInsecure: z.literal(false) };
const noAuth = { username: z.literal(''), database: z.literal(0), ...disabledTls,
  secret: z.strictObject({ action: z.enum(['keep', 'clear']) }) };
const profileSchema = <T extends Record<string, z.ZodType>>(extra: T) => z.union([
  z.strictObject({ ...commonFields, ...extra, serverType: z.enum([SERVER_TYPES[0], SERVER_TYPES[1]]), ...redisFields, ...disabledTls }),
  z.strictObject({ ...commonFields, ...extra, serverType: z.enum([SERVER_TYPES[0], SERVER_TYPES[1]]), ...redisFields,
    tls: z.literal(true), caFile: z.string().trim().min(1).max(4096).meta({ 'x-trim': true }).nullable(), tlsInsecure: z.boolean() }),
  z.strictObject({ ...commonFields, ...extra, serverType: z.literal('memcached'), ...noAuth, clusterName: z.literal('') }),
  z.strictObject({ ...commonFields, ...extra, serverType: z.literal('hazelcast'), ...noAuth,
    clusterName: z.string().trim().min(1).max(255).meta({ 'x-trim': true }) }),
]);
const keyScope = z.union([
  z.strictObject({ kind: z.literal('redis'), database: redisFields.database }),
  z.strictObject({ kind: z.literal('memcached') }),
  z.strictObject({ kind: z.literal('hazelcast'), map: z.string().min(1).max(4_194_298) }),
]);
const writeValue = z.strictObject({
  format: z.enum(['text', 'json', 'hex']), text: z.string().max(6_291_456),
});
const listingFields = { id, requestId: id };
const consoleFields = { id, sessionId: id };
const sequence = z.number().int().min(1).max(4_294_967_295);
const groupFields = { name, collapsed: z.boolean(), sortOrder: z.number().int().min(0).max(1_000_000) };
const folderFields = { name, connectionId: id.nullable(), parentId: id.nullable() };
const itemFields = {
  name, connectionId: id.nullable(), folderId: id.nullable(), text,
  tags: z.array(z.string().trim().min(1).max(60).meta({ 'x-trim': true })).max(32),
};
const filter = z.strictObject({
  text: z.string().trim().max(500).meta({ 'x-trim': true }).optional(),
  connectionId: id.optional(),
  category: z.enum(AUDIT_CATEGORIES).optional(),
  action: z.string().trim().max(120).meta({ 'x-trim': true }).optional(),
  origin: z.enum(AUDIT_ORIGINS).optional(),
  status: z.enum(AUDIT_STATUSES).optional(),
  fromTs: z.number().int().min(0).optional(),
  toTs: z.number().int().min(0).optional(),
});
const confirmationList = z.array(z.string().max(64)).max(512).nullable();
const settings = z.strictObject({
  confirmations: z.strictObject({ redis: confirmationList, memcached: confirmationList }),
  theme: z.enum(['dark', 'light', 'system']),
  views: z.strictObject({ keys: z.enum(KEY_VIEWS), values: z.enum(VALUE_VIEWS) }),
  editor: z.strictObject({
    fontSize: z.number().int().min(8).max(72),
    mouseWheelZoom: z.boolean(),
    tabSize: z.number().int().min(1).max(16),
    wordWrap: z.boolean(),
    minimap: z.boolean(),
  }),
  toolbar: z.strictObject({ note: z.boolean(), search: z.boolean() }),
  connections: z.strictObject({ idleSeconds: z.number().int().min(0).max(86_400) }),
  audit: z.strictObject({
    retentionDays: z.number().int().min(1).max(36_500),
    maxEntries: z.number().int().min(100).max(1_000_000),
  }),
});
const tabFields = {
  id, connectionId: id.nullable(), pinned: z.boolean().optional(), keyView: z.enum(KEY_VIEWS).optional(),
  keyScope: keyScope.optional(), valueView: z.enum(VALUE_VIEWS).optional(), savedItemId: id.optional(),
};
const workspaceLayout = {
  groups: z.array(z.strictObject({
    ids: z.array(id).min(1).max(500), active: id, weight: z.number().positive().max(1),
  })).max(500),
  activeTabId: id.nullable(),
  sidebarWidth: z.number().int().min(180).max(520),
};
const workspace = z.strictObject({
  ...workspaceLayout,
  tabs: z.array(z.strictObject({
    ...tabFields, kind: z.enum(PERSISTED_TAB_KINDS), title: name, editorContent: text.optional(), dirty: z.boolean().optional(),
  })).max(500),
});
const recovery = z.strictObject({
  ...workspaceLayout,
  tabs: z.array(z.strictObject({
    ...tabFields, kind: z.enum(TAB_KINDS), title: z.string().max(120),
    target: z.strictObject({
      scope: keyScope, name: z.string().max(22_369_624).regex(/^[A-Za-z0-9+/]*={0,2}$/),
      label: z.string().max(16_777_216).optional(), keyType: z.string().max(200).optional(),
    }).optional(),
  })).max(500),
});

export const ipcSchemas = {
  'cacheg:system:info': empty,
  'cacheg:conn:list-groups': empty,
  'cacheg:conn:create-group': z.strictObject({ name }),
  'cacheg:conn:update-group': z.strictObject({ id, ...groupFields }),
  'cacheg:conn:delete-group': byId,
  'cacheg:conn:list-profiles': empty,
  'cacheg:conn:states': empty,
  'cacheg:conn:create-profile': profileSchema({}),
  'cacheg:conn:update-profile': profileSchema({ id }),
  'cacheg:conn:delete-profile': byId,
  'cacheg:conn:connect': byId,
  'cacheg:conn:disconnect': byId,
  'cacheg:conn:test': profileSchema({ id: id.optional(), requestId: id }),
  'cacheg:conn:cancel-test': z.strictObject({ requestId: id }),
  'cacheg:conn:summary': byId,
  'cacheg:console:open': z.strictObject({ ...consoleFields, database: redisFields.database }),
  'cacheg:console:run': z.strictObject({ ...consoleFields, sequence, line: z.string().max(131_072), confirmation: id.optional() }),
  'cacheg:console:stop': z.strictObject({ ...consoleFields, sequence }),
  'cacheg:console:close': z.strictObject(consoleFields),
  'cacheg:console:catalog': byId,
  'cacheg:console:commands': empty,
  'cacheg:keys:start': z.strictObject({
    ...listingFields, scope: keyScope, pattern: z.string().max(1024),
    keyType: z.enum(['string', 'hash', 'list', 'set', 'zset', 'stream', 'vectorset', JSON_KEY_TYPE]).nullable(),
  }),
  'cacheg:keys:next': z.strictObject(listingFields),
  'cacheg:keys:stop': z.strictObject(listingFields),
  'cacheg:keys:value-start': z.strictObject({
    ...listingFields, scope: keyScope, name: z.string().max(22_369_624),
    full: z.boolean(), expectedType: z.string().min(1).max(64).optional(),
  }),
  'cacheg:keys:value-next': z.strictObject(listingFields),
  'cacheg:keys:value-stop': z.strictObject(listingFields),
  'cacheg:keys:write': z.strictObject({
    ...listingFields, action: z.enum(['create', 'save', 'addItem', 'saveItem', 'deleteItem', 'delete', 'ttl']),
    kind: z.enum(['string', 'hash', 'list', 'set', 'zset', 'stream', 'item', 'boolean', 'byte', 'short', 'integer', 'long',
      'float', 'double', 'json', 'biginteger', 'bigdecimal']),
    value: writeValue.optional(), member: writeValue.optional(), target: z.string().max(5).optional(),
    score: z.string().max(128).optional(),
    items: z.array(z.strictObject({
      member: writeValue.optional(), value: writeValue.optional(),
      score: z.string().max(128).optional(), id: z.string().max(41).optional(),
    })).min(1).max(KEY_WRITE_ITEMS).optional(),
    ttl: z.string().max(32).optional(),
    scope: keyScope.optional(), name: z.string().max(22_369_624).optional(),
  }),
  'cacheg:keys:preview': z.strictObject({
    id, scope: keyScope, names: z.array(z.string().max(22_369_624)).min(1).max(32),
  }),
  'cacheg:keys:databases': byId,
  'cacheg:keys:maps': byId,
  'cacheg:keys:inspect': z.strictObject({
    id, scope: keyScope, names: z.array(z.string().max(22_369_624)).min(1).max(64), includeSize: z.boolean(),
  }),
  'cacheg:workspace:load': empty,
  'cacheg:workspace:recover': empty,
  'cacheg:workspace:remember': z.strictObject({ state: recovery }),
  'cacheg:workspace:save': z.strictObject({ state: workspace }),
  'cacheg:settings:load': empty,
  'cacheg:settings:save': z.strictObject({ settings }),
  'cacheg:saved:list': empty,
  'cacheg:saved:folder:create': z.strictObject(folderFields),
  'cacheg:saved:folder:update': z.strictObject({ id, ...folderFields }),
  'cacheg:saved:folder:delete': byId,
  'cacheg:saved:item:create': z.strictObject(itemFields),
  'cacheg:saved:item:update': z.strictObject({ id, ...itemFields }),
  'cacheg:saved:item:delete': byId,
  'cacheg:audit:list': z.strictObject({
    filter: filter.optional(), limit: z.number().int().min(1).max(500).default(100),
    offset: z.number().int().min(0).default(0),
  }),
  'cacheg:audit:summary': z.strictObject({ filter: filter.optional(), bucket: z.enum(['hour', 'day']).default('day') }),
  'cacheg:audit:delete': byId,
  'cacheg:audit:clear': z.strictObject({ filter: filter.optional() }),
  'cacheg:updates:check': empty,
  'cacheg:updates:install': empty,
  'cacheg:updates:dismiss': empty,
} as const;

export const IpcEvents = {
  connectionState: 'cacheg:event:connection-state',
  auditChanged: 'cacheg:event:audit-changed',
  updateStatus: 'cacheg:event:update-status',
  closing: 'cacheg:event:window-closing',
  menu: 'cacheg:event:menu',
} as const;

export type UpdateDelivery = 'in-app' | 'website';
export type UpdatePhase = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'error' | 'not-supported';
export interface UpdateStatusPayload {
  phase: UpdatePhase;
  delivery: UpdateDelivery;
  version?: string;
  progress?: number;
  error?: string;
  downloadUrl?: string;
}
export type UpdateCheckResult = UpdateStatusPayload & { currentVersion: string };

export type { CacheGDesktopApi, MenuAction } from './desktop-api.js';
