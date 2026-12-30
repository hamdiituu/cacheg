export interface ConnectionGroup {
  id: string;
  name: string;
  collapsed: boolean;
  sortOrder: number;
  createdAt: number;
}

export interface ConnectionFields {
  name: string;
  groupId: string | null;
  color: string | null;
  host: string;
  port: number;
  username: string;
  tls: boolean;
  readOnly: boolean;
}

export interface ConnectionProfile extends ConnectionFields {
  id: string;
  hasSecret: boolean;
  createdAt: number;
  updatedAt: number;
}

export type PasswordChange = { action: 'keep' | 'clear' } | { action: 'replace'; password: string };
export type ProfileInput = ConnectionFields & { secret: PasswordChange };
