import { useEffect, useEffectEvent, useRef } from 'react';
import type { editor } from 'monaco-editor';
import { editor as monaco } from '../../monaco/plain-editor.js';
import { applyJsonTheme, jsonLanguage } from '../../monaco/json-language.js';
import { getMonacoTheme } from '../../theme.js';
import { colouredLineLength } from './json-syntax.js';

export default function LargeValueText({ label, value, disabled, onChange, plain }: {
  label: string; value: string; plain?: boolean; disabled?: boolean; onChange?(text: string): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<editor.IStandaloneCodeEditor | null>(null);
  const latest = useRef(value);
  const readOnly = !onChange || !!disabled;
  const reportChange = useEffectEvent((text: string) => onChange?.(text));
  const setup = useEffectEvent(() => monaco.create(host.current!, {
    value, language: plain ? 'plaintext' : jsonLanguage, theme: getMonacoTheme(), automaticLayout: true, ariaLabel: label, readOnly,
    scrollBeyondLastLine: false, wordWrap: 'on', wrappingStrategy: 'simple', lineNumbers: 'off', lineDecorationsWidth: 0, lineNumbersMinChars: 0,
    folding: false, glyphMargin: false, minimap: { enabled: false }, renderWhitespace: 'none',
    renderLineHighlight: 'none', occurrencesHighlight: 'off', selectionHighlight: false,
    links: false, contextmenu: false, stopRenderingLineAfter: 20_000, maxTokenizationLineLength: colouredLineLength,
    unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false },
  }));
  useEffect(() => {
    const view = setup();
    applyJsonTheme();
    instance.current = view;
    const edits = view.onDidChangeModelContent(() => {
      const text = view.getValue();
      if (latest.current !== text) {
        latest.current = text;
        reportChange(text);
      }
    });
    window.addEventListener('cacheg-theme-change', applyJsonTheme);
    return () => {
      window.removeEventListener('cacheg-theme-change', applyJsonTheme);
      edits.dispose();
      instance.current = null;
      view.dispose();
    };
  }, []);

  useEffect(() => {
    const view = instance.current;
    const model = view?.getModel();
    if (!view || !model || value === latest.current) return;
    latest.current = value;
    if (readOnly) view.setValue(value);
    else {
      view.pushUndoStop();
      view.executeEdits('format', [{ range: model.getFullModelRange(), text: value }]);
      view.pushUndoStop();
    }
  }, [value, readOnly]);
  useEffect(() => instance.current?.updateOptions({ ariaLabel: label, readOnly }), [label, readOnly]);

  return <div className="keys-large-text" ref={host} />;
}
