import { cn } from 'cn';
import { Mic, MicOff, Square, X } from 'lucide-react';
import { COMPOSER_NOTICE_ACTION_CLS, ComposerNotice } from '../components/chat/composer-notice.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import { formatVoiceClock, type VoiceErrorState, type VoicePhase } from '../lib/voice-input.js';

const BAR_WEIGHTS = [0.55, 0.85, 1, 0.8, 0.6] as const;

export function VoiceMicButton({
  phase,
  disabled,
  className,
  onClick,
}: {
  phase: VoicePhase;
  disabled?: boolean;
  className?: string;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const active = phase === 'connecting' || phase === 'recording' || phase === 'finishing';
  const label = active ? t('结束语音输入') : t('语音输入');
  return (
    <IconTooltip
      label={label}
      trigger={
        <Button
          variant="ghost"
          size="icon"
          disabled={disabled || phase === 'finishing'}
          aria-label={label}
          aria-pressed={active}
          data-testid="composer-voice-button"
          data-voice-phase={phase}
          className={cn(className, active && 'text-primary')}
          onClick={onClick}
        />
      }
    >
      {active ? (
        <Square className="size-3.5 fill-current" aria-hidden="true" />
      ) : (
        <Mic className="size-4" aria-hidden="true" />
      )}
    </IconTooltip>
  );
}

export function VoiceStatusStrip({
  phase,
  seconds,
  level,
  machineName,
  usingSystemSpeech,
  onFinish,
  onCancel,
}: {
  phase: VoicePhase;
  seconds: number;
  level: number;
  machineName: string | null;
  usingSystemSpeech: boolean;
  onFinish: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const statusLabel =
    phase === 'connecting'
      ? t('正在连接执行机…')
      : phase === 'finishing'
        ? t('正在整理转写结果…')
        : usingSystemSpeech
          ? t('正在使用系统语音识别')
          : machineName
            ? t('正在转写 · {host}', { host: machineName })
            : t('正在听写');

  return (
    <div
      role="status"
      data-testid="composer-voice-status"
      data-voice-phase={phase}
      className="mb-1.5 flex min-w-0 items-center gap-2 rounded-(--radius-control) bg-group px-2.5 py-1 text-ui text-foreground"
    >
      <div className="flex h-4 items-center gap-0.5" aria-hidden="true">
        {BAR_WEIGHTS.map((weight, index) => {
          const activeScale =
            phase === 'recording' ? Math.max(0.28, Math.min(1, level * weight + 0.22)) : 0.28;
          return (
            <span
              key={index}
              className="w-0.75 origin-center rounded-full bg-primary transition-transform duration-100"
              style={{ height: '14px', transform: `scaleY(${activeScale.toFixed(2)})` }}
            />
          );
        })}
      </div>
      <span className="min-w-0 flex-1 truncate text-caption text-content-secondary">
        {statusLabel}
      </span>
      <span className="flex-none font-mono text-caption tabular-nums text-content-secondary">
        {formatVoiceClock(seconds)}
      </span>
      <Button
        variant="ghost"
        size="xs"
        data-testid="composer-voice-finish"
        disabled={phase !== 'recording'}
        className="flex-none"
        onClick={onFinish}
      >
        {t('完成')}
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={t('取消语音输入')}
        data-testid="composer-voice-cancel"
        className="flex-none text-content-secondary"
        onClick={onCancel}
      >
        <X className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
}

export function VoiceFallbackNotice({
  phase,
  error,
  onUseSystemSpeech,
  onCancel,
}: {
  phase: VoicePhase;
  error: VoiceErrorState;
  onUseSystemSpeech: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const isFallback = phase === 'fallback';
  const title = isFallback ? t('无可用转写执行机') : t('语音输入不可用');
  const why = error.fallbackAvailable
    ? t('{message}，可切换为系统语音识别', { message: error.message })
    : isFallback
      ? t('{message}，当前浏览器也不支持系统语音识别', { message: error.message })
      : error.message;

  return (
    <ComposerNotice
      icon={MicOff}
      tone={isFallback ? 'waiting' : 'danger'}
      testId="composer-voice-fallback"
      className="mb-2 w-full"
      title={title}
      why={why}
      onDismiss={onCancel}
      actions={
        <>
          {error.fallbackAvailable && (
            <Button
              variant="secondary"
              size="xs"
              data-testid="composer-voice-use-system"
              className={COMPOSER_NOTICE_ACTION_CLS}
              onClick={onUseSystemSpeech}
            >
              {t('使用系统语音识别')}
            </Button>
          )}
          <Button
            variant="ghost"
            size="xs"
            data-testid="composer-voice-fallback-cancel"
            className={COMPOSER_NOTICE_ACTION_CLS}
            onClick={onCancel}
          >
            {t('取消')}
          </Button>
        </>
      }
    />
  );
}
