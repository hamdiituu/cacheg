import { useToastStore } from './stores/toasts.js';

export async function copyText(read: () => string) {
  try {
    await navigator.clipboard.writeText(read());
    useToastStore.getState().show('Copied');
  } catch {
    useToastStore.getState().show('Copy failed', 'error');
  }
}
