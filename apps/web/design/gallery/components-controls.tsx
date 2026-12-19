import { cn } from 'cn';
import {
  ArrowUpDown,
  ChevronDown,
  Grid2x2,
  Kanban,
  Plus,
  Search,
  Settings,
  SquarePen,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { CopyIconButton } from '../../src/components/copy-icon-button.js';
import {
  FORM_CONTROL_CLS,
  FormActions,
  FormField,
  FormStack,
} from '../../src/components/form-layout.js';
import { SegmentedRadio, SegmentedTabs } from '../../src/components/segmented.js';
import { ToggleSwitch } from '../../src/components/toggle-switch.js';
import { Badge } from '../../src/components/ui/badge.js';
import { Button } from '../../src/components/ui/button.js';
import { Checkbox } from '../../src/components/ui/checkbox.js';
import { DIALOG_BUTTON } from '../../src/components/ui/dialog-shell.js';
import { Field, FieldError, FieldLabel } from '../../src/components/ui/field.js';
import { Input } from '../../src/components/ui/input.js';
import { Kbd, KbdGroup } from '../../src/components/ui/kbd.js';
import { RingSpinner } from '../../src/components/ui/ring-spinner.js';
import { SearchField, SearchInput } from '../../src/components/ui/search-field.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../src/components/ui/select.js';
import { StatusChip, type StatusTone } from '../../src/components/ui/status-chip.js';
import { Textarea } from '../../src/components/ui/textarea.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../src/components/ui/tooltip.js';
import { ListLines } from '../../src/icons/index.js';
import { Cell, Section, Specimen } from './specimen.js';

const TIERS = [
  { variant: 'primary', label: 'primary · 主操作' },
  { variant: 'secondary', label: 'secondary · 次操作' },
  { variant: 'ghost', label: 'ghost · 三级' },
] as const;
const ROLES = ['destructive', 'link'] as const;
const SIZES = ['xs', 'sm', 'default', 'lg'] as const;
const ICON_SIZES = ['icon-xs', 'icon-sm', 'icon', 'icon-lg'] as const;

const TONES: { tone: StatusTone; label: string }[] = [
  { tone: 'idle', label: 'Idle' },
  { tone: 'running', label: 'Running' },
  { tone: 'confirm', label: 'Awaiting confirmation' },
  { tone: 'done', label: 'Done' },
  { tone: 'failed', label: 'Failed' },
];

const MODELS = [
  { value: 'opus', label: 'Claude Opus 5.5' },
  { value: 'sonnet', label: 'Claude Sonnet 5.5' },
  { value: 'haiku', label: 'Claude Haiku 5.5' },
];

function ChoiceRow({
  label,
  control,
  disabled = false,
}: {
  label: string;
  control: (id: string) => ReactNode;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      {control(id)}
      <label
        htmlFor={id}
        className={cn('text-ui', disabled ? 'text-content-secondary' : 'cursor-pointer')}
      >
        {label}
      </label>
    </div>
  );
}

export function ButtonSection() {
  const [busy, setBusy] = useState(false);
  return (
    <Section
      id="button"
      title="Button"
      lede="Three tiers by progressive disclosure: one primary per screen for the action that moves the task forward, secondary (the default) for the rest, ghost for quiet text actions. Destructive and link are roles, not tiers."
    >
      <Specimen
        id="variants"
        title="Tiers"
        code={`<Button variant="primary">Create</Button>\n<Button>Filter</Button>\n<Button variant="ghost">Cancel</Button>\n<Button variant="destructive">Delete</Button>`}
      >
        {TIERS.map(({ variant, label }) => (
          <Cell key={variant} label={label}>
            <Button variant={variant}>New task</Button>
          </Cell>
        ))}
        {ROLES.map((variant) => (
          <Cell key={variant} label={`${variant} · role`}>
            <Button variant={variant}>{variant === 'destructive' ? 'Delete' : 'New task'}</Button>
          </Cell>
        ))}
      </Specimen>
      <Specimen id="sizes" title="Sizes" note="default is 32px tall">
        {SIZES.map((size) => (
          <Cell key={size} label={size}>
            <Button variant="primary" size={size}>
              <Plus data-icon="inline-start" />
              New task
            </Button>
          </Cell>
        ))}
        {ICON_SIZES.map((size) => (
          <Cell key={size} label={size}>
            <Button size={size} variant="secondary" aria-label="Settings">
              <Settings />
            </Button>
          </Cell>
        ))}
      </Specimen>
      <Specimen
        id="copy-icon"
        title="Copy icon button"
        note="Copies text and shows a check; a document's copy sits in the dialog head beside close (C27)"
        code={`<CopyIconButton text={report.content} label={label} testId="copy-markdown" />`}
      >
        <Cell label="dialog head">
          <CopyIconButton
            text={'## Export formats\n\nParquet halves the file size of CSV.'}
            label="Copy as Markdown"
            testId="copy-markdown-specimen"
          />
        </Cell>
      </Specimen>
      <Specimen
        id="states"
        title="States"
        note="A disabled primary turns stone, a disabled secondary keeps its fill; both drop to ink-3. A busy button says what it is doing"
        code={`<Button variant="primary" className={DIALOG_BUTTON} disabled>Create</Button>`}
      >
        <Cell label="trailing icon">
          <Button variant="secondary">
            <ArrowUpDown data-icon="inline-start" />
            Sort
            <ChevronDown data-icon="inline-end" />
          </Button>
        </Cell>
        <Cell label="secondary, disabled">
          <Button disabled>New task</Button>
        </Cell>
        <Cell label="dialog primary, disabled">
          <Button variant="primary" className={DIALOG_BUTTON} disabled>
            Create
          </Button>
        </Cell>
        <Cell label="click: spinner while busy">
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              window.setTimeout(() => setBusy(false), 1400);
            }}
          >
            {busy && <RingSpinner data-icon="inline-start" />}
            {busy ? 'Starting…' : 'Start task'}
          </Button>
        </Cell>
      </Specimen>
    </Section>
  );
}

export function BadgeSection() {
  return (
    <Section
      id="badge"
      title="Badge and chips"
      lede="Badges count and label. Status chips carry the five task states; tag chips carry the user's own colors. Never mix the two color sources."
    >
      <Specimen id="badge-variants" title="Badge variants">
        {(['default', 'secondary', 'outline', 'destructive', 'ghost'] as const).map((variant) => (
          <Cell key={variant} label={variant}>
            <Badge variant={variant}>{variant === 'destructive' ? '2 failed' : '12'}</Badge>
          </Cell>
        ))}
        <Cell label="count badge">
          <span className="inline-grid h-5 min-w-5 place-items-center rounded-full bg-(--count-badge) px-1.5 text-caption font-semibold text-(--count-badge-ink)">
            3
          </span>
        </Cell>
      </Specimen>
      <Specimen
        id="status-chip"
        title="Status chip"
        code={`<StatusChip tone="confirm">Awaiting confirmation</StatusChip>`}
      >
        {TONES.map(({ tone, label }) => (
          <Cell key={tone} label={tone}>
            <StatusChip tone={tone}>{label}</StatusChip>
          </Cell>
        ))}
      </Specimen>
    </Section>
  );
}

export function TooltipSection() {
  return (
    <Section
      id="tooltip"
      title="Tooltip and key caps"
      lede="Icon-only buttons explain themselves on hover and focus. Shortcuts ride inside the tooltip as key caps."
    >
      <Specimen
        id="hover-or-focus-the-buttons"
        title="Hover or focus the buttons"
        code={`<Tooltip>\n  <TooltipTrigger render={<Button size="icon" variant="ghost" />}>…</TooltipTrigger>\n  <TooltipContent>Search <Kbd>⌘K</Kbd></TooltipContent>\n</Tooltip>`}
      >
        {[
          { label: 'Search', icon: <Search />, keys: ['⌘', 'K'] },
          { label: 'New task', icon: <SquarePen />, keys: ['C'] },
          { label: 'Delete', icon: <Trash2 />, keys: ['⌫'] },
        ].map((item) => (
          <Tooltip key={item.label}>
            <TooltipTrigger render={<Button size="icon" variant="ghost" aria-label={item.label} />}>
              {item.icon}
            </TooltipTrigger>
            <TooltipContent>
              {item.label}
              <KbdGroup>
                {item.keys.map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </KbdGroup>
            </TooltipContent>
          </Tooltip>
        ))}
        <Cell label="inline key caps">
          <span className="text-ui text-content-secondary">
            Press <Kbd>⌘</Kbd> <Kbd>K</Kbd> to search
          </span>
        </Cell>
      </Specimen>
    </Section>
  );
}

export function InputSection() {
  const nameId = useId();
  const repoId = useId();
  const noteId = useId();
  const keyId = useId();
  const [name, setName] = useState('');
  const [query, setQuery] = useState('');
  return (
    <Section
      id="input"
      title="Inputs and forms"
      lede="Labels on top, help below, one narrow column, the primary button on the right. Errors say what is wrong and how to fix it."
    >
      <Specimen id="fields" title="Fields">
        <Cell label="default">
          <Input
            aria-label="Task name"
            className={`${FORM_CONTROL_CLS} w-60`}
            placeholder="Name this task"
          />
        </Cell>
        <Cell label="disabled">
          <Input className={`${FORM_CONTROL_CLS} w-60`} value="main" disabled readOnly />
        </Cell>
        <Cell label="search field (V41)">
          <SearchField className="w-72">
            <SearchInput
              aria-label="Search tasks"
              placeholder="Search tasks"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </SearchField>
        </Cell>
      </Specimen>
      <Specimen
        id="form"
        title="Form"
        note="FormStack, FormField, FormActions"
        code={`<FormStack>\n  <FormField label="Task name" htmlFor="name" help="…"><Input … /></FormField>\n  <FormActions primary={{ label: 'Create' }} secondary={{ label: 'Cancel', onClick }} />\n</FormStack>`}
      >
        <FormStack className="w-full">
          <FormField
            label="Task name"
            htmlFor={nameId}
            help="Shown on the card and in notifications."
          >
            <Input
              id={nameId}
              className={FORM_CONTROL_CLS}
              placeholder="Fix the flaky login test"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </FormField>
          <FormField label="Repository" htmlFor={repoId}>
            <Input id={repoId} className={FORM_CONTROL_CLS} defaultValue="xiechimon/cairn" />
          </FormField>
          <FormField label="Notes" htmlFor={noteId} help="Optional. The agent reads this first.">
            <Textarea
              id={noteId}
              className="text-ui md:text-ui"
              placeholder="What does done look like?"
            />
          </FormField>
          <Field data-invalid="">
            <FieldLabel htmlFor={keyId} className="text-ui font-medium text-foreground">
              API key
            </FieldLabel>
            <Input id={keyId} className={FORM_CONTROL_CLS} defaultValue="sk-" aria-invalid />
            <FieldError className="text-ui">This key is too short. Paste the whole key.</FieldError>
          </Field>
          <FormActions
            primary={{ label: 'Create task', disabled: name.trim() === '' }}
            secondary={{ label: 'Cancel', onClick: () => setName('') }}
          />
        </FormStack>
      </Specimen>
    </Section>
  );
}

export function ChoiceSection() {
  const [model, setModel] = useState('sonnet');
  const [checks, setChecks] = useState({ tests: true, lint: false });
  const [notify, setNotify] = useState(true);
  const [view, setView] = useState<'list' | 'grid' | 'board'>('board');
  const [frequency, setFrequency] = useState<'daily' | 'weekly' | 'monthly'>('weekly');
  const [repeat, setRepeat] = useState<'daily' | 'weekly' | 'monthly' | 'yearly'>('weekly');
  const [tab, setTab] = useState<'overview' | 'memory' | 'permissions'>('overview');
  const all = checks.tests && checks.lint;
  const some = checks.tests || checks.lint;
  return (
    <Section
      id="choice"
      title="Selection"
      lede="Select for one value from a list, segmented controls for two to four, checkboxes and switches for on or off."
    >
      <Specimen
        id="select"
        title="Select"
        code={`<Select value={v} onValueChange={…}>\n  <SelectTrigger><SelectValue /></SelectTrigger>\n  <SelectContent>…</SelectContent>\n</Select>`}
      >
        <Cell label="model">
          <Select
            value={model}
            onValueChange={(next) => {
              if (next !== null) setModel(next);
            }}
          >
            <SelectTrigger className="w-60" aria-label="Model">
              <SelectValue>{MODELS.find((m) => m.value === model)?.label}</SelectValue>
            </SelectTrigger>
            <SelectContent aria-label="Model">
              {MODELS.map((m) => (
                <SelectItem key={m.value} value={m.value}>
                  {m.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Cell>
      </Specimen>
      <Specimen
        id="checkbox-and-switch"
        title="Checkbox and switch"
        note="The label is the hit area"
      >
        <div className="flex flex-col gap-3">
          <ChoiceRow
            label="Run all checks"
            control={(id) => (
              <Checkbox
                id={id}
                checked={all}
                indeterminate={some && !all}
                onCheckedChange={(on) => setChecks({ tests: on, lint: on })}
              />
            )}
          />
          <div className="flex flex-col gap-3 pl-6">
            <ChoiceRow
              label="Tests"
              control={(id) => (
                <Checkbox
                  id={id}
                  checked={checks.tests}
                  onCheckedChange={(on) => setChecks((c) => ({ ...c, tests: on }))}
                />
              )}
            />
            <ChoiceRow
              label="Lint"
              control={(id) => (
                <Checkbox
                  id={id}
                  checked={checks.lint}
                  onCheckedChange={(on) => setChecks((c) => ({ ...c, lint: on }))}
                />
              )}
            />
          </div>
          <ChoiceRow
            label="Deploy (needs a machine)"
            disabled
            control={(id) => <Checkbox id={id} disabled />}
          />
        </div>
        <div className="flex flex-col gap-4">
          <ChoiceRow
            label="Notify me when a task needs me"
            control={(id) => <ToggleSwitch id={id} checked={notify} onCheckedChange={setNotify} />}
          />
          <ChoiceRow
            label="Auto-merge when checks pass"
            control={(id) => <ToggleSwitch id={id} defaultChecked />}
          />
          <ChoiceRow
            label="Disabled"
            disabled
            control={(id) => <ToggleSwitch id={id} disabled />}
          />
        </div>
      </Specimen>
      <Specimen
        id="segmented"
        title="Segmented"
        note="SegmentedRadio picks a value, SegmentedTabs switches a view"
        code={`<SegmentedRadio label="Frequency" value={v} onChange={set} options={[…]} />\n<SegmentedTabs value={v} onChange={set} options={[…]} slide />`}
      >
        <Cell label="radio, text">
          <SegmentedRadio
            label="Frequency"
            value={frequency}
            onChange={setFrequency}
            options={[
              { value: 'daily', label: 'Daily' },
              { value: 'weekly', label: 'Weekly' },
              { value: 'monthly', label: 'Monthly' },
            ]}
          />
        </Cell>
        <Cell label="radio, icons">
          <SegmentedRadio
            label="View"
            value={view}
            onChange={setView}
            options={[
              { value: 'list', icon: <ListLines />, ariaLabel: 'List' },
              { value: 'grid', icon: <Grid2x2 />, ariaLabel: 'Grid' },
              { value: 'board', icon: <Kanban />, ariaLabel: 'Board' },
            ]}
          />
        </Cell>
        <Cell label="radio, wrapped: the 8px corner, not the pill">
          <SegmentedRadio
            label="Repeat"
            value={repeat}
            onChange={setRepeat}
            className="grid h-auto w-64 grid-cols-2 [&_button]:w-full"
            options={[
              { value: 'daily', label: 'Daily' },
              { value: 'weekly', label: 'Weekly' },
              { value: 'monthly', label: 'Monthly' },
              { value: 'yearly', label: 'Yearly' },
            ]}
          />
        </Cell>
        <Cell label="tabs, sliding pill">
          <SegmentedTabs
            label="Agent"
            value={tab}
            onChange={setTab}
            slide
            options={[
              { value: 'overview', label: 'Overview' },
              { value: 'memory', label: 'Memory' },
              { value: 'permissions', label: 'Permissions' },
            ]}
          />
        </Cell>
      </Specimen>
    </Section>
  );
}
