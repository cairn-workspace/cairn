import type { mapMcpServers } from '../../api/mappers.js';
import { useI18n } from '../../i18n/provider.js';
import {
  ResourceList,
  ResourceRow,
  RowDesc,
  RowLine,
  RowMeta,
  RowText,
  RowTitle,
} from '../parts.js';

export type LocalMcpRow = ReturnType<typeof mapMcpServers>[number];

export function LocalMcpSection({ local }: { local: readonly LocalMcpRow[] }) {
  const { t } = useI18n();
  if (local.length === 0) return null;
  return (
    <section aria-label={t('本机配置')} data-testid="mcp-local" className="flex flex-col gap-2">
      <h3 className="m-0 text-ui font-medium text-content-secondary">{t('本机配置')}</h3>
      <ResourceList className="mt-0">
        {local.map((server) => (
          <ResourceRow mcp key={server.name}>
            <RowText>
              <RowLine>
                <RowTitle>{server.name}</RowTitle>
                <RowMeta>{t(server.kind)}</RowMeta>
              </RowLine>
              <RowDesc>{server.url}</RowDesc>
            </RowText>
            <RowMeta>{t(server.ago)}</RowMeta>
          </ResourceRow>
        ))}
      </ResourceList>
    </section>
  );
}
