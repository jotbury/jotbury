import { NodeViewWrapper, type NodeViewProps } from '@tiptap/react';
import { resolveEmbedUrl } from '@jotbury/shared';
import './blocks.css';

export function EmbedNodeView({ node, selected }: NodeViewProps) {
  const rawUrl = typeof node.attrs.url === 'string' ? node.attrs.url : '';
  const resolved = resolveEmbedUrl(rawUrl);

  return (
    <NodeViewWrapper className={`s4-block-card${selected ? ' is-selected' : ''}`}>
      {resolved ? (
        <>
          <iframe
            className="s4-embed-frame"
            src={resolved.embedUrl}
            title={`Embedded ${resolved.provider}`}
            sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
            referrerPolicy="strict-origin-when-cross-origin"
            loading="lazy"
            allowFullScreen={resolved.isVideo}
          />
          <div className="s4-embed-footer">
            <span>{resolved.provider.replace('_', ' ')}</span>
            <a href={resolved.originalUrl} target="_blank" rel="noopener noreferrer">
              Open source
            </a>
          </div>
        </>
      ) : (
        <div className="s4-placeholder-box">Unsupported or invalid embed URL</div>
      )}
    </NodeViewWrapper>
  );
}
