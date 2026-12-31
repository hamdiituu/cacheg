import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ConnectionProfile, ConsoleOutput, ConsoleReply, ConsoleSuggestion } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { formatNumber } from '../../format-number.js';
import { useConnectionStore } from '../../stores/connections.js';
import { consoleTitle, useWorkspaceStore, type LiveTab } from '../../stores/workspace.js';
import { openConfirmationSettings } from '../Settings/ConfirmationSettings.js';
import { ConfirmKeyWrite } from '../Keys/ValueEditor.js';
import { addHistory, commandsAt, commandWord, linesText, replyLines, shownCommand } from './console-text.js';

type Entry = { key: number; command: string; database: number | null; reply?: ConsoleReply; problem?: string; note?: string; pending?: boolean; asking?: boolean };
type Question = { command: string; connection: string; answer(confirmed: boolean): void };
type Live = { sessionId: string; sequence: number; stopped: boolean };

const entryLimit = 50;
const lineStep = 200;
const textStep = 4000;

function ReplyText({ text, kind }: { text: string; kind: string }) {
  const [full, setFull] = useState(false);
  const cut = !full && text.length > textStep;
  return <span data-value-kind={kind === 'error' ? undefined : kind} className={kind === 'error' ? 'console-error' : undefined}>
    {text === '' ? <span className="value-cell-muted">Empty</span> : cut ? `${text.slice(0, textStep)}…` : text}
    {cut && <button className="btn" type="button" onClick={() => setFull(true)}>Show all {formatNumber(text.length)} characters</button>}
  </span>;
}

function ReplyView({ reply }: { reply: ConsoleReply }) {
  const [lines] = useState(() => replyLines(reply));
  const [shown, setShown] = useState(lineStep);
  const [copied, setCopied] = useState('');
  return <div className="console-reply">
    <div className="console-lines" role="group" aria-label="Reply">
      {lines.slice(0, shown).map((line, index) => <div key={index} className="console-line" style={{ paddingLeft: line.depth * 18 }}>
        {line.label && <span className="console-label">{line.label} </span>}
        {line.field && <><ReplyText {...line.field} />: </>}
        {line.value && <ReplyText {...line.value} />}
      </div>)}
    </div>
    <div className="keys-value-actions">
      {lines.length > shown && <button className="btn" type="button" onClick={() => setShown(shown + lineStep * 5)}>
        Show more · {formatNumber(lines.length - shown)} lines left</button>}
      <button className="btn btn-quiet" type="button" onClick={() => void navigator.clipboard.writeText(linesText(lines))
        .then(() => setCopied('Copied'), () => setCopied('Copy failed'))}>Copy reply</button>
      <span role="status">{copied}</span>
    </div>
  </div>;
}

export function ConsoleView({ tab }: { tab: LiveTab }) {
  const profile = useConnectionStore((state) => state.profiles.find((item) => item.id === tab.connectionId));
  if (!profile) return <div className="server-summary"><p className="keys-write-note">This connection no longer exists.</p></div>;
  return <Console key={profile.id} profile={profile} tab={tab} />;
}

/** Keep the tab and the sidebar on the database that SELECT chose. A name the user gave stays. */
function followDatabase(id: string, database: number) {
  const { tabs, updateTab } = useWorkspaceStore.getState();
  const tab = tabs.find((item) => item.id === id);
  if (tab?.keyScope?.kind !== 'redis' || tab.keyScope.database === database) return;
  updateTab(id, { keyScope: { kind: 'redis', database },
    ...(tab.title === consoleTitle(tab.keyScope) ? { title: consoleTitle({ kind: 'redis', database }) } : {}) });
}

function Console({ profile, tab }: { profile: ConnectionProfile; tab: LiveTab }) {
  const { id, readOnly } = profile;
  const live = useConnectionStore((state) => state.states[id]);
  const connectedAt = live?.status === 'connected' ? live.connectedAt : undefined;
  const memcached = profile.serverType === 'memcached';
  const [database, setDatabase] = useState(tab.keyScope?.kind === 'redis' ? tab.keyScope.database : 0);
  const databaseNow = useRef(database);
  const [source, setSource] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [running, setRunning] = useState(false);
  const [ready, setReady] = useState(false);
  const [openError, setOpenError] = useState('');
  const [question, setQuestion] = useState<Question>();
  const [catalog, setCatalog] = useState<ConsoleSuggestion[]>([]);
  const [caret, setCaret] = useState(0);
  const [choice, setChoice] = useState(0);
  const [dismissed, setDismissed] = useState(true);
  const session = useRef<Live | null>(null);
  const history = useRef<{ lines: string[]; at: number }>({ lines: [], at: 0 });
  const nextKey = useRef(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const caretAfter = useRef<number | null>(null);
  const output = useRef<HTMLDivElement>(null);
  const listId = useId();

  // Switching the profile to read-only ends the session in Rust, so open a new one.
  useEffect(() => {
    if (connectedAt === undefined) return;
    const current: Live = { sessionId: crypto.randomUUID(), sequence: 0, stopped: false };
    const opened = window.cacheg.console.open(id, current.sessionId, databaseNow.current);
    let active = true;
    void opened.then(() => {
      if (!active) return;
      session.current = current;
      setOpenError('');
      setReady(true);
    }, (error: unknown) => { if (active) setOpenError(errorMessage(error)); });
    void window.cacheg.console.catalog(id).then((items) => { if (active) setCatalog(items); }, () => {});
    return () => {
      active = false;
      current.stopped = true;
      if (session.current === current) session.current = null;
      setReady(false);
      setQuestion((open) => { open?.answer(false); return undefined; });
      void opened.then(() => window.cacheg.console.close(id, current.sessionId)).catch(() => {});
    };
  }, [id, connectedAt, readOnly]);

  useLayoutEffect(() => {
    if (caretAfter.current === null) return;
    input.current!.setSelectionRange(caretAfter.current, caretAfter.current);
    caretAfter.current = null;
  }, [source]);
  useLayoutEffect(() => { output.current?.scrollTo({ top: output.current.scrollHeight }); }, [entries]);

  const word = !dismissed && catalog.length ? commandWord(source, caret) : undefined;
  const matches = word ? catalog.filter(({ name }) => name.toLowerCase().startsWith(word.word.toLowerCase())
    && name.length > word.word.length).slice(0, 8) : [];
  const chosen = matches[Math.min(choice, matches.length - 1)];

  function replace(text: string, at = text.length) {
    caretAfter.current = at;
    setSource(text);
    setCaret(at);
    setDismissed(true);
    input.current?.focus();
  }

  function complete(name: string) {
    if (!word) return;
    const rest = source.slice(word.start + word.word.length);
    replace(`${source.slice(0, word.start)}${name}${rest.startsWith(' ') ? '' : ' '}${rest}`, word.start + name.length + 1);
  }

  const update = (key: number, change: Partial<Entry>) =>
    setEntries((previous) => previous.map((entry) => entry.key === key ? { ...entry, ...change } : entry));

  async function send(current: Live, line: string, confirmation?: string): Promise<ConsoleOutput> {
    try {
      return await window.cacheg.console.run(id, current.sessionId, ++current.sequence, line, confirmation);
    } catch (error) {
      return { status: 'failure', database: memcached ? null : databaseNow.current, message: errorMessage(error), remember: false };
    }
  }

  async function run() {
    const current = session.current;
    const element = input.current!;
    const commands = commandsAt(source, element.selectionStart, element.selectionEnd);
    if (!current || running || !commands.length) return;
    setRunning(true);
    setDismissed(true);
    current.stopped = false;
    let done = 0;
    let failed = false;
    for (const line of commands) {
      const key = nextKey.current++;
      const shown = memcached ? null : databaseNow.current;
      // The full line appears once Rust has said that it carries no password.
      setEntries((previous) => [...previous, { key, command: shownCommand(line, false), database: shown, pending: true }].slice(-entryLimit));
      let result = await send(current, line);
      if (result.status === 'confirmation' && !current.stopped) {
        const { token, command, connection } = result;
        update(key, { asking: true });
        const confirmed = await new Promise<boolean>((resolve) => setQuestion({ command, connection, answer: resolve }));
        setQuestion(undefined);
        update(key, { asking: false });
        if (confirmed && !current.stopped) result = await send(current, line, token);
      }
      done++;
      if (result.status === 'confirmation') {
        update(key, { command: result.command, pending: false, note: 'Cancelled. Nothing was sent.' });
        failed = true;
      } else {
        if (result.database !== null) {
          databaseNow.current = result.database;
          setDatabase(result.database);
          followDatabase(tab.id, result.database);
        }
        if (result.remember) history.current.lines = addHistory(history.current.lines, line);
        update(key, { command: shownCommand(line, result.remember), pending: false,
          ...(result.status === 'reply' ? { reply: result.reply } : { problem: result.message }) });
        failed = result.status === 'failure' || result.failed;
      }
      if (failed || current.stopped) break;
    }
    const left = commands.length - done;
    if (left) {
      setEntries((previous) => previous.map((entry, index) => index === previous.length - 1
        ? { ...entry, note: `${entry.note ? `${entry.note} ` : ''}${formatNumber(left)} more ${left === 1 ? 'line was' : 'lines were'} not run.` } : entry));
    }
    history.current.at = history.current.lines.length;
    setRunning(false);
    if (!failed && !current.stopped && commands.length === 1 && element.value === source && !source.trim().includes('\n')) replace('');
  }

  function stop() {
    const current = session.current;
    if (!current) return;
    current.stopped = true;
    question?.answer(false);
    void window.cacheg.console.stop(id, current.sessionId, current.sequence).catch(() => {});
  }

  function recall(step: number) {
    const { lines, at } = history.current;
    const next = at + step;
    if (next < 0 || next > lines.length) return;
    history.current.at = next;
    replace(lines[next] ?? '');
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
    if (chosen && plain) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setChoice((matches.indexOf(chosen) + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        complete(chosen.name);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissed(true);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      void run();
    } else if (plain && !source.includes('\n') && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      recall(event.key === 'ArrowUp' ? -1 : 1);
    }
  }

  return <div className="console-view" role="region" aria-label="Console">
    <header className="console-header">
      <strong>Console</strong>
      <span>{profile.name}</span>
      {!memcached && <span data-testid="console-database">DB {database}</span>}
      {readOnly && <span className="console-read-only">Read-only</span>}
      <span className="console-spacer" />
      <button className="btn" type="button" disabled={!entries.length || running} onClick={() => setEntries([])}>Clear output</button>
    </header>
    <div className="console-output" ref={output} role="log" aria-label="Console output" tabIndex={0}>
      {!entries.length && <div className="keys-write-note">
        <p>Enter runs the current line, or every selected line in order until one fails. Shift+Enter adds a line. The up arrow recalls earlier commands.</p>
        <p>{memcached ? 'Write a value on the same line: set key flags expiry "value". CacheG adds the length.'
          : 'Use quotes as in redis-cli. "\\x00" stands for an exact byte. MULTI, WATCH, scripts and commands that take over the connection are off.'}</p>
      </div>}
      {entries.map((entry) => <article key={entry.key} className="console-entry" aria-busy={entry.pending}>
        <div className="console-command"><span className="console-label">{entry.database === null ? '›' : `${entry.database}›`}</span> {entry.command}</div>
        {entry.pending && <p className="keys-write-note" role="status">{entry.asking ? 'Waiting for your confirmation. Nothing has been sent.' : 'Running…'}</p>}
        {entry.reply && <ReplyView reply={entry.reply} />}
        {entry.problem && <p className="console-error" role="alert">{entry.problem}</p>}
        {entry.note && <p className="keys-write-note">{entry.note}</p>}
      </article>)}
    </div>
    {openError && <p className="error-banner" role="alert">{openError}</p>}
    {connectedAt === undefined && <p className="keys-write-note" role="status">Not connected. Connect to run commands.</p>}
    <form className="console-input" onSubmit={(event) => { event.preventDefault(); void run(); }}>
      {matches.length > 0 && <ul className="console-suggestions" role="listbox" id={listId} aria-label="Commands">
        {matches.map((item) => <li key={item.name} id={`${listId}-${item.name}`} role="option" aria-selected={item === chosen}
          onPointerDown={(event) => { event.preventDefault(); complete(item.name); }}>
          <strong>{item.name}</strong> <span>{item.description}</span></li>)}
      </ul>}
      <textarea ref={input} className="form-input" aria-label="Command" rows={3} maxLength={262_144} spellCheck={false} autoCapitalize="off" autoCorrect="off"
        value={source} aria-autocomplete="list" aria-controls={matches.length ? listId : undefined}
        aria-activedescendant={chosen ? `${listId}-${chosen.name}` : undefined}
        onKeyDown={onKeyDown} onBlur={() => setDismissed(true)} onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onChange={(event) => {
          setSource(event.target.value);
          setCaret(event.target.selectionStart);
          setDismissed(false);
          setChoice(0);
        }} />
      <div className="console-buttons">
        <button className="btn btn-primary" type="submit" onPointerDown={(event) => event.preventDefault()} disabled={!ready || running || !source.trim()}>Run</button>
        <button className="btn" type="button" disabled={!running} onClick={stop}>Stop</button>
      </div>
    </form>
    {question && <ConfirmKeyWrite title={`Run ${question.command}?`} confirm={`Run ${question.command}`}
      message={`${question.command} is on your list of commands that ask first. It runs once on ${question.connection}${memcached ? '' : `, DB ${database}`}.`}
      onCancel={() => question.answer(false)} onConfirm={() => question.answer(true)}>
      <button className="link-button" type="button" onClick={() => { question.answer(false); openConfirmationSettings(); }}>
        Choose which commands ask first</button>
    </ConfirmKeyWrite>}
  </div>;
}
