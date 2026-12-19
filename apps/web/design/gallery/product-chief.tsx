import { CircleAlert, Monitor, WifiOff } from 'lucide-react';
import { useState } from 'react';
import { ChatChartBlock, ChatChartSkeleton } from '../../src/components/chat/chat-chart.js';
import {
  COMPOSER_NOTICE_ACTION_CLS,
  ComposerNotice,
} from '../../src/components/chat/composer-notice.js';
import { DiffGlanceBlock, DiffGlanceSkeleton } from '../../src/components/chat/diff-glance.js';
import { Button } from '../../src/components/ui/button.js';
import { ChiefOutageBanner } from '../../src/coordinator/chief-outage-banner.js';
import { QuestionReceipt } from '../../src/coordinator/question-answered-line.js';
import { QuestionCard } from '../../src/coordinator/question-card.js';
import { useI18n } from '../../src/i18n/provider.js';
import {
  NOW,
  QUESTION_ANSWERED,
  QUESTION_CANCELLED,
  QUESTION_PENDING,
  REPLY_CHART,
  REPLY_GLANCE,
} from './product-fixtures.js';
import { Labeled, Section, Specimen } from './specimen.js';

export function ProductChiefSection() {
  const { t } = useI18n();
  const [last, setLast] = useState<string | null>(null);
  return (
    <Section
      id="product-chief"
      title="Coordinator"
      lede="The Coordinator's parts: questions it asks you, the home summary line, composer notices and outage banners."
    >
      <Specimen
        id="question-card"
        title="Question card"
        note={
          last ??
          'QuestionCard: a card in the conversation where the Coordinator asked; multi-step header pills, numbered rows with descriptions, the first tagged recommended and never preselected, an Other input, Skip; once answered, answers merge into one owner bubble with short headers and expandable original questions; unanswered or cancelled states collapse to a single-line expandable separator receipt'
        }
        stage="canvas"
        className="flex-col"
      >
        <Labeled label="Pending, two steps, the second is multi-select">
          <div className="w-160">
            <QuestionCard
              item={QUESTION_PENDING}
              onAnswer={({ answers }) =>
                setLast(
                  `Answered: ${answers
                    .map((a) => {
                      const parts = [
                        a.choices?.join(' + ') ?? a.text ?? '',
                        a.attachments?.length ? `[${a.attachments.length} img]` : '',
                      ].filter(Boolean);
                      return parts.join(' ');
                    })
                    .join(' / ')}`,
                )
              }
              onAttach={(files) =>
                files.map((file, i) => `![${file.name}](attachment:fixture/q-${i}.png)`)
              }
              onCancel={() => setLast('Question skipped')}
            />
          </div>
        </Labeled>
        <Labeled label="Answered">
          <div className="w-160">
            <QuestionReceipt item={QUESTION_ANSWERED} />
          </div>
        </Labeled>
        <Labeled label="Skipped">
          <div className="w-160">
            <QuestionReceipt item={QUESTION_CANCELLED} />
          </div>
        </Labeled>
      </Specimen>
      <Specimen
        id="reply-blocks"
        title="Reply blocks"
        note="DiffGlanceBlock, ChatChartBlock: parts of a Coordinator reply at prose width, each with the skeleton of its final shape"
        stage="canvas"
        className="flex-col"
      >
        <Labeled label="Code change glance">
          <div className="w-160">
            <DiffGlanceBlock glance={REPLY_GLANCE} />
          </div>
        </Labeled>
        <Labeled label="Code change, still running">
          <div className="w-160">
            <DiffGlanceSkeleton path={null} />
          </div>
        </Labeled>
        <Labeled label="Before and after chart">
          <div className="w-144">
            <ChatChartBlock chart={REPLY_CHART} />
          </div>
        </Labeled>
        <Labeled label="Chart, still running">
          <div className="w-144">
            <ChatChartSkeleton />
          </div>
        </Labeled>
      </Specimen>
      <Specimen
        id="composer-notice"
        title="Composer notice"
        note="ComposerNotice: one card above the composer for a state that holds now; title with its buttons right-flushed on the same row, one visible sentence, and a copyable command when the owner must run one; on a narrow card the buttons drop under the title"
        stage="canvas"
        className="flex-col"
      >
        <Labeled label="Another Runner offline">
          <ComposerNotice
            icon={Monitor}
            tone="waiting"
            className="w-full max-w-chat"
            title={t('{name} 离线', { name: 'studio-mac' })}
            why={t(
              '{name} 开机登录并联网后会自动重新上线。长时间未上线时，在它上面运行这条命令。',
              {
                name: 'studio-mac',
              },
            )}
            command="cairn start"
            actions={
              <Button
                variant="secondary"
                size="sm"
                className={COMPOSER_NOTICE_ACTION_CLS}
                onClick={() => setLast('Open Runners')}
              >
                {t('查看执行机')}
              </Button>
            }
          />
        </Labeled>
        <Labeled label="Provider busy, retry and swap, dismissable">
          <ComposerNotice
            icon={CircleAlert}
            tone="danger"
            className="w-full max-w-chat"
            title={t('{provider} 当前繁忙', { provider: 'OpenCode Go' })}
            why={t('这与你的设置无关。稍后重试，或为 Coordinator 更换模型。')}
            onDismiss={() => setLast('dismissed')}
            actions={
              <>
                <Button
                  variant="primary"
                  size="sm"
                  className={COMPOSER_NOTICE_ACTION_CLS}
                  onClick={() => setLast('retry')}
                >
                  {t('重试')}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  className={COMPOSER_NOTICE_ACTION_CLS}
                  onClick={() => setLast('swap')}
                >
                  {t('换 Coordinator 模型')}
                </Button>
              </>
            }
          />
        </Labeled>
        <Labeled label="Connection lost, one action">
          <ComposerNotice
            icon={WifiOff}
            tone="waiting"
            className="w-full max-w-chat"
            title={t('无法连接服务器')}
            why={t('正在自动重试，恢复连接后会发出未发送的消息。')}
            actions={
              <Button
                variant="secondary"
                size="sm"
                className={COMPOSER_NOTICE_ACTION_CLS}
                onClick={() => setLast('retry now')}
              >
                {t('立即重试')}
              </Button>
            }
          />
        </Labeled>
      </Specimen>
      <Specimen
        id="outage-banners"
        title="Outage banners"
        note="ChiefOutageBanner"
        stage="canvas"
        className="flex-col"
      >
        <Labeled label="Quota used up, retry time known">
          <ChiefOutageBanner
            outage={{ reason: 'quota', model: 'claude-opus-5-5', retryAt: NOW + 45 * 60_000 }}
            onSettings={() => setLast('Open Coordinator settings')}
          />
        </Labeled>
        <Labeled label="Active account out of quota, other accounts paused">
          <ChiefOutageBanner
            outage={{ reason: 'paused', model: 'gemini-4-hydrogen', retryAt: NOW + 45 * 60_000 }}
          />
        </Labeled>
        <Labeled label="Overloaded, no retry time">
          <ChiefOutageBanner
            outage={{ reason: 'capacity', model: null, retryAt: null }}
            onSettings={() => setLast('Open Coordinator settings')}
          />
        </Labeled>
      </Specimen>
    </Section>
  );
}
