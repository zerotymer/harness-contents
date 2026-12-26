// CodeMirror 6 (spec §11): one editor view whose state is swapped per file, so every file keeps its own
// undo history. md files get the markdown mode; other files are plain text.
import { markdown } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { editorPhrases } from './i18n.js';

const isMarkdown = (path) => /\.(md|markdown)$/i.test(path);

export function createEditor(parent, { onChange } = {}) {
  const states = new Map();
  let current = null;
  const listener = EditorView.updateListener.of((update) => {
    if (update.docChanged && current !== null) onChange?.(current, update.state.doc.toString());
  });
  const stateFor = (path, text) =>
    EditorState.create({
      doc: text,
      extensions: [
        basicSetup,
        EditorState.phrases.of(editorPhrases),
        EditorView.lineWrapping,
        listener,
        ...(isMarkdown(path) ? [markdown()] : []),
      ],
    });
  const view = new EditorView({ parent, state: stateFor('', '') });

  return {
    view,
    /** Shows file `key` (creating its state from `text` the first time). */
    open(key, path, text) {
      if (current !== null) states.set(current, view.state);
      current = key;
      view.setState(states.get(key) ?? stateFor(path, text));
      view.focus();
    },
    /** Forgets a file's state (after it is removed, or its path changed language). */
    forget(key) {
      states.delete(key);
      if (current === key) current = null;
    },
    text() {
      return view.state.doc.toString();
    },
    destroy() {
      view.destroy();
    },
  };
}
