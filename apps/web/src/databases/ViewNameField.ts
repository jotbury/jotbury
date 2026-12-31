import { createElement, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import type { DatabaseView } from '../api.ts';
import { useSaveBeforeLeaving } from '../leaving.ts';
import { TypedTitle } from '../typed-title.ts';

/** The name of a view on its tab, while it is changed. It stays open until the name is stored or given up. */
export function ViewNameField({
  view,
  onRename,
  onClose,
}: {
  view: DatabaseView;
  /** Answers whether the name is stored now. */
  onRename: (viewId: string, name: string, typed: TypedTitle) => Promise<boolean>;
  onClose: (viewId: string) => void;
}) {
  const [text, setText] = useState(view.name);
  const [typed] = useState(() => new TypedTitle());

  function giveUp() {
    typed.drop();
    onClose(view.id);
  }
  async function commit() {
    if (!text.trim()) return giveUp(); // emptied: the view keeps its name
    const name = typed.toSend(view.name);
    if (name !== null && (await onRename(view.id, name, typed))) typed.stored(name);
    if (!typed.waiting) onClose(view.id);
  }
  useSaveBeforeLeaving(() => void commit());

  // Not written as JSX: the tests of the web app (node --test) can only load files without it.
  return createElement('input', {
    type: 'text',
    className: 'db-tab-rename-input',
    value: text,
    autoFocus: true,
    'aria-label': 'Rename view',
    onChange: (e: ChangeEvent<HTMLInputElement>) => {
      typed.type(e.target.value, view.name);
      setText(e.target.value);
    },
    onBlur: () => void commit(),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        typed.retry();
        void commit();
      } else if (e.key === 'Escape') giveUp();
    },
  });
}
