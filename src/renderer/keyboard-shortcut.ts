/** Names the platform's command key, so a shortcut hint shows the key to press. */
const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

export const SEARCH_SHORTCUT = isMac ? '⌘K' : 'Ctrl+K';
