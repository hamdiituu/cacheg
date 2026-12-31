import { expect, it } from 'vitest';
import { addHistory, commandsAt, commandWord, HISTORY_LIMIT, linesText, replyLines, shownCommand } from '../../../src/renderer/components/Console/console-text.js';

it('takes the caret line or every selected line', () => {
  const source = 'GET a\n\nSET b "x y"\r\nPING';
  expect(commandsAt(source, 2, 2)).toEqual(['GET a']);
  expect(commandsAt(source, 6, 6)).toEqual([]);
  expect(commandsAt(source, source.length, source.length)).toEqual(['PING']);
  expect(commandsAt(source, 0, source.length)).toEqual(['GET a', 'SET b "x y"', 'PING']);
  expect(commandsAt('\nPING', 0, 0)).toEqual([]);
});

it('completes only the command name', () => {
  expect(commandWord('PING\nge', 7)).toEqual({ start: 5, word: 'ge' });
  expect(commandWord('GET ke', 6)).toBeUndefined();
  expect(commandWord('GET', 1)).toBeUndefined();
});

it('keeps nil, errors, binary and nesting apart', () => {
  const lines = replyLines({ kind: 'array', value: [
    { kind: 'nil' }, { kind: 'text', value: '(nil)' }, { kind: 'binary', value: 'AP8=' }, { kind: 'error', value: 'ERR no' },
    { kind: 'map', value: [[{ kind: 'text', value: 'k' }, { kind: 'set', value: [{ kind: 'number', value: '9007199254740993' }] }]] },
    { kind: 'array', value: [] },
  ] });
  expect(lines[1]!.value!.kind).toBe('null');
  expect(lines[2]!.value!.kind).not.toBe('null');
  expect(linesText(lines)).toBe(['(array, 6)', '  1) (nil)', '  2) (nil)', '  3) 00000000 00 ff', '  4) (error) ERR no',
    '  5) (map, 1)', '    k: (set, 1)', '      – 9007199254740993', '  6) (empty array)'].join('\n'));
});

it('bounds history and hides lines that may carry a password', () => {
  let history: string[] = [];
  for (let index = 0; index < HISTORY_LIMIT + 5; index++) history = addHistory(history, `GET ${index}`);
  expect(history).toHaveLength(HISTORY_LIMIT);
  expect(addHistory(history, history.at(-1)!)).toBe(history);
  expect(shownCommand('ACL SETUSER u >secret', false)).toBe('ACL …');
  expect(shownCommand('GET key', true)).toBe('GET key');
});
