import { useEffect, useRef, useState } from 'react';
import { mergeAttributes } from '@tiptap/core';
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from '@tiptap/react';
import { Callout } from '../../extensions/callout.ts';
import {
  CALLOUT_ICONS,
  DEFAULT_CALLOUT_ICON,
  PALETTE_ID_SET,
  calloutIcon,
  normalizeBlockColor,
} from './constants.ts';

function CalloutView({ node, editor, updateAttributes }: NodeViewProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const icon = calloutIcon(node.attrs.icon);
  const color =
    typeof node.attrs.color === 'string' && PALETTE_ID_SET.has(node.attrs.color)
      ? node.attrs.color
      : undefined;
  const blockColor = normalizeBlockColor(node.attrs.blockColor);
  const bg = blockColor?.background ?? color;

  useEffect(() => {
    if (!pickerOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [pickerOpen]);

  return (
    <NodeViewWrapper
      className="callout edit2-callout"
      data-callout-color={color}
      data-block-text={blockColor?.text}
      data-block-bg={bg}
    >
      <div className="edit2-callout-icon-wrap" ref={wrapRef} contentEditable={false}>
        <button
          type="button"
          className="edit2-callout-icon-btn"
          aria-label="Change callout icon"
          aria-expanded={pickerOpen}
          disabled={!editor.isEditable}
          onClick={() => {
            if (editor.isEditable) setPickerOpen((v) => !v);
          }}
        >
          {icon}
        </button>
        {pickerOpen && (
          <div className="edit2-callout-picker" role="dialog" aria-label="Choose callout icon">
            {CALLOUT_ICONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                className={`edit2-callout-emoji${emoji === icon ? ' active' : ''}`}
                onClick={() => {
                  updateAttributes({ icon: emoji });
                  setPickerOpen(false);
                }}
              >
                {emoji}
              </button>
            ))}
          </div>
        )}
      </div>
      <NodeViewContent as="div" className="callout-content" />
    </NodeViewWrapper>
  );
}

export const CalloutOptions = Callout.extend({
  addAttributes() {
    return {
      icon: {
        default: DEFAULT_CALLOUT_ICON,
        parseHTML: (element: HTMLElement) => calloutIcon(element.getAttribute('data-callout-icon')),
        renderHTML: (attributes: Record<string, unknown>) => ({ 'data-callout-icon': calloutIcon(attributes.icon) }),
      },
      color: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const val = element.getAttribute('data-callout-color');
          return val && PALETTE_ID_SET.has(val) ? val : null;
        },
        renderHTML: (attributes: Record<string, unknown>) =>
          typeof attributes.color === 'string' && PALETTE_ID_SET.has(attributes.color)
            ? { 'data-callout-color': attributes.color }
            : {},
      },
    };
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, { 'data-type': 'callout', class: 'callout' }),
      ['span', { class: 'callout-icon', 'aria-hidden': 'true' }, calloutIcon(node.attrs.icon)],
      ['span', { class: 'callout-content' }, 0],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(CalloutView);
  },
});
