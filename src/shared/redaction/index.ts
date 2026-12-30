/** Keep credentials out of renderer error messages and local snapshots. */
const USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s?#"'\x60]*@([^/\s?#@"'\x60]+)/gi;
const ASSIGNMENT = /\b(password|passwd|pwd|secret|token|aws_session_token)\s*=\s*([^\s,;&]+)/gi;
const SECRET_KEY = /password|secret|token|credential|passphrase/i;
const MASK = '<redacted>';

export function redactText(text: string): string {
  return text.replace(USERINFO, '$1<redacted>@$2').replace(ASSIGNMENT, '$1=<redacted>');
}

export function containsKnownSecretMaterial(value: unknown): boolean {
  if (typeof value === 'string') {
    return [...value.matchAll(USERINFO)].some((match) => !match[0].includes('://<redacted>@'))
      || [...value.matchAll(ASSIGNMENT)].some((match) => match[2] !== MASK);
  }
  if (Array.isArray(value)) return value.some(containsKnownSecretMaterial);
  if (value && typeof value === 'object') return Object.values(value).some(containsKnownSecretMaterial);
  return false;
}

export function redactForLog(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactForLog);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, SECRET_KEY.test(key) ? MASK : redactForLog(item),
    ]));
  }
  return value;
}
