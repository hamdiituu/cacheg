export type JsonTokenKind = 'plain' | 'property' | 'string' | 'escape' | 'number' | 'boolean' | 'null' | 'operator' | 'delimiter';
export type JsonToken = { kind: JsonTokenKind; text: string };

export const jsonColourLength = 32_768;
export const jsonColourTokens = 4_096;
// The editor colours the lines in view and leaves longer lines plain.
export const colouredLineLength = 100_000;

// A lexer for display, including partial drafts. Validation belongs to the
// value parser. Tokens always retain their source spelling.
export function tokenizeJson(text: string, limit = Infinity): JsonToken[] | undefined {
  const tokens: JsonToken[] = [];
  const chunk = /\s+|[{}\[\],:]|-?[0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]*)?|[^\s"{}\[\],:]+|./ysu;
  const escape = /\\(?:u[\da-fA-F]{0,4}|[\s\S])?/y;
  const whitespace = /\s*/y;
  const add = (kind: JsonTokenKind, start: number, end: number) => {
    if (end > start) tokens.push({ kind, text: text.slice(start, end) });
  };

  for (let position = 0; position < text.length;) {
    if (text[position] === '"') {
      const start = position++;
      const escapes: [number, number][] = [];
      while (position < text.length && text[position] !== '"') {
        if (text[position] !== '\\') {
          position++;
          continue;
        }
        escape.lastIndex = position;
        escape.exec(text);
        escapes.push([position, escape.lastIndex]);
        if (tokens.length + escapes.length > limit) return undefined;
        position = escape.lastIndex;
      }
      if (text[position] === '"') position++;
      whitespace.lastIndex = position;
      whitespace.exec(text);
      const kind = text[whitespace.lastIndex] === ':' ? 'property' : 'string';
      let offset = start;
      for (const [from, to] of escapes) {
        add(kind, offset, from);
        add('escape', from, to);
        offset = to;
      }
      add(kind, offset, position);
    } else {
      chunk.lastIndex = position;
      const value = chunk.exec(text)![0];
      const first = value[0]!;
      const kind = first === ':' ? 'operator' : '{}[],'.includes(first) ? 'delimiter'
        : /^-?[0-9]/.test(value) ? 'number' : value === 'true' || value === 'false' ? 'boolean'
          : value === 'null' ? 'null' : 'plain';
      add(kind, position, chunk.lastIndex);
      position = chunk.lastIndex;
    }
    if (tokens.length > limit) return undefined;
  }
  return tokens;
}

export function jsonColours(text: string) {
  return text.length <= jsonColourLength ? tokenizeJson(text, jsonColourTokens) : undefined;
}

export function hasUncolouredLine(text: string) {
  for (let start = 0; text.length - start >= colouredLineLength;) {
    const end = text.indexOf('\n', start);
    if ((end < 0 ? text.length : end) - start >= colouredLineLength) return true;
    start = end + 1;
  }
  return false;
}
