// Asked when a row is dropped in a sorted view: the sort decides where rows are, so the row can only stay there without it.
import { createElement as h, useEffect, useState, type FormEvent, type MouseEvent } from 'react';
import { CloseIcon } from '../icons.tsx';

/** `onlyForMe`: the person sees another filter or sort than the saved one, so what is saved of the view stays as it is. */
export function RemoveSortDialog({ onlyForMe, onRemove, onClose }: { onlyForMe: boolean; onRemove: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const onBackdrop = (e: MouseEvent) => {
    if (e.target === e.currentTarget && !busy) onClose();
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    void onRemove();
  };
  // Not written as JSX: the tests of the web app (node --test) can only load files without it.
  return h('div', { className: 'modal-backdrop', role: 'presentation', onMouseDown: onBackdrop },
    h('form', { className: 'modal-dialog modal-dialog-sm', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'remove-sort-title', onSubmit },
      h('div', { className: 'modal-header' },
        h('h2', { id: 'remove-sort-title' }, 'Remove the sort?'),
        h('button', { type: 'button', className: 'icon-btn', onClick: onClose, disabled: busy, 'aria-label': 'Close' }, h(CloseIcon, { size: 16 }))),
      h('div', { className: 'modal-body' },
        h('p', null, 'This view is sorted, so rows cannot be moved by hand. Without the sort, all rows keep the order they have now, ' +
          'and this one stays where you dropped it. ' +
          (onlyForMe
            ? 'The order changes for everyone. The sort is removed only for you, until you choose "Save for everyone".'
            : 'That goes for everyone who uses this view.'))),
      h('div', { className: 'modal-footer' },
        h('button', { type: 'button', className: 'btn-secondary', onClick: onClose, disabled: busy }, 'Keep sort'),
        h('button', { type: 'submit', className: 'btn-primary', disabled: busy, autoFocus: true }, busy ? 'Removing…' : 'Remove sort'))));
}
