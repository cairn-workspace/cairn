import type { ComposioAuthorizeResponse } from '@cairn/shared';
import { ExternalLink } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ApiError } from '../../api/client.js';
import { useApiMutations } from '../../api/hooks.js';
import { FORM_CONTROL_CLS, FormField, FormStack } from '../../components/form-layout.js';
import { Button } from '../../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../../components/ui/dialog-shell.js';
import { Input } from '../../components/ui/input.js';
import { toast } from '../../components/ui/toaster.js';
import { useI18n } from '../../i18n/provider.js';
import { openExternalUrl } from '../../lib/open-external.js';

export interface ComposioTargetApp {
  slug: string;
  name: string;
}

/** Prompt the team for a Composio API key and optionally connect the chosen app immediately. */
export function ComposioKeyDialog({
  open,
  live,
  teamId,
  targetApp,
  onClose,
  onConnected,
}: {
  open: boolean;
  live: boolean;
  teamId: string | undefined;
  targetApp: ComposioTargetApp | null;
  onClose: () => void;
  onConnected?: (result: ComposioAuthorizeResponse) => void;
}) {
  const { t } = useI18n();
  const mutations = useApiMutations(teamId);
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setApiKey('');
      setError(null);
    }
  }, [open]);

  if (!open) return null;

  const trimmed = apiKey.trim();
  const valid = trimmed.length >= 8;
  const busy = mutations.saveComposioKey.isPending || mutations.connectComposioApp.isPending;
  const close = () => {
    if (!busy) onClose();
  };

  const submit = async () => {
    if (!valid || busy) return;
    if (!live) {
      onClose();
      return;
    }
    setError(null);
    try {
      await mutations.saveComposioKey.mutateAsync({ apiKey: trimmed });
      if (targetApp !== null) {
        const result = await mutations.connectComposioApp.mutateAsync({
          slug: targetApp.slug,
          label: targetApp.name,
        });
        onConnected?.(result);
        if (result.status === 'redirect') {
          openExternalUrl(result.authorizationUrl);
        } else {
          toast.success(t('已接入 {name}', { name: targetApp.name }));
        }
      } else {
        toast.success(t('Composio 密钥已保存'));
      }
      setApiKey('');
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) {
        setError(t('密钥无效或格式不正确，请检查后重试。'));
      } else if (err instanceof ApiError && err.status === 401) {
        setError(t('Composio 拒绝了这个密钥，请确认密钥有效。'));
      } else {
        setError(t('未能保存密钥，请稍后重试。'));
      }
    }
  };

  const primaryLabel =
    targetApp !== null ? t('保存并连接 {name}', { name: targetApp.name }) : t('保存密钥');

  return (
    <DialogShell
      title={t('配置 Composio 密钥')}
      info={t('填写团队的 Composio API 密钥后，即可一键接入目录中的各类应用。')}
      size="s"
      busy={busy}
      onClose={close}
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          <Button variant="secondary" className={DIALOG_BUTTON} disabled={busy} onClick={close}>
            {t('取消')}
          </Button>
          <Button
            variant="primary"
            className={DIALOG_BUTTON}
            disabled={!valid || busy}
            onClick={() => void submit()}
            data-testid="composio-key-submit"
          >
            {busy ? t('正在连接…') : primaryLabel}
          </Button>
        </div>
      }
    >
      <div data-testid="composio-key-dialog">
        <FormStack className="max-w-none text-balance [word-break:keep-all]">
          <FormField
            label={t('Composio API 密钥')}
            htmlFor="composio-api-key"
            help={
              <span className="inline-flex flex-wrap items-center gap-1">
                <span>{t('在 Composio 控制台生成并复制密钥。')}</span>
                <a
                  href="https://app.composio.dev/settings"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-foreground underline underline-offset-2"
                >
                  {t('前往获取')}
                  <ExternalLink aria-hidden className="size-3" />
                </a>
              </span>
            }
          >
            <Input
              id="composio-api-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              className={FORM_CONTROL_CLS}
              value={apiKey}
              placeholder={t('例如：ak_…')}
              onChange={(event) => setApiKey(event.target.value)}
              data-testid="composio-key-input"
            />
          </FormField>
          {error !== null && (
            <p role="alert" className="m-0 text-ui text-destructive">
              {error}
            </p>
          )}
        </FormStack>
      </div>
    </DialogShell>
  );
}
