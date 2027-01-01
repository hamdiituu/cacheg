import type { SingleValue } from '../../../shared/domain/index.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const hexByte = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

export function decodeValueBytes(encoded: string) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  let text: string | undefined;
  try {
    const decoded = decoder.decode(bytes);
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(decoded)) text = decoded;
  } catch { /* Binary values use Hex. */ }
  return { bytes, text };
}

export function hexValue(bytes: Uint8Array) {
  const lines = [];
  for (let start = 0; start < bytes.length; start += 16) {
    let line = start.toString(16).padStart(8, '0');
    for (let index = start; index < Math.min(start + 16, bytes.length); index++) line += ` ${hexByte[bytes[index]!]}`;
    lines.push(line);
  }
  return lines.join('\n');
}

export function singleText(value: SingleValue) {
  if (value.rawOnly) return undefined;
  return value.decoded ?? decodeValueBytes(value.bytes).text;
}

export function bytesHex(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += 4096) {
    parts.push(Array.from(bytes.subarray(start, start + 4096), (byte) => hexByte[byte]).join(' '));
  }
  return parts.join(' ');
}

