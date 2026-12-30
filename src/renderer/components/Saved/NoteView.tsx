import { useEffect, useRef, useState } from 'react';
import type { editor } from 'monaco-editor';
import type { WorkspaceTab } from '../../../shared/domain/index.js';
import { editor as monaco } from '../../monaco/plain-editor.js';
import { attachNoteWheelZoom } from '../../monaco/note-wheel-zoom.js';
import { getMonacoTheme } from '../../theme.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { useToastStore } from '../../stores/toasts.js';
import { useSavedLibraryStore } from '../../stores/saved.js';
import { savedInputForTab } from '../../saved-item-utils.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { SaveItemDialog } from './SaveItemDialog.js';

export function NoteView({ tab }: { tab: WorkspaceTab }) {
  const host = useRef<HTMLDivElement>(null);
  const instance = useRef<editor.IStandaloneCodeEditor | null>(null);
  const editorSettings = useSettingsStore((state) => state.settings.editor);
  const existing = useSavedLibraryStore((state) => state.items.find((item) => item.id === tab.savedItemId));
  const updateItem = useSavedLibraryStore((state) => state.updateItem);
  const initialContent = useRef(tab.editorContent ?? '');
  const applyingState = useRef(false);
  const [dialog, setDialog] = useState<'create' | 'copy' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!host.current) return;
    const id = tab.id;
    const view = monaco.create(host.current, {
      value: initialContent.current, language: 'plaintext', automaticLayout: true,
      theme: getMonacoTheme(), ariaLabel: 'Note editor', scrollBeyondLastLine: false,
      unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false },
    });
    instance.current = view;
    const edit = view.onDidChangeModelContent(() => {
      if (!applyingState.current) useWorkspaceStore.getState().updateTab(id, { editorContent: view.getValue(), dirty: true });
    });
    const focus = view.onDidFocusEditorWidget(() => useWorkspaceStore.getState().setActiveTab(id));
    const removeWheel = attachNoteWheelZoom(host.current, {
      isMac: /Mac/.test(navigator.platform),
      getPreferences: () => {
        const { fontSize, mouseWheelZoom } = useSettingsStore.getState().settings.editor;
        return { fontSize, enabled: mouseWheelZoom };
      },
      setFontSize: (value) => void useSettingsStore.getState().setEditorFontSize(value),
    });
    const syncTheme = () => monaco.setTheme(getMonacoTheme());
    window.addEventListener('cacheg-theme-change', syncTheme);
    return () => {
      window.removeEventListener('cacheg-theme-change', syncTheme);
      removeWheel();
      edit.dispose();
      focus.dispose();
      view.dispose();
      instance.current = null;
    };
  }, [tab.id]);

  useEffect(() => {
    instance.current?.updateOptions({
      fontSize: editorSettings.fontSize, tabSize: editorSettings.tabSize,
      wordWrap: editorSettings.wordWrap ? 'on' : 'off', minimap: { enabled: editorSettings.minimap },
    });
    instance.current?.getModel()?.updateOptions({ tabSize: editorSettings.tabSize });
  }, [editorSettings]);

  useEffect(() => {
    const note = instance.current;
    const text = tab.editorContent ?? '';
    if (note && note.getValue() !== text) {
      applyingState.current = true;
      note.setValue(text);
      applyingState.current = false;
    }
  }, [tab.editorContent]);

  const save = async (copy = false) => {
    if (busy || dialog) return;
    setError('');
    if (copy || !existing) {
      setDialog(copy ? 'copy' : 'create');
      return;
    }
    setBusy(true);
    const input = savedInputForTab(tab, existing);
    try {
      const item = await updateItem({ ...input, id: existing.id });
      useToastStore.getState().show('Note saved');
      const state = useWorkspaceStore.getState();
      const current = state.tabs.find((candidate) => candidate.id === tab.id);
      if (current?.editorContent === input.text && current?.title === input.name) {
        state.updateTab(tab.id, { title: item.name, savedItemId: item.id, dirty: false });
      }
    } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    const listener = (event: Event) => {
      if (useWorkspaceStore.getState().activeTabId !== tab.id) return;
      void save((event as CustomEvent<boolean>).detail);
    };
    window.addEventListener('cacheg-save-note', listener);
    return () => window.removeEventListener('cacheg-save-note', listener);
  });

  const input = savedInputForTab(tab, existing);
  return (
    <>
      <div className="note-toolbar actions">
        <button className="btn" type="button" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
        {existing && <button className="btn btn-quiet" type="button" onClick={() => void save(true)}>Save As…</button>}
        {existing && !tab.dirty && <span style={{ color: 'var(--color-success-text)' }}>Saved</span>}
        {error && <span role="alert" className="error-banner">{error}</span>}
      </div>
      <div className="note-editor" data-testid="note-editor" ref={host} />
      {dialog && <SaveItemDialog
        input={dialog === 'copy' ? { ...input, name: `${input.name.slice(0, 115)} copy` } : input}
        onClose={() => setDialog(null)}
        onSaved={(item) => useWorkspaceStore.getState().updateTab(tab.id, {
          savedItemId: item.id, dirty: false, connectionId: item.connectionId, title: item.name,
        })} />}
    </>
  );
}
