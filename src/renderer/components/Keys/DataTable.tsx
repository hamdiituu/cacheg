import { useScrollMemory } from '../../use-scroll-memory.js';
import { CopyButton, type CopyAction } from '../Common/CopyButton.js';
import { virtualWindow } from '../../virtual-window.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const rowHeight = 28;
const headerHeight = 32;
const overscan = 8;
const minWidth = 88;
const maxWidth = 960;

export type TableSort<C extends string> = { column: C; direction: 'ascending' | 'descending' };
export type TableColumn<C extends string> = { id: C; title: string; width: number; hint?: string; field?: boolean; fieldName?: string };

interface Props<Row, C extends string> {
  label: string;
  active?: boolean;
  columns: readonly TableColumn<C>[];
  rows: readonly Row[];
  rowId(row: Row): string;
  cells(row: Row): readonly string[];
  renderCell?(row: Row, column: C, text: string): ReactNode;
  copyCell?(row: Row, column: C): CopyAction | undefined;
  selected?: string;
  onOpen(row: Row): void;
  sort?: TableSort<C>;
  onSort(sort?: TableSort<C>): void;
  isFiltered(column: C): boolean;
  onClearFilters(): void;
  filter(column: C, title: string, editorId: string, close: () => void): ReactNode;
  hint: string;
  options?: ReactNode;
  onViewport?(first: number, last: number, ready: boolean): void;
  metadataRevision?: number;
  scrollMemory?: { top: number };
  restorePending?: boolean;
}

export function DataTable<Row, C extends string>({
  label, active = true, columns, rows, rowId, cells, renderCell, copyCell, selected, onOpen, sort, onSort, isFiltered, onClearFilters,
  filter, hint, options, onViewport, metadataRevision, scrollMemory, restorePending = false,
}: Props<Row, C>) {
  const id = useId();
  const scroll = useRef<HTMLDivElement>(null);
  const rememberScroll = useScrollMemory(scroll, scrollMemory, restorePending, active);
  const resizeStart = useRef({ x: 0, width: 0 });
  const [box, setBox] = useState({ top: 0, height: 0 });
  const [focus, setFocus] = useState<string>();
  const [widths, setWidths] = useState<Partial<Record<C, number>>>({});
  const [editor, setEditor] = useState<C>();
  const editorButton = useRef<HTMLButtonElement | null>(null);
  const { first, last, start, end } = virtualWindow(box.top, box.height - headerHeight, rows.length, rowHeight, overscan);
  const shown = active ? rows.slice(start, end) : [];
  const firstRow = rows[first];
  const tabStop = shown.some((row) => rowId(row) === focus) ? focus : firstRow === undefined ? undefined : rowId(firstRow);
  const editorColumn = columns.find((column) => column.id === editor);
  const ready = box.height > headerHeight;

  function updateBox(element: HTMLDivElement) {
    const top = element.scrollTop;
    const height = element.clientHeight;
    setBox((previous) => previous.top === top && previous.height === height ? previous : { top, height });
  }

  useEffect(() => {
    if (!active) return;
    const element = scroll.current!;
    const observer = new ResizeObserver(() => updateBox(element));
    observer.observe(element);
    updateBox(element);
    return () => observer.disconnect();
  }, [active]);

  useEffect(() => onViewport?.(first, last, active && ready), [onViewport, first, last, active, ready]);

  const previousOrder = useRef(rows);
  useLayoutEffect(() => {
    const old = previousOrder.current;
    previousOrder.current = rows;
    if (!active || old === rows || !scroll.current?.scrollTop) return;
    const element = scroll.current;
    const { top, first: index } = virtualWindow(element.scrollTop, element.clientHeight - headerHeight, old.length, rowHeight, 0);
    const anchor = old[index];
    const next = anchor === undefined ? -1 : rows.indexOf(anchor);
    if (next >= 0 && next !== index) {
      element.scrollTop = top + (next - index) * rowHeight;
      updateBox(element);
    }
  }, [active, rows]);

  function closeEditor() {
    setEditor(undefined);
    editorButton.current?.focus();
  }

  const width = (column: TableColumn<C>) => widths[column.id] ?? column.width;
  const resize = (column: C, value: number) => {
    setWidths((previous) => ({ ...previous, [column]: Math.max(minWidth, Math.min(maxWidth, value)) }));
  };

  function move(index: number) {
    const row = rows[index];
    if (row === undefined) return;
    const element = scroll.current!;
    const top = index * rowHeight;
    const bottom = headerHeight + top + rowHeight;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (bottom > element.scrollTop + element.clientHeight) element.scrollTop = bottom - element.clientHeight;
    updateBox(element);
    setFocus(rowId(row));
    window.requestAnimationFrame(() => element.querySelector<HTMLButtonElement>(`[data-table-key-index="${index}"]`)?.focus());
  }

  const spacer = (count: number) => count > 0 && <tr aria-hidden="true" className="keys-table-spacer">
    <td colSpan={columns.length} style={{ height: count * rowHeight }} />
  </tr>;

  return <div className="keys-table-panel" hidden={!active}>
    <div className="keys-table-options">
      <p id={`${id}-sort`}>{hint}</p>
      {columns.some(({ id }) => isFiltered(id)) && <button type="button" className="btn btn-quiet" onClick={() => {
        onClearFilters();
        closeEditor();
      }}>Clear all filters</button>}
      {sort && <button type="button" className="btn btn-quiet" onClick={() => onSort()}>Clear sort</button>}
    </div>
    {editorColumn && filter(editorColumn.id, editorColumn.title, `${id}-filter`, closeEditor)}
    {options}
    <div ref={scroll} className="keys-viewport keys-table-scroll" onScroll={(event) => { updateBox(event.currentTarget); rememberScroll(event.currentTarget); }}>
      <table aria-label={label} aria-describedby={`${id}-sort`} aria-rowcount={rows.length + 1} data-metadata-revision={metadataRevision}
        style={{ width: columns.reduce((sum, column) => sum + width(column), 0) }}>
        <colgroup>{columns.map((column) => <col key={column.id} style={{ width: width(column) }} />)}</colgroup>
        <thead><tr aria-rowindex={1}>
          {columns.map((column) => {
            const { id: key, title } = column;
            const direction = sort?.column === key ? sort.direction : undefined;
            return <th key={key} scope="col" aria-sort={direction}>
              <button type="button" className={column.field ? "keys-sort-button keys-table-field" : "keys-sort-button"} title={column.hint}
                onClick={() => onSort({ column: key, direction: direction === 'ascending' ? 'descending' : 'ascending' })}>
                {title}{direction && <span aria-hidden="true">{direction === 'ascending' ? ' ↑' : ' ↓'}</span>}
              </button>
              {column.fieldName !== undefined && <CopyButton action={{ label: `Copy field name ${title}`, read: () => column.fieldName! }} />}
              <button type="button" className="keys-filter-button" aria-label={`Filter ${title}${isFiltered(key) ? ' (active)' : ''}`}
                aria-expanded={editor === key} aria-controls={editor === key ? `${id}-filter` : undefined}
                data-active={isFiltered(key)} title={`Filter ${title}`} onClick={(event) => {
                  editorButton.current = event.currentTarget;
                  if (editor === key) closeEditor();
                  else setEditor(key);
                }}>
                <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor">
                  <path d="M2 3h12L9.5 8v4l-3 1V8z" />
                </svg>
              </button>
              <span role="separator" aria-orientation="vertical" aria-label={`Resize ${title} column`}
                aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width(column)} tabIndex={0}
                className="keys-column-resize" onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.preventDefault();
                  resizeStart.current = { x: event.clientX, width: width(column) };
                  event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onPointerMove={(event) => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                    resize(key, resizeStart.current.width + event.clientX - resizeStart.current.x);
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                  event.preventDefault();
                  resize(key, width(column) + (event.key === 'ArrowLeft' ? -16 : 16));
                }} />
            </th>;
          })}
        </tr></thead>
        <tbody>
          {spacer(start)}
          {shown.map((row, index) => {
            const [firstCell, ...rest] = cells(row);
            const key = rowId(row);
            const absolute = start + index;
            const copy = (column?: TableColumn<C>) => {
              const action = column && copyCell?.(row, column.id);
              return action && <CopyButton action={action} tabIndex={tabStop === key ? 0 : -1} />;
            };
            return <tr key={key} aria-rowindex={absolute + 2} data-selected={key === selected} data-copy-active={tabStop === key}
              onClick={() => { setFocus(key); onOpen(row); }}>
              <th scope="row" title={firstCell}><div className="copy-cell">
                <button type="button" className="keys-name-button" aria-pressed={key === selected}
                  data-table-key-index={absolute} tabIndex={tabStop === key ? 0 : -1}
                  onFocus={() => setFocus(key)}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowDown') move(absolute + 1);
                    else if (event.key === 'ArrowUp') move(absolute - 1);
                    else if (event.key === 'Home') move(0);
                    else if (event.key === 'End') move(rows.length - 1);
                    else return;
                    event.preventDefault();
                  }}>{renderCell && columns[0] ? renderCell(row, columns[0].id, firstCell ?? '')
                    : firstCell || <span aria-label="Empty cell">—</span>}</button>
                {copy(columns[0])}
              </div></th>
              {rest.map((text, index) => {
                const column = columns[index + 1];
                const button = copy(column);
                const content = renderCell && column ? renderCell(row, column.id, text) : text;
                return <td key={column?.id} aria-label={button ? text || 'Empty' : undefined}>{button ? <div className="copy-cell">
                  <span className="copy-cell-text">{content}</span>{button}
                </div> : content}</td>;
              })}
            </tr>;
          })}
          {spacer(Math.max(0, rows.length - end))}
        </tbody>
      </table>
    </div>
  </div>;
}
