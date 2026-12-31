export interface ConfirmationChange { list?: string[] | null; name?: string; message?: string }

const same = (a: string[], b: string[]) => a.length === b.length && a.every((name, index) => name === b[index]);
/** The defaults are stored as null, so later versions can extend them. */
const stored = (list: string[], defaults: string[]) => {
  const sorted = [...list].sort();
  return same(sorted, [...defaults].sort()) ? null : sorted;
};

export function addConfirmation(input: string, current: string[], { commands, defaults }: { commands: string[]; defaults: string[] }): ConfirmationChange {
  const typed = input.trim().replace(/\s+/g, ' ');
  if (!typed) return { message: 'Enter a command name.' };
  const find = (value: string) => commands.find((name) => name.toLowerCase() === value.toLowerCase());
  const name = find(typed);
  if (name) {
    return current.includes(name) ? { message: `${name} is already on the list.` } : { name, list: stored([...current, name], defaults) };
  }
  const first = typed.split(' ')[0]!;
  const family = commands.find((entry) => entry.toLowerCase().startsWith(`${first.toLowerCase()} `));
  if (family && !find(first)) return { message: `Add the subcommand too, such as ${family}.` };
  if (find(first)) return { message: `Enter only the command name: ${find(first)}.` };
  return { message: `The console does not run ${first.slice(0, 40)}, so it cannot be added.` };
}

export const removeConfirmation = (name: string, current: string[], defaults: string[]) =>
  stored(current.filter((entry) => entry !== name), defaults);

export const matchingCommands = (input: string, current: string[], commands: string[]) => {
  const typed = input.trimStart().replace(/\s+/g, ' ').toLowerCase();
  return typed ? commands.filter((name) => name.toLowerCase().startsWith(typed) && !current.includes(name)).slice(0, 8) : [];
};
