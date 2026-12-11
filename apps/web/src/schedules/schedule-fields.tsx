import { cn } from 'cn';
import { Fragment, type ReactNode, useId } from 'react';
import { DatePicker } from '../components/date-picker.js';
import { FORM_CONTROL_CLS, FormField, FormStack } from '../components/form-layout.js';
import { SettingsCard, SettingsRow, SettingsSelectTrigger } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import { Textarea } from '../components/ui/textarea.js';
import { useI18n } from '../i18n/provider.js';
import { cronHasFiveFields, type ScheduleDraft, type ScheduleTrigger } from './schedule-model.js';

const TRIGGER_LABELS: Record<ScheduleTrigger, string> = {
  once: '单次',
  hourly: '每小时',
  daily: '每天',
  weekdays: '工作日',
  weekly: '每周',
  custom: '自定义 Cron',
  event: '任务事件',
  webhook: 'Webhook',
};
const TRIGGER_GROUPS: { label: string; triggers: ScheduleTrigger[] }[] = [
  { label: '按时间', triggers: ['once', 'hourly', 'daily', 'weekdays', 'weekly', 'custom'] },
  { label: '按事件', triggers: ['event', 'webhook'] },
];
const HOURS = Array.from({ length: 24 }, (_, value) => String(value).padStart(2, '0'));
const MINUTES = Array.from({ length: 60 }, (_, value) => String(value).padStart(2, '0'));
const TIME_TRIGGER = cn(FORM_CONTROL_CLS, 'w-16 justify-between tabular-nums');
const NOTE = 'm-0 min-h-5 text-ui text-content-secondary';
// A wide control takes the row's free width and shrinks with it, so its label never wraps (390px).
const FILL_VALUE = 'min-w-0 flex-1 justify-end';

function zoneName(tz: string, locale: string): string {
  try {
    return (
      new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-GB', {
        timeZone: tz,
        timeZoneName: 'long',
      })
        .formatToParts(0)
        .find((part) => part.type === 'timeZoneName')?.value ?? tz
    );
  } catch {
    return tz;
  }
}

function TimeSelect({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly string[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
      disabled={disabled}
    >
      <SelectTrigger aria-label={label} className={TIME_TRIGGER}>
        <SelectValue>{value}</SelectValue>
      </SelectTrigger>
      <SelectContent aria-label={label}>
        {options.map((option) => (
          <SelectItem key={option} value={option}>
            {option}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * The schedule form: when it runs sits in one grouped card (label left, control right, as Settings writes its
 * forms), then the prompt and the precheck command. `task` is the new-schedule task picker, the card's first row.
 */
export function ScheduleFields({
  value,
  onChange,
  tz,
  today,
  task,
  disabled = false,
  webhookMasked = null,
  onRotateWebhook,
}: {
  value: ScheduleDraft;
  onChange: (value: ScheduleDraft) => void;
  tz: string;
  today: string;
  task?: ReactNode;
  disabled?: boolean;
  webhookMasked?: string | null;
  onRotateWebhook?: () => void;
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const cronValid = cronHasFiveFields(value.cron);
  const zone = zoneName(tz, locale);
  const trigger = value.trigger;
  const timed =
    trigger === 'once' || trigger === 'daily' || trigger === 'weekdays' || trigger === 'weekly';
  const late =
    trigger === 'custom' ? cronValid && /^0\s/.test(value.cron.trim()) : value.minute === '00';
  const lateInfo = late ? t('整点运行可能会晚几分钟开始。') : undefined;
  const maskedPath = `/api/webhook/schedule/${webhookMasked ?? ''}`;
  const note =
    trigger === 'custom' ? (
      cronValid ? (
        <p className={NOTE}>{t('服务器按{timezone}计算 Cron。', { timezone: zone })}</p>
      ) : (
        <p id={`${id}-cron-error`} role="alert" className={cn(NOTE, 'text-destructive')}>
          {t('Cron 需要 5 段：分 时 日 月 周。')}
        </p>
      )
    ) : trigger === 'event' ? (
      <p className={NOTE}>{t('任务上的一次构建完成后运行一次。')}</p>
    ) : null;
  return (
    <FormStack className="max-w-none gap-5">
      <div className="flex flex-col gap-2">
        <SettingsCard>
          {task !== undefined && (
            <SettingsRow label={t('任务')} valueClassName={FILL_VALUE}>
              {task}
            </SettingsRow>
          )}
          <SettingsRow label={t('频率')}>
            <Select
              value={trigger}
              onValueChange={(next) => {
                if (next !== null) onChange({ ...value, trigger: next });
              }}
              disabled={disabled}
            >
              <SettingsSelectTrigger
                data-testid="schedule-frequency"
                className={cn(FORM_CONTROL_CLS, 'min-w-32')}
              >
                <SelectValue>{t(TRIGGER_LABELS[trigger])}</SelectValue>
              </SettingsSelectTrigger>
              <SelectContent align="end" alignItemWithTrigger={false} aria-label={t('频率')}>
                {TRIGGER_GROUPS.map((group, index) => (
                  <Fragment key={group.label}>
                    {index > 0 && <SelectSeparator className="mx-2.5" />}
                    <SelectGroup className="p-0">
                      <SelectLabel className="px-2.5 pt-2 pb-1 text-caption font-medium text-content-secondary">
                        {t(group.label)}
                      </SelectLabel>
                      {group.triggers.map((option) => (
                        <SelectItem key={option} value={option}>
                          {t(TRIGGER_LABELS[option])}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </Fragment>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
          {(trigger === 'once' || trigger === 'weekly') && (
            <SettingsRow label={t(trigger === 'weekly' ? '开始日期' : '日期')}>
              <DatePicker
                value={value.date}
                today={today}
                label={t(trigger === 'weekly' ? '开始日期' : '日期')}
                disabled={disabled}
                className={cn(FORM_CONTROL_CLS, 'min-w-32')}
                onChange={(date) => onChange({ ...value, date })}
              />
            </SettingsRow>
          )}
          {(timed || trigger === 'hourly') && (
            <SettingsRow
              label={t(trigger === 'hourly' ? '分钟' : '时间')}
              status={<span title={tz}>{zone}</span>}
              info={lateInfo}
            >
              <span className="flex items-center gap-2">
                {trigger !== 'hourly' && (
                  <>
                    <TimeSelect
                      label={t('时')}
                      value={value.hour}
                      options={HOURS}
                      disabled={disabled}
                      onChange={(hour) => onChange({ ...value, hour })}
                    />
                    <span aria-hidden className="-mx-1 text-content-secondary">
                      :
                    </span>
                  </>
                )}
                <TimeSelect
                  label={t('分')}
                  value={value.minute}
                  options={MINUTES}
                  disabled={disabled}
                  onChange={(minute) => onChange({ ...value, minute })}
                />
              </span>
            </SettingsRow>
          )}
          {trigger === 'custom' && (
            <SettingsRow label={t('Cron 表达式')} info={lateInfo} valueClassName={FILL_VALUE}>
              <Input
                aria-label={t('Cron 表达式')}
                className={cn(FORM_CONTROL_CLS, 'w-40 max-w-full bg-transparent font-mono')}
                value={value.cron}
                placeholder="0 9 * * 1-5"
                disabled={disabled}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={!cronValid}
                aria-describedby={cronValid ? undefined : `${id}-cron-error`}
                onChange={(event) => onChange({ ...value, cron: event.target.value })}
              />
            </SettingsRow>
          )}
          {trigger === 'webhook' &&
            (webhookMasked === null || webhookMasked === '' ? (
              <SettingsRow label={t('Webhook 地址')} info={t('外部请求打到这个地址就运行一次。')}>
                <span className="text-content-secondary">{t('保存后生成')}</span>
              </SettingsRow>
            ) : (
              <SettingsRow
                label={t('Webhook 地址')}
                info={t('外部请求打到这个地址就运行一次。')}
                status={
                  <code
                    data-testid="schedule-webhook-masked"
                    title={maskedPath}
                    className="block truncate font-mono text-code"
                  >
                    {webhookMasked}
                  </code>
                }
              >
                {onRotateWebhook !== undefined && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="schedule-webhook-rotate"
                    disabled={disabled}
                    className="flex-none pointer-coarse:h-11"
                    onClick={onRotateWebhook}
                  >
                    {t('轮换地址')}
                  </Button>
                )}
              </SettingsRow>
            ))}
        </SettingsCard>
        {note}
      </div>
      <FormField label={t('提示词')} htmlFor={`${id}-prompt`} disabled={disabled}>
        <Textarea
          id={`${id}-prompt`}
          value={value.prompt}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, prompt: event.target.value })}
          className="max-h-40 min-h-20 text-ui md:text-ui pointer-coarse:min-h-14"
        />
      </FormField>
      <FormField
        label={t('预检命令')}
        htmlFor={`${id}-precheck`}
        disabled={disabled}
        hint={t('退出码为 0 才会唤醒模型；失败会记录为跳过，不消耗模型额度。')}
      >
        <Input
          id={`${id}-precheck`}
          className={cn(FORM_CONTROL_CLS, 'bg-transparent font-mono')}
          value={value.precheckCommand}
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          placeholder={t('可选，例如 test -f report-needed')}
          onChange={(event) => onChange({ ...value, precheckCommand: event.target.value })}
        />
      </FormField>
    </FormStack>
  );
}
