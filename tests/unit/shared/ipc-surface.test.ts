import { expect, it } from 'vitest';
import { toJSONSchema } from 'zod';
import { ipcSchemas } from '../../../src/shared/ipc/index.js';
import generated from '../../../src-tauri/schema/ipc.json';

it('matches the Rust schemas and keeps every channel namespaced', () => {
  expect(Object.fromEntries(Object.entries(ipcSchemas).map(([channel, schema]) => [channel, toJSONSchema(schema)])))
    .toEqual(generated);
  expect(Object.keys(ipcSchemas).every((channel) => channel.startsWith('cacheg:'))).toBe(true);
});

it('rejects extra profile fields and only accepts a password for replacement', () => {
  const fields = { name: 'A', host: '127.0.0.1', port: 6379, username: '', tls: false, readOnly: true, color: null, groupId: null };
  const schema = ipcSchemas['cacheg:conn:create-profile'];
  expect(schema.safeParse({ ...fields, secret: { action: 'keep', password: 'bad' } }).success).toBe(false);
  expect(schema.safeParse({ ...fields, password: 'bad', secret: { action: 'keep' } }).success).toBe(false);
  expect(schema.safeParse({ ...fields, secret: { action: 'replace', password: 'ok' } }).success).toBe(true);
});
