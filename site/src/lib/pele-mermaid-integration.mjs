import { render } from 'pele';

function escapeHtml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderDiagramHtml(source, isZh) {
  const result = render(source);
  if (!result || typeof result.svg !== 'string' || !result.svg.includes('<svg')) {
    throw new Error(`pele failed to render Mermaid diagram:\n${source.slice(0, 200)}`);
  }
  const summary = isZh ? '查看 Mermaid 源码' : 'Mermaid source';
  return (
    `<figure class="cairn-diagram not-content">` +
    `<div class="cairn-diagram-svg">${result.svg}</div>` +
    `<details class="cairn-diagram-source"><summary>${summary}</summary>` +
    `<pre><code>${escapeHtml(source)}</code></pre></details>` +
    `</figure>`
  );
}

export default function peleMermaidIntegration() {
  return {
    name: 'cairn-pele-mermaid',
    hooks: {
      'astro:config:setup'({ config, logger }) {
        const mdastPlugins = config.markdown?.processor?.options?.mdastPlugins;
        if (!Array.isArray(mdastPlugins)) {
          logger.warn('cairn-pele-mermaid: markdown processor does not expose mdastPlugins');
          return;
        }
        mdastPlugins.unshift(({ fileURL, sourceFormat }) => {
          const isZh = String(fileURL ?? '').includes('/zh-cn/');
          return {
            name: 'cairn-pele-mermaid',
            code(node) {
              if (!node || node.lang !== 'mermaid') return;
              const html = renderDiagramHtml(node.value ?? '', isZh);
              if (sourceFormat === 'mdx') {
                return {
                  type: 'mdxJsxFlowElement',
                  name: 'Fragment',
                  attributes: [
                    {
                      type: 'mdxJsxAttribute',
                      name: 'set:html',
                      value: html,
                    },
                  ],
                  children: [],
                };
              }
              return { type: 'html', value: html };
            },
          };
        });
      },
    },
  };
}
