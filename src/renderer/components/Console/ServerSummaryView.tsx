import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { SERVER_LABELS, type ServerSummary } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { formatByteSize, formatNumber } from '../../format-number.js';
import { useConnectionStore } from '../../stores/connections.js';
import type { LiveTab } from '../../stores/workspace.js';

export function formatUptime(seconds: number) {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds % 86_400 / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return days ? `${formatNumber(days)} d ${hours} h` : hours ? `${hours} h ${minutes} min` : minutes ? `${minutes} min` : `${seconds} s`;
}

const missing = <span className="value-cell-muted">Not available</span>;
const when = <T,>(value: T | null, show: (value: T) => ReactNode) => value === null ? missing : show(value);

export function ServerSummaryView({ tab }: { tab: LiveTab }) {
  const id = tab.connectionId ?? '';
  const profile = useConnectionStore((state) => state.profiles.find((item) => item.id === id));
  const live = useConnectionStore((state) => state.states[id]);
  const connectedAt = live?.status === 'connected' ? live.connectedAt : undefined;
  const type = live?.status === 'connected' ? live.server.serverType : profile?.serverType;
  const [summary, setSummary] = useState<ServerSummary>();
  const [readAt, setReadAt] = useState<Date>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef<object | null>(null);

  const refresh = useCallback(() => {
    const current = {};
    request.current = current;
    setLoading(true);
    setError('');
    void window.cacheg.connections.summary(id).then((next) => {
      if (request.current !== current) return;
      setSummary(next);
      setReadAt(new Date());
    }, (caught: unknown) => { if (request.current === current) setError(errorMessage(caught)); })
      .finally(() => { if (request.current === current) setLoading(false); });
  }, [id]);
  useEffect(() => {
    if (connectedAt !== undefined) refresh();
    return () => { request.current = null; setLoading(false); };
  }, [connectedAt, refresh]);

  if (!profile || !type) return <div className="server-summary"><p className="keys-write-note">This connection no longer exists.</p></div>;
  const redis = type === 'redis' || type === 'valkey';
  const rows: [string, ReactNode][] = !summary ? [] : [
    ['Version', when(summary.version, (value) => value)],
    ...(redis ? [['Mode', when(summary.mode, (value) => value)] as [string, ReactNode]] : []),
    ...(type === 'hazelcast' ? [['Members', when(summary.members, formatNumber)] as [string, ReactNode]] : [
      ['Uptime', when(summary.uptimeSeconds, formatUptime)],
      ['Memory used', when(summary.memoryBytes, formatByteSize)],
      ['Memory limit', when(summary.memoryLimitBytes, (value) => value || !redis ? formatByteSize(value) : 'No limit')],
      ['Clients', when(summary.clients, formatNumber)],
      ...(redis ? [] : [['Items', when(summary.items, formatNumber)], ['Evictions', when(summary.evictions, formatNumber)]]),
      ['Hit rate', when(summary.hitRate, (value) => `${formatNumber(Math.round(value * 1000) / 10)}%`)],
    ] as [string, ReactNode][]),
  ];

  return <div className="server-summary" role="region" aria-label="Server summary">
    <header className="console-header">
      <strong>{profile.name}</strong>
      <span>{SERVER_LABELS[type]}</span>
      <span className="console-spacer" />
      {readAt && <span className="keys-write-note">Read at {readAt.toLocaleTimeString()}</span>}
      <button className="btn" type="button" disabled={loading || connectedAt === undefined} onClick={refresh}>{loading ? 'Reading…' : 'Refresh'}</button>
    </header>
    {connectedAt === undefined && <p className="keys-write-note" role="status">Not connected.{summary ? ' These are the last values read.' : ''}</p>}
    {error && <p className="error-banner" role="alert">{error}</p>}
    {summary && <>
      <dl className="summary-grid">{rows.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
      {redis && <SizeTable title="Keys per database" empty="No database holds keys."
        rows={summary.databases?.map(({ database, keys }) => [`DB ${database}`, keys])} />}
      {type === 'hazelcast' && <SizeTable title="Entries per map" empty="No maps found."
        rows={summary.maps?.map(({ name, size }) => [name, size])}
        note={summary.mapsLimited ? `Only the first ${summary.mapLimit} maps are read.` : undefined} />}
    </>}
  </div>;
}

function SizeTable({ title, rows, empty, note }: { title: string; rows?: [string, number | null][]; empty: string; note?: string }) {
  return <section>
    <h3>{title}</h3>
    {!rows ? missing : !rows.length ? <p className="keys-write-note">{empty}</p> : <table className="summary-table" aria-label={title}><tbody>
      {rows.map(([name, size]) => <tr key={name}><th scope="row">{name}</th><td data-value-kind="number">{when(size, formatNumber)}</td></tr>)}
    </tbody></table>}
    {note && <p className="keys-write-note">{note}</p>}
  </section>;
}
