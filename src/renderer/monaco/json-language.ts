import { editor, languages } from './plain-editor.js';
import { tokenizeJson } from '../components/Keys/json-syntax.js';
import { getMonacoTheme } from '../theme.js';

export const jsonLanguage = 'cacheg-json';

const state: languages.IState = { clone: () => state, equals: (other) => other === state };

// JSON strings cannot span lines, so each visible line can be coloured alone.
languages.register({ id: jsonLanguage });
languages.setTokensProvider(jsonLanguage, {
  getInitialState: () => state,
  tokenize(line) {
    let startIndex = 0;
    const tokens = tokenizeJson(line)!.map(({ kind, text }) => {
      const token = { startIndex, scopes: kind === 'plain' ? '' : kind };
      startIndex += text.length;
      return token;
    });
    return { tokens, endState: state };
  },
});

const themeTokens = {
  property: 'syntax-property', string: 'syntax-string', escape: 'syntax-escape', number: 'syntax-number',
  boolean: 'syntax-keyword', null: 'data-null', operator: 'syntax-operator', delimiter: 'syntax-delimiter',
};

/** Give the active editor theme the same JSON colours as the rest of the app. */
export function applyJsonTheme() {
  const styles = getComputedStyle(document.documentElement);
  const theme = getMonacoTheme();
  editor.defineTheme(theme, {
    base: theme, inherit: true, colors: {},
    rules: Object.entries(themeTokens).map(([token, name]) => ({
      token, foreground: styles.getPropertyValue(`--color-${name}`).trim().replace('#', ''),
    })),
  });
  editor.setTheme(theme);
}
