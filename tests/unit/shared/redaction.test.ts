import { describe, expect, it } from 'vitest';
import {
  containsKnownSecretMaterial,
  redactForLog,
  redactText,
} from '../../../src/shared/redaction/index.js';

describe('redaction', () => {
  it('masks userinfo in redis:// URIs', () => {
    expect(redactText('redis://alice:s3cret@db.example.com:6379/app')).toBe(
      'redis://<redacted>@db.example.com:6379/app',
    );
  });

  it('masks userinfo in rediss:// URIs', () => {
    const r = redactText('rediss://bob:p%40ss@cluster0.example.net/prod?retryWrites=true');
    expect(r).toContain('<redacted>');
    expect(r).not.toContain('p%40ss');
    expect(r).toContain('cluster0.example.net');
  });

  it('masks passwords with special characters', () => {
    const r = redactText('redis://u:p@ss:word@host:6379/');
    expect(r).not.toContain('p@ss');
    expect(r).toContain('host:6379');
  });

  it('masks every part of a password that contains raw @ characters', () => {
    expect(redactText('redis://user:p@ss@host:6379/db')).toBe('redis://<redacted>@host:6379/db');
    expect(redactText('rediss://u:a@b@c@cluster.example.net/?authSource=admin')).toBe(
      'rediss://<redacted>@cluster.example.net/?authSource=admin',
    );
    expect(redactText('redis://user:pw@host?appName=a@b')).toBe('redis://<redacted>@host?appName=a@b');
    expect(redactText('redis://host/db?appName=a@b')).toBe('redis://host/db?appName=a@b');
  });

  it('leaves credential-free URIs untouched', () => {
    const uri = 'redis://localhost:6379/mydb?directConnection=true';
    expect(redactText(uri)).toBe(uri);
  });

  it('redacts secret-looking key=value pairs in arbitrary text', () => {
    expect(redactText('connect password=hunter2 now')).toBe('connect password=<redacted> now');
  });

  it('detects URI credentials for any scheme and accepts a public address', () => {
    expect(containsKnownSecretMaterial('redis://u:p@h/')).toBe(true);
    expect(containsKnownSecretMaterial('https://u:p@h/')).toBe(true);
    expect(containsKnownSecretMaterial('redis://h/')).toBe(false);
  });

  it('redactForLog deep-redacts objects', () => {
    const out = redactForLog({
      uri: 'redis://u:p@h/db',
      nested: { password: 'x', list: ['token=abc', 'ok'] },
    }) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain('hunter');
    expect(JSON.stringify(out)).not.toContain('u:p@');
    expect((out.nested as Record<string, unknown>).password).toBe('<redacted>');
  });

  it('detects persistable credentials without rejecting ordinary labels in text', () => {
    expect(containsKnownSecretMaterial({ source: 'const uri = "redis://user:pass@host/db"' })).toBe(true);
    expect(containsKnownSecretMaterial({ source: 'const token = "secret-value"' })).toBe(true);
    expect(containsKnownSecretMaterial({ filter: '{ token: "hashed-value" }' })).toBe(false);
  });
});
