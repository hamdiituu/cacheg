import { DEFAULT_PORTS, SERVER_LABELS, supportsPassword, type ConnectionFields, type ConnectionProfile, type ProfileInput, type ServerType } from '../../../shared/domain/index.js';

export const DEFAULT_PROFILE: ConnectionFields = {
  name: '', serverType: 'redis', host: 'localhost', port: DEFAULT_PORTS.redis, username: '', tls: false,
  caFile: null, tlsInsecure: false, database: 0, clusterName: '',
  readOnly: false, color: null, groupId: null,
};

export function profileFields(profile?: ConnectionProfile): ConnectionFields {
  if (!profile) return { ...DEFAULT_PROFILE };
  const { name, serverType, host, port, username, tls, caFile, tlsInsecure, database, clusterName, readOnly, color, groupId } = profile;
  return { name, serverType, host, port, username, tls, caFile, tlsInsecure, database, clusterName, readOnly, color, groupId };
}

export function switchServerType(fields: ConnectionFields, serverType: ServerType, portEdited: boolean): ConnectionFields {
  const redisFamily = supportsPassword(serverType);
  return {
    ...fields, serverType, port: portEdited ? fields.port : DEFAULT_PORTS[serverType],
    username: redisFamily ? fields.username : '', database: redisFamily ? fields.database : 0,
    tls: redisFamily && fields.tls, caFile: redisFamily ? fields.caFile : null, tlsInsecure: redisFamily && fields.tlsInsecure,
    clusterName: serverType === 'hazelcast' ? 'dev' : '',
  };
}

export function profileInput(fields: ConnectionFields, password: string, clear: boolean): ProfileInput {
  const host = fields.host.trim();
  const name = fields.name.trim();
  if (!name || !host) throw new Error('Enter a name and host.');
  if (!Number.isInteger(fields.port) || fields.port < 1 || fields.port > 65535) {
    throw new Error('Enter a port between 1 and 65535.');
  }
  if (!/^[a-zA-Z0-9._:\[\]%-]+$/.test(host)) throw new Error('Enter a hostname or IP address.');
  const draft = switchServerType(fields, fields.serverType, true);
  draft.clusterName = fields.serverType === 'hazelcast' ? fields.clusterName.trim() : '';
  if (fields.serverType === 'hazelcast' && !draft.clusterName) throw new Error('Enter the Hazelcast cluster name.');
  if (!Number.isInteger(draft.database) || draft.database < 0 || draft.database > 2_147_483_647) {
    throw new Error('Enter a database number between 0 and 2147483647.');
  }
  const hasPassword = supportsPassword(fields.serverType);
  return {
    ...draft, name, host, username: draft.username.trim(),
    caFile: draft.tls ? draft.caFile?.trim() || null : null,
    tlsInsecure: draft.tls && draft.tlsInsecure,
    secret: password && hasPassword ? { action: 'replace', password } : { action: clear || !hasPassword ? 'clear' : 'keep' },
  };
}

export function profileAddress(profile: ConnectionFields): string {
  const host = profile.host.includes(':') && !profile.host.startsWith('[') ? `[${profile.host}]` : profile.host;
  return `${host}:${profile.port}`;
}

export function profileEndpoint(profile: ConnectionFields): string {
  return `${SERVER_LABELS[profile.serverType]} · ${profileAddress(profile)}`;
}
