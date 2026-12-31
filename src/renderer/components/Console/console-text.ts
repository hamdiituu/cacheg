import type { ConsoleReply } from '../../../shared/domain/index.js';
import { decodeValueBytes, hexValue } from '../Keys/value-table.js';
import { textCellKind, type CellKind } from '../Keys/value-kinds.js';

export type ReplyPart = { text: string; kind: CellKind | 'error' };
export type ReplyLine = { depth: number; label: string; field?: ReplyPart; value?: ReplyPart };

function scalar(reply: ConsoleReply): ReplyPart | undefined {
  switch (reply.kind) {
    case 'nil': return { text: '(nil)', kind: 'null' };
    case 'text': return { text: reply.value, kind: textCellKind(reply.value) };
    case 'binary': return { text: hexValue(decodeValueBytes(reply.value).bytes), kind: 'binary' };
    case 'number': return { text: reply.value, kind: 'number' };
    case 'boolean': return { text: String(reply.value), kind: 'boolean' };
    case 'error': return { text: `(error) ${reply.value}`, kind: 'error' };
    default: return undefined;
  }
}

const entriesOf = (reply: ConsoleReply) => reply.kind === 'array' || reply.kind === 'set' || reply.kind === 'map' ? reply.value : undefined;

/** One line per scalar, so a nested reply reads top to bottom and draws in slices. */
export function replyLines(reply: ConsoleReply): ReplyLine[] {
  const lines: ReplyLine[] = [];
  const add = (item: ConsoleReply, depth: number, label: string, field?: ReplyPart) => {
    const value = scalar(item);
    const entries = entriesOf(item);
    if (value || !entries) {
      lines.push({ depth, label, field, value });
      return;
    }
    const name = item.kind === 'map' ? 'map' : item.kind === 'set' ? 'set' : 'array';
    lines.push({ depth, label, field, value: { text: entries.length ? `(${name}, ${entries.length})` : `(empty ${name})`, kind: 'muted' } });
    if (item.kind === 'map') {
      for (const [key, child] of item.value) {
        const title = scalar(key);
        if (title) add(child, depth + 1, '', title.kind === 'text' ? { ...title, kind: 'field' } : title);
        else {
          add(key, depth + 1, 'key');
          add(child, depth + 1, 'value');
        }
      }
    } else if (item.kind === 'array' || item.kind === 'set') {
      item.value.forEach((child, index) => add(child, depth + 1, item.kind === 'set' ? '–' : `${index + 1})`));
    }
  };
  add(reply, 0, '');
  return lines;
}

export const linesText = (lines: ReplyLine[]) => lines.map(({ depth, label, field, value }) =>
  '  '.repeat(depth) + [label, field && `${field.text}:`, value?.text].filter(Boolean).join(' ')).join('\n');

/** The commands to run: every selected line, or the line that holds the caret. */
export function commandsAt(source: string, start: number, end: number): string[] {
  const text = start === end
    ? source.slice(source.lastIndexOf('\n', start - 1) + 1, (source.indexOf('\n', end) + 1 || source.length + 1) - 1)
    : source.slice(start, end);
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** The command name being typed at the caret, before its first space. */
export function commandWord(source: string, caret: number) {
  const start = source.lastIndexOf('\n', caret - 1) + 1;
  const word = source.slice(start, caret);
  const next = source[caret];
  return /^[A-Za-z_.]+$/.test(word) && (next === undefined || /\s/.test(next)) ? { start, word } : undefined;
}

export const HISTORY_LIMIT = 200;
export function addHistory(history: string[], line: string) {
  return history.at(-1) === line ? history : [...history, line].slice(-HISTORY_LIMIT);
}

/** A line that may carry a password is shown by its first word alone. */
export const shownCommand = (line: string, remember: boolean) => remember ? line : `${/^[A-Za-z_.]{1,32}/.exec(line)?.[0] ?? ''} …`.trim();
