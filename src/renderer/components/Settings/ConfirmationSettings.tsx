import { useEffect, useId, useRef, useState } from 'react';
import type { ConfirmationKind, ConsoleCommands } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { addConfirmation, matchingCommands, removeConfirmation } from './confirmation-list.js';

const SECTION_ID = 'ask-before-running';

export function openConfirmationSettings() {
  useWorkspaceStore.getState().openView('settings');
  requestAnimationFrame(() => {
    const section = document.getElementById(SECTION_ID);
    section?.scrollIntoView();
    section?.focus({ preventScroll: true });
  });
}

export function ConfirmationSettings() {
  const [lists, setLists] = useState<ConsoleCommands>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void window.cacheg.console.commands().then((next) => { if (active) setLists(next); },
      (caught: unknown) => { if (active) setError(errorMessage(caught)); });
    return () => { active = false; };
  }, []);
  return <section className="settings-card" id={SECTION_ID} tabIndex={-1} aria-label="Ask before running">
    <header>
      <h2>Ask before running</h2>
      <p>The console asks for a confirmation before it runs these commands. Commands that change data stay blocked on read-only connections, whatever is listed here.</p>
    </header>
    <div className="settings-card-body">
      {error && <p className="error-banner" role="alert">{error}</p>}
      {lists && <>
        <CommandList kind="redis" title="Redis and Valkey" example="DEL or CONFIG SET" lists={lists} />
        <CommandList kind="memcached" title="Memcached" example="delete or flush_all" lists={lists} />
      </>}
    </div>
  </section>;
}

function CommandList({ kind, title, example, lists }: { kind: ConfirmationKind; title: string; example: string; lists: ConsoleCommands }) {
  const { commands, defaults } = lists[kind];
  const saved = useSettingsStore((state) => state.settings.confirmations[kind]);
  const save = useSettingsStore((state) => state.setConfirmations);
  const current = saved ?? defaults;
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState(-1);
  const [message, setMessage] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const matches = open ? matchingCommands(text, current, commands) : [];
  const chosen = matches[choice];

  function add(name: string) {
    const change = addConfirmation(name, current, lists[kind]);
    setMessage(change.message ?? `${change.name} now asks first.`);
    setOpen(false);
    setChoice(-1);
    if (change.list === undefined) return;
    setText('');
    void save({ [kind]: change.list });
  }

  return <div className="confirm-list" role="group" aria-label={title}>
    <div className="confirm-list-head">
      <h3>{title}</h3>
      <button type="button" className="btn btn-quiet" disabled={saved === null} onClick={() => {
        setMessage('The default list is back.');
        void save({ [kind]: null });
      }}>Reset to defaults</button>
    </div>
    {current.length ? <ul className="confirm-chips" aria-label={`${title} commands that ask first`}>
      {current.map((name) => <li key={name}>
        <span>{name}</span>
        <button type="button" aria-label={`Remove ${name}`} title={`Run ${name} without asking`} onClick={() => {
          setMessage(`${name} now runs without asking.`);
          void save({ [kind]: removeConfirmation(name, current, defaults) });
          input.current?.focus();
        }}>×</button>
      </li>)}
    </ul> : <p>No command asks first.</p>}
    <form className="confirm-add" onSubmit={(event) => { event.preventDefault(); add(chosen ?? text); }}>
      <div>
        <input ref={input} className="form-input" aria-label={`Add a ${title} command`} placeholder={`Add a command, such as ${example}`}
          value={text} maxLength={64} spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off"
          role="combobox" aria-expanded={matches.length > 0} aria-controls={id} aria-autocomplete="list"
          aria-activedescendant={chosen ? `${id}-${choice}` : undefined}
          onChange={(event) => { setText(event.target.value); setOpen(true); setChoice(-1); setMessage(''); }}
          onBlur={() => setOpen(false)}
          onKeyDown={(event) => {
            if (!matches.length) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setChoice(event.key === 'ArrowDown' ? (choice + 1) % matches.length : (choice <= 0 ? matches.length : choice) - 1);
            } else if (event.key === 'Tab' && !event.shiftKey) {
              event.preventDefault();
              setText(chosen ?? matches[0]!);
              setOpen(false);
              setChoice(-1);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              setOpen(false);
            }
          }} />
        {matches.length > 0 && <ul className="confirm-matches" role="listbox" id={id} aria-label="Matching commands">
          {matches.map((name, index) => <li key={name} id={`${id}-${index}`} role="option" aria-selected={index === choice}
            onPointerDown={(event) => { event.preventDefault(); add(name); }}>{name}</li>)}
        </ul>}
      </div>
      <button type="submit" className="btn">Add</button>
    </form>
    <p className="confirm-message" role="status">{message}</p>
  </div>;
}
