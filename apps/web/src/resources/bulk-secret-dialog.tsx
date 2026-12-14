import {
  isCredentialSecretName,
  isReservedSecretEnvName,
  SECRET_NAME_PATTERN,
  type SetSecretBody,
} from '@cairn/shared';
import { useState } from 'react';
import { FORM_CONTROL_CLS, FormActions, FormField, FormStack } from '../components/form-layout.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import { Textarea } from '../components/ui/textarea.js';
import { toastError } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import { FORM_TEXTAREA_CLS } from './parts.js';

interface Assignment {
  name: string;
  value: string;
}

export function parseAssignments(text: string): { entries: Assignment[]; badLines: number[] } {
  const entries: Assignment[] = [];
  const badLines: number[] = [];
  text.split('\n').forEach((raw, index) => {
    const line = raw.trim().replace(/^export\s+/, '');
    if (line === '' || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    const name = eq < 0 ? '' : line.slice(0, eq).trim();
    if (!SECRET_NAME_PATTERN.test(name)) {
      badLines.push(index + 1);
      return;
    }
    const rest = line.slice(eq + 1).trim();
    const quoted = rest.length >= 2 && /^(['"]).*\1$/.test(rest);
    entries.push({ name, value: quoted ? rest.slice(1, -1) : rest });
  });
  return { entries, badLines };
}

export function validateBulkAssignments(
  entries: readonly Assignment[],
  storesSecret: (name: string) => boolean,
): { reservedNames: string[]; emptySecretNames: string[] } {
  const reservedSet = new Set<string>();
  const emptySecretSet = new Set<string>();
  for (const entry of entries) {
    if (isReservedSecretEnvName(entry.name)) {
      reservedSet.add(entry.name);
      continue;
    }
    if (storesSecret(entry.name) && entry.value === '') {
      emptySecretSet.add(entry.name);
    }
  }
  return {
    reservedNames: [...reservedSet],
    emptySecretNames: [...emptySecretSet],
  };
}

export function buildBulkCreateBody(
  entry: Assignment,
  storesSecret: (name: string) => boolean,
  scope: string,
): SetSecretBody {
  return {
    ...entry,
    kind: storesSecret(entry.name) ? 'secret' : 'env',
    ...(scope !== '' ? { projectId: scope } : {}),
  };
}

export function BulkSecretDialog({
  open,
  onClose,
  onCreate,
  projects = [],
  defaultProjectId = null,
}: {
  open: boolean;
  onClose: () => void;
  onCreate?: (body: SetSecretBody) => Promise<void>;
  projects?: readonly { id: string; name: string }[];
  defaultProjectId?: string | null;
}) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [secret, setSecret] = useState(false);
  const [scope, setScope] = useState(defaultProjectId ?? '');
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const { entries, badLines } = parseAssignments(text);
  const storesSecret = (name: string) => secret || isCredentialSecretName(name);
  const { reservedNames, emptySecretNames } = validateBulkAssignments(entries, storesSecret);
  const canSubmit =
    entries.length > 0 &&
    badLines.length === 0 &&
    reservedNames.length === 0 &&
    emptySecretNames.length === 0;

  const resetAndClose = () => {
    setText('');
    setSecret(false);
    setScope(defaultProjectId ?? '');
    setTouched(false);
    onClose();
  };

  const close = () => {
    if (busy) return;
    resetAndClose();
  };

  const submit = async () => {
    if (!canSubmit || busy) return;
    if (onCreate === undefined) {
      resetAndClose();
      return;
    }
    setBusy(true);
    const failed: string[] = [];
    let lastError: unknown = null;
    try {
      for (const entry of entries) {
        try {
          await onCreate(buildBulkCreateBody(entry, storesSecret, scope));
        } catch (error) {
          failed.push(entry.name);
          lastError = error;
        }
      }
    } finally {
      setBusy(false);
    }
    if (failed.length === 0) {
      resetAndClose();
      return;
    }
    setText(
      text
        .split('\n')
        .filter((line) => failed.includes(parseAssignments(line).entries[0]?.name ?? ''))
        .join('\n'),
    );
    toastError(
      failed.length === entries.length
        ? t('{names} 未能添加（可能已有同名条目）。', { names: failed.join('、') })
        : t('{names} 未能添加（可能已有同名条目），其余已添加。', { names: failed.join('、') }),
      lastError,
    );
  };

  return (
    <DialogShell
      title={t('批量添加密钥和环境变量')}
      subtitle={t('粘贴 NAME=VALUE，每行一条。')}
      open={open}
      busy={busy}
      onClose={close}
      size="s"
      footer={
        <FormActions
          className="pt-0"
          primary={{
            label: busy
              ? t('添加中…')
              : entries.length > 1
                ? t('添加 {n} 条', { n: entries.length })
                : t('添加'),
            onClick: () => void submit(),
            disabled: !canSubmit || busy,
          }}
          secondary={{ label: t('取消'), onClick: close, disabled: busy }}
        />
      }
    >
      <FormStack className="max-w-none">
        {projects.length > 0 && (
          <FormField label={t('范围')} htmlFor="dlg-secret-bulk-scope">
            <Select
              items={[
                { value: '', label: t('全团队') },
                ...projects.map((project) => ({ value: project.id, label: project.name })),
              ]}
              value={scope}
              onValueChange={(next) => setScope(next ?? '')}
            >
              <SelectTrigger
                id="dlg-secret-bulk-scope"
                data-testid="bulk-secret-scope"
                className={FORM_CONTROL_CLS}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="">{t('全团队')}</SelectItem>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </FormField>
        )}
        <FormField label={t('内容')} htmlFor="dlg-secret-bulk">
          <Textarea
            id="dlg-secret-bulk"
            className={`${FORM_TEXTAREA_CLS} min-h-36 resize-none font-mono placeholder:text-content-secondary`}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onBlur={() => setTouched(true)}
            placeholder={"API_KEY='secret-value'\nNODE_ENV=development"}
            autoComplete="off"
            spellCheck={false}
          />
        </FormField>
        <label htmlFor="dlg-secret-bulk-kind" className="flex items-start gap-3">
          <Checkbox
            id="dlg-secret-bulk-kind"
            className="mt-0.5"
            checked={secret}
            onCheckedChange={(next) => setSecret(next === true)}
          />
          <span className="flex min-w-0 flex-col gap-1">
            <span className="text-ui text-foreground">{t('都存为机密')}</span>
            <span className="text-ui text-pretty break-keep text-content-secondary">
              {t('机密的值保存后隐藏，不能为空；环境变量的值在这里一直可见。')}
            </span>
          </span>
        </label>
        {badLines.length === 0 && entries.length > 0 && (
          <p data-testid="bulk-secret-preview" className="m-0 text-ui text-content-secondary">
            {t('将保存 {secrets} 条机密，{envs} 条环境变量', {
              secrets: entries.filter((entry) => storesSecret(entry.name)).length,
              envs: entries.filter((entry) => !storesSecret(entry.name)).length,
            })}
          </p>
        )}
        {badLines.length > 0 && (
          <p role="alert" className="m-0 text-ui text-destructive">
            {t('第 {lines} 行要写成 NAME=VALUE', { lines: badLines.join('、') })}
          </p>
        )}
        {badLines.length === 0 && reservedNames.length > 0 && (
          <p role="alert" className="m-0 text-ui text-destructive">
            {t('系统保留环境变量不能添加：{names}', {
              names: reservedNames.join('、'),
            })}
          </p>
        )}
        {badLines.length === 0 &&
          reservedNames.length === 0 &&
          emptySecretNames.length > 0 &&
          touched && (
            <p role="alert" className="m-0 text-ui text-destructive">
              {t('机密的值不能为空：{names}', {
                names: emptySecretNames.join('、'),
              })}
            </p>
          )}
      </FormStack>
    </DialogShell>
  );
}
