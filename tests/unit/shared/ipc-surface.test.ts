import { expect, it } from 'vitest';
import { toJSONSchema } from 'zod';
import { ipcSchemas } from '../../../src/shared/ipc/index.js';
import { DEFAULT_PROFILE } from '../../../src/renderer/components/Connections/connection-draft.js';
import generated from '../../../src-tauri/schema/ipc.json';

it('matches the Rust schemas and keeps every channel namespaced', () => {
  expect(Object.fromEntries(Object.entries(ipcSchemas).map(([channel, schema]) => [channel, toJSONSchema(schema)])))
    .toEqual(generated);
  expect(Object.keys(ipcSchemas).every((channel) => channel.startsWith('cacheg:'))).toBe(true);
});

it('rejects extra profile fields and only accepts a password for replacement', () => {
  const fields = { ...DEFAULT_PROFILE, name: 'A' };
  const schema = ipcSchemas['cacheg:conn:create-profile'];
  expect(schema.safeParse({ ...fields, secret: { action: 'keep', password: 'bad' } }).success).toBe(false);
  expect(schema.safeParse({ ...fields, password: 'bad', secret: { action: 'keep' } }).success).toBe(false);
  expect(schema.safeParse({ ...fields, secret: { action: 'replace', password: 'ok' } }).success).toBe(true);
});


it('validates server-specific draft options for saves and tests', () => {
  const check = (extra: object) => ipcSchemas['cacheg:conn:test'].safeParse({
    ...DEFAULT_PROFILE, name: 'A', requestId: 'test', secret: { action: 'clear' }, ...extra,
  }).success;
  expect(check({ serverType: 'memcached' })).toBe(true);
  expect(check({ serverType: 'memcached', username: 'operator' })).toBe(false);
  expect(check({ serverType: 'memcached', secret: { action: 'replace', password: 'fake' } })).toBe(false);
  expect(check({ serverType: 'hazelcast', clusterName: 'dev' })).toBe(true);
  expect(check({ serverType: 'hazelcast', clusterName: '' })).toBe(false);
  expect(check({ serverType: 'valkey', tls: true, caFile: '/tmp/ca.pem', database: 3 })).toBe(true);
  expect(check({ serverType: 'valkey', tlsInsecure: true })).toBe(false);
});
