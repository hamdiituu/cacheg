import { memo, useMemo } from 'react';
import { tokenizeJson, type JsonToken } from './json-syntax.js';

export const colourLimitMessage = 'JSON colour is off while this draft is over 32,768 characters or 4,096 tokens.';
export const longLineMessage = 'Lines of 100,000 characters or more are shown without colour.';

export function JsonTokens({ tokens }: { tokens: JsonToken[] }) {
  return tokens.map(({ kind, text }, index) => kind === 'plain' ? text
    : <span key={index} data-json-token={kind}>{text}</span>);
}

export const JsonSyntax = memo(function JsonSyntax({ text }: { text: string }) {
  const tokens = useMemo(() => tokenizeJson(text, 64), [text]);
  return <span title={tokens ? undefined : 'JSON colour is off for this cell (limit of 64 tokens).'}>{tokens ? <JsonTokens tokens={tokens} /> : text}</span>;
});
