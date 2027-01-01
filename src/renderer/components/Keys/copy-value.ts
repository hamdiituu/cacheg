import type { KeyScope, SingleValue } from '../../../shared/domain/index.js';
import type { CopyAction } from '../Common/CopyButton.js';
import type { KeyEntry } from './key-names.js';
import { parseValueJson } from './value-json.js';
import { bytesHex, decodeValueBytes, singleText } from './value-bytes.js';

export function keyCopy(entry: KeyEntry, scope: KeyScope): CopyAction {
  // Hazelcast names are serialized. A decoded name is what the reader sees and can use elsewhere.
  const { label } = entry;
  if (label !== undefined) return { label: 'Copy key name', read: () => label };
  return {
    label: scope.kind === 'hazelcast' ? 'Copy key name as hex' : 'Copy key name (hex for binary)',
    read: () => {
      const { bytes, text } = decodeValueBytes(btoa(entry.binary));
      return scope.kind === 'hazelcast' ? bytesHex(bytes) : (text ?? bytesHex(bytes));
    },
  };
}

export function copyJsonText(text: string): string {
  if (!/^\s*"/.test(text)) return text;
  const node = parseValueJson(text);
  return node?.kind === 'scalar' ? JSON.parse(text) as string : text;
}

export function singleCopy(value: SingleValue, text: string | undefined): CopyAction | undefined {
  if (value.truncated) return;
  return { label: text === undefined ? 'Copy value as hex' : 'Copy value',
    read: () => {
      const exact = singleText(value);
      return exact === undefined ? bytesHex(decodeValueBytes(value.bytes).bytes) : copyJsonText(exact);
    } };
}
