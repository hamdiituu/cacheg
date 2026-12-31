import { expect, it } from 'vitest';
import { addConfirmation, matchingCommands, removeConfirmation } from '../../../src/renderer/components/Settings/confirmation-list.js';

const lists = { commands: ['CONFIG GET', 'CONFIG SET', 'DEL', 'GET', 'SET'], defaults: ['CONFIG SET', 'DEL'] };
const add = (text: string, current = lists.defaults) => addConfirmation(text, current, lists);

it('adds a known command in its own spelling, subcommands included', () => {
  expect(add(' set ')).toEqual({ name: 'SET', list: ['CONFIG SET', 'DEL', 'SET'] });
  expect(add('config   get')).toEqual({ name: 'CONFIG GET', list: ['CONFIG GET', 'CONFIG SET', 'DEL'] });
});

it('explains what it cannot add', () => {
  expect(add('')).toEqual({ message: 'Enter a command name.' });
  expect(add('del')).toEqual({ message: 'DEL is already on the list.' });
  expect(add('config')).toEqual({ message: 'Add the subcommand too, such as CONFIG GET.' });
  expect(add('get key')).toEqual({ message: 'Enter only the command name: GET.' });
  expect(add('MONITOR')).toEqual({ message: 'The console does not run MONITOR, so it cannot be added.' });
});

it('stores the default list as null and keeps an empty list', () => {
  expect(removeConfirmation('DEL', lists.defaults, lists.defaults)).toEqual(['CONFIG SET']);
  expect(add('DEL', ['CONFIG SET'])).toEqual({ name: 'DEL', list: null });
  expect(removeConfirmation('DEL', ['DEL'], lists.defaults)).toEqual([]);
});

it('completes only commands that are not listed yet', () => {
  expect(matchingCommands('config ', lists.defaults, lists.commands)).toEqual(['CONFIG GET']);
  expect(matchingCommands('', [], lists.commands)).toEqual([]);
});
