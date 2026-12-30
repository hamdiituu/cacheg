import type { ConnectionFields, ConnectionProfile, ProfileInput } from '../../../shared/domain/index.js';

export const DEFAULT_PROFILE: ConnectionFields = {
  name: '', host: 'localhost', port: 6379, username: '', tls: false,
  readOnly: false, color: null, groupId: null,
};

export function profileFields(profile?: ConnectionProfile): ConnectionFields {
  if (!profile) return { ...DEFAULT_PROFILE };
  const { name, host, port, username, tls, readOnly, color, groupId } = profile;
  return { name, host, port, username, tls, readOnly, color, groupId };
}

export function profileInput(fields: ConnectionFields, password: string, clear: boolean): ProfileInput {
  const host = fields.host.trim();
  const name = fields.name.trim();
  if (!name || !host) throw new Error('Enter a name and host.');
  if (!Number.isInteger(fields.port) || fields.port < 1 || fields.port > 65535) {
    throw new Error('Enter a port between 1 and 65535.');
  }
  if (!/^[a-zA-Z0-9._:\[\]%-]+$/.test(host)) throw new Error('Enter a hostname or IP address.');
  return {
    ...fields, name, host, username: fields.username.trim(),
    secret: password ? { action: 'replace', password } : { action: clear ? 'clear' : 'keep' },
  };
}

export function profileAddress(profile: ConnectionFields): string {
  const host = profile.host.includes(':') && !profile.host.startsWith('[') ? `[${profile.host}]` : profile.host;
  return `${host}:${profile.port}`;
}
