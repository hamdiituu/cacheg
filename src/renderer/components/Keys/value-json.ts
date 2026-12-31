// Keep source spans for scalar tokens. Object members are ordered pairs, including duplicates.
type Span = { start: number; end: number };
export type JsonField = { key: string; token: string; value: JsonNode };
export type JsonNode = Span & (
  | { kind: 'scalar' }
  | { kind: 'unformatted' }
  | { kind: 'object'; fields: JsonField[] }
  | { kind: 'array'; items: JsonNode[] }
);

const maxDepth = 64;
const maxNodes = 50_000;
const maxFormatted = 4 * 1024 * 1024;

export function parseValueJson(source: string): JsonNode | undefined {
  const token = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null|[{}\[\]:,]/y;
  const space = /[\r\n\t ]*/y;
  let at = 0;
  let nodes = 0;

  function peek(): string {
    space.lastIndex = at;
    space.exec(source);
    at = space.lastIndex;
    return source[at] ?? '';
  }

  function take(): string {
    peek();
    token.lastIndex = at;
    const found = token.exec(source);
    if (!found) throw new SyntaxError();
    at = token.lastIndex;
    return found[0];
  }

  function expect(value: string) {
    if (take() !== value) throw new SyntaxError();
  }

  function values<T>(end: string, read: () => T): T[] {
    const result: T[] = [];
    if (peek() !== end) {
      result.push(read());
      while (peek() === ',') {
        take();
        result.push(read());
      }
    }
    expect(end);
    return result;
  }

  function node(depth: number): JsonNode {
    if (depth > maxDepth || ++nodes > maxNodes) throw new RangeError();
    peek();
    const start = at;
    const opening = take();
    if (opening === '{') {
      const fields = values('}', () => {
        const key = take();
        if (key[0] !== '"') throw new SyntaxError();
        expect(':');
        return { key: JSON.parse(key) as string, token: key, value: node(depth + 1) };
      });
      return { kind: 'object', start, end: at, fields };
    }
    if (opening === '[') {
      const items = values(']', () => node(depth + 1));
      return { kind: 'array', start, end: at, items };
    }
    if (opening === '}' || opening === ']' || opening === ':' || opening === ',') throw new SyntaxError();
    return { kind: 'scalar', start, end: at };
  }

  try {
    const root = node(0);
    return peek() === '' ? root : undefined;
  } catch (error) {
    if (error instanceof RangeError) {
      // Distinguish valid but unusually nested or dense JSON from ordinary text.
      try { JSON.parse(source); } catch { return undefined; }
      return { kind: 'unformatted', start: 0, end: source.length };
    }
    return undefined;
  }
}

export function valueJsonText(source: string, root: JsonNode) {
  if (root.kind === 'unformatted') return undefined;
  const parts: string[] = [];
  let length = 0;
  function append(text: string) {
    length += text.length;
    if (length > maxFormatted) throw new RangeError();
    parts.push(text);
  }
  function visit(node: JsonNode, depth: number) {
    if (node.kind === 'scalar' || node.kind === 'unformatted') {
      append(source.slice(node.start, node.end));
      return;
    }
    const object = node.kind === 'object';
    append(object ? '{' : '[');
    const children = object ? node.fields : node.items;
    const indent = '  '.repeat(depth + 1);
    children.forEach((child, index) => {
      append(index ? ',\n' : '\n');
      append(indent);
      if ('token' in child) {
        append(child.token);
        append(': ');
        visit(child.value, depth + 1);
      } else {
        visit(child, depth + 1);
      }
    });
    if (children.length) append(`\n${'  '.repeat(depth)}`);
    append(object ? '}' : ']');
  }
  try {
    visit(root, 0);
    return parts.join('');
  } catch {
    return undefined;
  }
}
