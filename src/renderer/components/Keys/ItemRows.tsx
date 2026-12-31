import { KEY_WRITE_ITEMS, VALUE_ROW_BYTES, type EditableKind, type EncodedValue, type KeyWriteItem } from '../../../shared/domain/index.js';
import { formatNumber } from '../../format-number.js';
import { ValueInput } from './ValueInput.js';
import { checkValue, emptyValue, validScore, validStreamId } from './value-edit.js';

/** A list, hash, set or sorted set item, or one stream field. `entry` holds the ID on the first field of an entry. */
export type ItemRow = { key: number; member: EncodedValue; value: EncodedValue; score: string; entry?: string };

let nextKey = 0;
export const newItemRow = (kind: EditableKind, starts = true): ItemRow => ({
  key: nextKey++, member: emptyValue, value: emptyValue, score: '0', entry: kind === 'stream' && starts ? '' : undefined,
});

const uses = (kind: EditableKind) => ({ member: kind !== 'list', value: kind !== 'set' && kind !== 'zset' });
const memberLabel = (kind: EditableKind) => kind === 'hash' || kind === 'stream' ? 'Field' : 'Member';

export const itemRowsDirty = (rows: ItemRow[]) => rows.length > 1
  || rows.some((row) => row.member !== emptyValue || row.value !== emptyValue || row.score !== '0' || !!row.entry);

export function checkItemRows(kind: EditableKind, rows: ItemRow[]): string {
  const { member, value } = uses(kind);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const [index, row] of rows.entries()) {
    const problem = (member ? checkValue(row.member, VALUE_ROW_BYTES) : '')
      || (value ? checkValue(row.value, VALUE_ROW_BYTES) : '')
      || (kind === 'zset' && !validScore(row.score) ? 'Enter a valid sorted set score.' : '');
    if (problem) return rows.length === 1 ? problem : `Row ${index + 1}: ${problem}`;
    if (kind === 'hash' || kind === 'set' || kind === 'zset') {
      const name = JSON.stringify([row.member.format === 'hex', row.member.text]);
      if (seen.has(name)) return `Row ${index + 1}: Each ${memberLabel(kind).toLowerCase()} must be different.`;
      seen.add(name);
    }
    if (row.entry !== undefined) ids.push(row.entry.trim());
  }
  if (ids.some((id) => id && !validStreamId(id))) return 'Enter a stream ID such as 1767225600000-0, or leave it automatic.';
  if (ids.some(Boolean) && !ids.every(Boolean)) return 'Give every entry an ID, or leave all of them automatic.';
  return '';
}

export function itemsToWrite(kind: EditableKind, rows: ItemRow[]): KeyWriteItem[] {
  const { member, value } = uses(kind);
  return rows.map((row) => ({
    member: member ? row.member : undefined, value: value ? row.value : undefined,
    score: kind === 'zset' ? row.score : undefined,
    id: row.entry === undefined ? undefined : row.entry.trim() || '*',
  }));
}

export function ItemRows({ kind, rows, onChange, single, disabled }: {
  kind: EditableKind; rows: ItemRow[]; onChange(rows: ItemRow[]): void; single?: boolean; disabled?: boolean;
}) {
  const { member, value } = uses(kind);
  const stream = kind === 'stream';
  const full = rows.length >= KEY_WRITE_ITEMS;
  const set = (index: number, change: Partial<ItemRow>) =>
    onChange(rows.map((row, at) => at === index ? { ...row, ...change } : row));

  function insert(index: number, starts: boolean) {
    onChange([...rows.slice(0, index), newItemRow(kind, starts), ...rows.slice(index)]);
  }
  function remove(index: number) {
    const next = rows[index + 1];
    // The rest of a stream entry keeps its ID when its first field goes.
    const heir = rows[index]!.entry !== undefined && next && next.entry === undefined;
    onChange(rows.flatMap((row, at) => at === index ? [] : [heir && at === index + 1 ? { ...row, entry: rows[index]!.entry } : row]));
  }

  // Labels stay unique for people who hear the form instead of seeing it.
  const suffix = (index: number) => index ? ` ${index + 1}` : '';
  let entries = 0;
  return <div className="keys-item-rows">
    {rows.map((row, index) => {
      if (row.entry !== undefined) entries++;
      const last = index === rows.length - 1 || rows[index + 1]!.entry !== undefined;
      return <div key={row.key} className="keys-item-group" data-entry={row.entry !== undefined}>
        {row.entry !== undefined && <div className="keys-value-actions">
          {!single && <strong>Entry {entries}</strong>}
          <label className="form-field">Entry ID{entries > 1 ? ` ${entries}` : ''}
            <input className="form-input" value={row.entry} maxLength={41} placeholder="Automatic"
              onChange={(event) => set(index, { entry: event.target.value })} /></label>
        </div>}
        <div className="keys-item-row" data-kind={kind}>
          {member && <div className="keys-item-cell"><ValueInput label={memberLabel(kind) + suffix(index)} value={row.member} disabled={disabled}
            onChange={(next) => set(index, { member: next })} /></div>}
          {value && <div className="keys-item-cell"><ValueInput label={(kind === 'list' ? 'List item' : 'Value') + suffix(index)} value={row.value} disabled={disabled}
            onChange={(next) => set(index, { value: next })} /></div>}
          {kind === 'zset' && <label className="form-field keys-item-score">Score{suffix(index)}
            <input className="form-input" value={row.score} maxLength={128} onChange={(event) => set(index, { score: event.target.value })} /></label>}
          <button className="btn btn-quiet" type="button" disabled={rows.length === 1} aria-label={`Remove row ${index + 1}`} title="Remove"
            onClick={() => remove(index)}>✕</button>
        </div>
        {stream && last && <button className="btn" type="button" disabled={full} onClick={() => insert(index + 1, false)}>
          Add field{entries > 1 ? ` to entry ${entries}` : ''}</button>}
      </div>;
    })}
    {!(stream && single) && <button className="btn" type="button" disabled={full} onClick={() => insert(rows.length, true)}>
      {stream ? 'Add entry' : kind === 'hash' ? 'Add another field' : 'Add another item'}</button>}
    {full && <p className="keys-write-note">One write can contain up to {formatNumber(KEY_WRITE_ITEMS)} {stream ? 'fields' : 'items'}.</p>}
  </div>;
}
