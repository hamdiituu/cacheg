import { copyText } from '../../clipboard.js';
import { Icon } from './Icon.js';

export interface CopyAction {
  label: string;
  read(): string;
}

export function CopyButton({ action, tabIndex }: { action: CopyAction; tabIndex?: number }) {
  return <button type="button" className="copy-button" aria-label={action.label} title={action.label} tabIndex={tabIndex}
    onClick={(event) => { event.stopPropagation(); void copyText(action.read); }}>
    <Icon name="copy" size={13} />
  </button>;
}
