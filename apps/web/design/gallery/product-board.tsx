import { useState } from 'react';
import { NotificationBanner } from '../../src/board/notify-banner.js';
import { ProjectAvatar } from '../../src/board/project-avatar.js';
import { QuotaNotice, quotaNoticeInfo } from '../../src/board/quota-notice.js';
import { NOW, todo } from './product-fixtures.js';
import { Cell, Labeled, Section, Specimen } from './specimen.js';

const quotaTodo = (providerId: string, kind: 'quota' | 'capacity', minutes: number) =>
  todo({
    title: 'Waiting on quota',
    phase: 'building',
    quotaWait: {
      kind,
      providerId,
      label: providerId,
      modelId: null,
      retryAfterMs: null,
      probeAt: NOW + minutes * 60_000,
    },
  });

const QUOTA_ONE =
  quotaNoticeInfo([quotaTodo('Claude', 'quota', 30), quotaTodo('Claude', 'quota', 45)]) ?? [];
const QUOTA_MANY =
  quotaNoticeInfo([quotaTodo('Claude', 'quota', 30), quotaTodo('Codex', 'capacity', 10)]) ?? [];

const AVATAR_ICONS = [
  'folder',
  'flask-conical',
  'rocket',
  'leaf',
  'database',
  'cloud',
  'heart',
  'server',
] as const;

export function ProductBoardSection() {
  const [_lastAction, setLastAction] = useState<string | null>(null);
  return (
    <Section
      id="product-board"
      title="Banners"
      lede="The banners shown above the home conversation, and the project avatar."
    >
      <Specimen
        id="banners"
        title="Banners"
        note="Shown above the home conversation"
        stage="canvas"
        className="flex-col"
      >
        <Labeled label="NotificationBanner">
          <NotificationBanner onEnable={() => setLastAction('enable notifications')} />
        </Labeled>
        <Labeled label="QuotaNotice, one lane">
          <QuotaNotice
            infos={QUOTA_ONE}
            onSwitchModel={(model, ids) =>
              setLastAction(`switch ${ids.length} tasks to ${model.provider}/${model.modelId}`)
            }
            onDismiss={() => setLastAction('dismiss quota notice')}
          />
        </Labeled>
        <Labeled label="QuotaNotice, several lanes">
          <QuotaNotice
            infos={QUOTA_MANY}
            onSwitchModel={(model, ids) =>
              setLastAction(`switch ${ids.length} tasks to ${model.provider}/${model.modelId}`)
            }
            onDismiss={() => setLastAction('dismiss quota notice')}
          />
        </Labeled>
      </Specimen>
      <Specimen
        id="project-avatar"
        title="Project avatar"
        note="ProjectAvatar: the name-derived icon when none is chosen, a bare box only without a name; never a letter or a hue"
      >
        <Cell label="default">
          <ProjectAvatar />
          <span className="text-ui">cairn</span>
        </Cell>
        <Cell label="auto from name">
          <ProjectAvatar name="cairn" />
          <span className="text-ui">cairn</span>
        </Cell>
        <Cell label="icons">
          {AVATAR_ICONS.map((icon) => (
            <ProjectAvatar key={icon} icon={icon} />
          ))}
        </Cell>
      </Specimen>
    </Section>
  );
}
