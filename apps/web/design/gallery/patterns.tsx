import { cn } from 'cn';
import { Check, Plus, Server } from 'lucide-react';
import { useId, useState } from 'react';
import { EmptyState } from '../../src/components/empty-state.js';
import { FORM_CONTROL_CLS, FormField, FormStack } from '../../src/components/form-layout.js';
import { SettingsCard, SettingsRow } from '../../src/components/settings-list.js';
import { Button } from '../../src/components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../../src/components/ui/dialog-shell.js';
import { Input } from '../../src/components/ui/input.js';
import { SearchField, SearchInput } from '../../src/components/ui/search-field.js';
import { toastSuccess } from '../../src/components/ui/toaster.js';
import { Section, Specimen } from './specimen.js';

const PROVIDER_GROUPS = [
  {
    group: 'Subscriptions',
    items: [
      { id: 'claude', name: 'Claude', tag: 'OAuth' },
      { id: 'codex', name: 'Codex', tag: 'OAuth' },
    ],
  },
  {
    group: 'API keys',
    items: [
      { id: 'anthropic', name: 'Anthropic API', tag: 'Key' },
      { id: 'openai', name: 'OpenAI API', tag: 'Key' },
      { id: 'deepseek', name: 'DeepSeek', tag: 'Key' },
    ],
  },
  { group: 'Other', items: [{ id: 'custom', name: 'Custom endpoint', tag: 'URL' }] },
];

export function ProvidersPattern() {
  const [providers, setProviders] = useState<{ id: string; name: string; label: string }[]>([]);
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<1 | 2>(1);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const labelId = useId();
  const all = PROVIDER_GROUPS.flatMap((g) => g.items);
  const pickedItem = all.find((p) => p.id === picked);
  const reset = () => {
    setOpen(false);
    setStep(1);
    setQuery('');
    setPicked(null);
    setLabel('');
  };
  const groups = PROVIDER_GROUPS.map((g) => ({
    ...g,
    items: g.items.filter((p) => p.name.toLowerCase().includes(query.trim().toLowerCase())),
  })).filter((g) => g.items.length > 0 || g.group === 'Other');
  return (
    <Section
      id="providers"
      title="Empty to filled"
      lede="A resource page from its first visit: an empty state, a two-step dialog with a grouped picker, a toast, then the list."
    >
      <Specimen id="providers-page" title="Providers page" stage="canvas" className="block">
        <div className="mx-auto flex max-w-160 flex-col gap-4">
          <div className="flex items-center justify-between">
            <span className="text-title font-medium">Providers</span>
            {providers.length > 0 && (
              <div className="flex gap-2">
                <Button variant="ghost" onClick={() => setProviders([])}>
                  Clear
                </Button>
                <Button variant="primary" onClick={() => setOpen(true)}>
                  <Plus data-icon="inline-start" />
                  Add provider
                </Button>
              </div>
            )}
          </div>
          {providers.length === 0 ? (
            <div className="rounded-(--radius-card) bg-card py-6 shadow-(--e1)">
              <EmptyState
                icon={Server}
                title="No providers yet"
                description="Add a subscription or an API key so agents can run."
                action={{ label: 'Add provider', onClick: () => setOpen(true) }}
              />
            </div>
          ) : (
            <SettingsCard>
              {providers.map((p) => (
                <SettingsRow key={p.id} label={p.label} status={p.name}>
                  <span className="flex items-center gap-1.5 text-ui text-running-text">
                    <Check width={12} height={12} />
                    Connected
                  </span>
                </SettingsRow>
              ))}
            </SettingsCard>
          )}
        </div>
      </Specimen>
      <DialogShell
        open={open}
        onClose={reset}
        size="l"
        title={step === 1 ? 'Add provider' : `Connect ${pickedItem?.name ?? ''}`}
        subtitle={`Step ${step} of 2`}
        hint={step === 1 ? 'Subscriptions sign in with OAuth' : 'You can rename it later'}
        footer={
          <>
            <Button
              variant="secondary"
              className={DIALOG_BUTTON}
              onClick={step === 1 ? reset : () => setStep(1)}
            >
              {step === 1 ? 'Cancel' : 'Back'}
            </Button>
            <Button
              variant="primary"
              className={DIALOG_BUTTON}
              disabled={step === 1 ? picked == null : label.trim() === ''}
              onClick={() => {
                if (step === 1) {
                  setLabel(pickedItem?.name ?? '');
                  setStep(2);
                  return;
                }
                setProviders((list) => [
                  ...list,
                  {
                    id: `${picked}-${list.length}`,
                    name: pickedItem?.name ?? '',
                    label: label.trim(),
                  },
                ]);
                toastSuccess(`${label.trim()} connected`);
                reset();
              }}
            >
              {step === 1 ? 'Continue' : 'Connect'}
            </Button>
          </>
        }
      >
        {step === 1 ? (
          <div className="flex flex-col gap-3">
            <SearchField>
              <SearchInput
                autoFocus
                aria-label="Search providers"
                placeholder="Search providers"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </SearchField>
            {groups.map((g) => (
              <div key={g.group} className="flex flex-col gap-0.5">
                <div className="px-2 pt-1 pb-1 text-caption font-medium text-content-secondary">
                  {g.group}
                </div>
                {(g.group === 'Other' ? (PROVIDER_GROUPS[2]?.items ?? []) : g.items).map((p) => (
                  <Button
                    key={p.id}
                    variant="ghost"
                    aria-pressed={picked === p.id}
                    className={cn(
                      'h-10 justify-start gap-3 rounded-(--radius-control) px-2 text-ui font-normal text-foreground',
                      picked === p.id && 'bg-(--menu-hover)',
                    )}
                    onClick={() => setPicked(p.id)}
                    onDoubleClick={() => {
                      setPicked(p.id);
                      setLabel(p.name);
                      setStep(2);
                    }}
                  >
                    <span className="grid size-5.5 place-items-center rounded-(--radius-control) bg-card text-caption font-semibold text-content-secondary ring-1 ring-border">
                      {p.name.charAt(0)}
                    </span>
                    {p.name}
                    <span className="ml-auto text-ui text-content-secondary">{p.tag}</span>
                    <Check
                      aria-hidden
                      className={cn('size-4 flex-none', picked !== p.id && 'invisible')}
                    />
                  </Button>
                ))}
              </div>
            ))}
          </div>
        ) : (
          <FormStack>
            <FormField label="Name" htmlFor={labelId} help="Shown in the model picker.">
              <Input
                id={labelId}
                autoFocus
                className={FORM_CONTROL_CLS}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </FormField>
          </FormStack>
        )}
      </DialogShell>
    </Section>
  );
}
