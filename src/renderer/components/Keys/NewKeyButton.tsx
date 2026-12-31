import { Icon } from '../Common/Icon.js';

export function NewKeyButton({ onOpen, compact, tabIndex }: {
  onOpen(): void; compact?: boolean; tabIndex?: number;
}) {
  return <button type="button" className={compact ? 'sidebar-header-action tree-new-key' : 'btn btn-new-key'}
    aria-label="New key" title="New key" tabIndex={tabIndex}
    onClick={(event) => { event.stopPropagation(); onOpen(); }}>
    <Icon name="plus" />{!compact && 'New key'}
  </button>;
}
