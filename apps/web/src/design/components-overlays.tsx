import {
  ChevronDown,
  Copy,
  EllipsisVertical,
  ExternalLink,
  Folder,
  Play,
  SearchIcon,
  SquarePen,
  TextSelect,
  Trash2,
} from 'lucide-react';
import { useId, useState } from 'react';
import { FIELD_INPUT, FIELD_SHOWN } from '../components/filter-picker.js';
import { FORM_CONTROL_CLS, FormField, FormStack } from '../components/form-layout.js';
import {
  KeyedMenuCheckboxItem,
  KeyedMenuContent,
  KeyedMenuItem,
  KeyedMenuRadioItem,
  KeyedMenuSubContent,
  KeyedMenuSubTrigger,
} from '../components/menu-keys.js';
import { AlertDialogActions, AlertDialogShell } from '../components/ui/alert-dialog-shell.js';
import { Button } from '../components/ui/button.js';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '../components/ui/context-menu.js';
import { DIALOG_BUTTON, DialogShell, type DialogSize } from '../components/ui/dialog-shell.js';
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Input } from '../components/ui/input.js';
import { Kbd } from '../components/ui/kbd.js';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '../components/ui/popover.js';
import { toast, toastError, toastSuccess } from '../components/ui/toaster.js';
import { Cell, Section, Specimen } from './specimen.js';

const DIALOG_COPY: Record<DialogSize, { title: string; use: string }> = {
  s: { title: 'Rename key', use: 'Keys, confirmations, short forms' },
  m: { title: 'New schedule', use: 'Most new-entity forms' },
  l: { title: 'Add machine', use: 'Multi-step flows and long lists' },
};

export function MenuSection() {
  const [sort, setSort] = useState('updated');
  const [showDone, setShowDone] = useState(true);
  const [last, setLast] = useState<string | null>(null);
  return (
    <Section
      id="menu"
      title="Menu"
      lede="One menu surface for dropdowns, selects and popovers. Rows are 32px with concentric corners. Every row carries one letter on the right; pressing it while the menu is open runs the row. Rows that ask before acting end in an ellipsis; danger rows go red."
    >
      <Specimen
        id="dropdown-menu"
        title="Dropdown menu"
        note={
          last == null
            ? "Open it with a click or the keyboard, then press a row's letter"
            : `Last picked: ${last}`
        }
        stage="canvas"
        code={`<DropdownMenu>\n  <DropdownMenuTrigger render={<Button />}>Actions</DropdownMenuTrigger>\n  <KeyedMenuContent>\n    <KeyedMenuItem shortcut="E">Edit</KeyedMenuItem>\n    <KeyedMenuItem shortcut="D" confirms variant="destructive">Delete</KeyedMenuItem>\n  </KeyedMenuContent>\n</DropdownMenu>`}
      >
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="secondary" />}>
            Task actions
            <ChevronDown data-icon="inline-end" />
          </DropdownMenuTrigger>
          <KeyedMenuContent className="w-56" data-testid="gallery-task-menu">
            <DropdownMenuGroup>
              <KeyedMenuItem shortcut="E" onClick={() => setLast('Edit')}>
                <SquarePen />
                Edit
              </KeyedMenuItem>
              <KeyedMenuItem shortcut="U" onClick={() => setLast('Duplicate')}>
                <Copy />
                Duplicate
              </KeyedMenuItem>
              <DropdownMenuSub>
                <KeyedMenuSubTrigger shortcut="M">
                  <Folder />
                  Move to project
                </KeyedMenuSubTrigger>
                <KeyedMenuSubContent>
                  {[
                    ['cairn', 'C'],
                    ['web', 'W'],
                    ['scripts', 'S'],
                  ].map(([p, key]) => (
                    <KeyedMenuItem key={p} shortcut={key} onClick={() => setLast(`Move to ${p}`)}>
                      {p}
                    </KeyedMenuItem>
                  ))}
                </KeyedMenuSubContent>
              </DropdownMenuSub>
              <KeyedMenuItem shortcut="G" onClick={() => setLast('Open in GitHub')}>
                <ExternalLink />
                Open in GitHub
              </KeyedMenuItem>
              <KeyedMenuItem shortcut="R" disabled reason="Running">
                <Play />
                Run now
              </KeyedMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <KeyedMenuItem
              shortcut="D"
              confirms
              variant="destructive"
              onClick={() => setLast('Delete')}
            >
              <Trash2 />
              Delete
            </KeyedMenuItem>
          </KeyedMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" />}>
            View options
            <ChevronDown data-icon="inline-end" />
          </DropdownMenuTrigger>
          <KeyedMenuContent className="w-52">
            <DropdownMenuGroup>
              <DropdownMenuLabel>Sort by</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={sort} onValueChange={(v) => setSort(String(v))}>
                <KeyedMenuRadioItem value="updated" shortcut="L">
                  Last updated
                </KeyedMenuRadioItem>
                <KeyedMenuRadioItem value="created" shortcut="C">
                  Created
                </KeyedMenuRadioItem>
                <KeyedMenuRadioItem value="title" shortcut="T">
                  Title
                </KeyedMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <KeyedMenuCheckboxItem checked={showDone} shortcut="S" onCheckedChange={setShowDone}>
              Show done tasks
            </KeyedMenuCheckboxItem>
          </KeyedMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" />}>
            Label filter
            <ChevronDown data-icon="inline-end" />
          </DropdownMenuTrigger>
          <KeyedMenuContent className="w-52" data-testid="gallery-label-menu">
            <div className={FIELD_SHOWN}>
              <SearchIcon aria-hidden className="size-4 flex-none text-foreground" />
              <input
                aria-label="Filter labels"
                placeholder="Filter labels"
                className={FIELD_INPUT}
              />
            </div>
            {[
              ['bug', 'B'],
              ['docs', 'D'],
              ['feature', 'F'],
            ].map(([name, key]) => (
              <KeyedMenuItem key={name} shortcut={key} onClick={() => setLast(`Label ${name}`)}>
                {name}
              </KeyedMenuItem>
            ))}
          </KeyedMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="More" />}>
            <EllipsisVertical />
          </DropdownMenuTrigger>
          <KeyedMenuContent>
            <KeyedMenuItem shortcut="L" onClick={() => setLast('Copy link')}>
              Copy link
            </KeyedMenuItem>
            <KeyedMenuItem shortcut="A" onClick={() => setLast('Archive')}>
              Archive
            </KeyedMenuItem>
          </KeyedMenuContent>
        </DropdownMenu>
      </Specimen>
      <Specimen
        id="context-menu"
        title="Press menu"
        note="Right-click, or long-press on touch. Rows grow to 44px under a coarse pointer"
        stage="canvas"
        code={`<ContextMenu>\n  <ContextMenuTrigger render={<div>…</div>} />\n  <ContextMenuContent aria-label="Reply actions">\n    <ContextMenuItem>Copy</ContextMenuItem>\n  </ContextMenuContent>\n</ContextMenu>`}
      >
        <ContextMenu>
          <ContextMenuTrigger
            render={
              <div className="rounded-(--radius-control) border border-dashed border-border px-4 py-6 text-ui text-content-secondary" />
            }
          >
            Press here for the reply menu
          </ContextMenuTrigger>
          <ContextMenuContent aria-label="Reply actions">
            <ContextMenuItem onClick={() => setLast('Copy')}>
              <Copy />
              Copy
            </ContextMenuItem>
            <ContextMenuItem onClick={() => setLast('Select text')}>
              <TextSelect />
              Select text
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </Specimen>
      <Specimen
        id="popover"
        title="Popover"
        note="For a small panel anchored to its trigger"
        stage="canvas"
      >
        <Popover>
          <PopoverTrigger render={<Button variant="secondary" />}>Machine status</PopoverTrigger>
          <PopoverContent align="start" className="w-72 gap-3">
            <PopoverHeader className="gap-1">
              <PopoverTitle className="flex items-center gap-2 text-ui font-semibold">
                <span className="size-2 flex-none rounded-full bg-running" />
                omarchy
                <span className="ml-auto text-ui font-medium text-running-text">Online</span>
              </PopoverTitle>
              <PopoverDescription className="text-ui text-content-secondary">
                Linux · last seen just now
              </PopoverDescription>
            </PopoverHeader>
            <dl className="m-0 grid grid-cols-2 gap-x-3 gap-y-1.5 border-t border-border pt-3 text-ui">
              <dt className="text-content-secondary">Running</dt>
              <dd className="m-0 text-right tabular-nums">2 tasks</dd>
              <dt className="text-content-secondary">Heartbeat</dt>
              <dd className="m-0 text-right tabular-nums">every 15s</dd>
            </dl>
          </PopoverContent>
        </Popover>
      </Specimen>
    </Section>
  );
}

export function DialogSection() {
  const [open, setOpen] = useState<DialogSize | null>(null);
  const [confirm, setConfirm] = useState(false);
  const nameId = useId();
  const close = () => setOpen(null);
  return (
    <Section
      id="dialog"
      title="Dialog"
      lede="Three widths on a light dim backdrop, an 18px title, one scrolling body and a split footer: hint on the left, actions on the right."
    >
      <Specimen
        id="sizes-2"
        title="Sizes"
        code={`<DialogShell open={open} onClose={close} size="m" title="New schedule"\n  hint="Runs in your time zone"\n  footer={<><Button className={DIALOG_BUTTON}>Cancel</Button><Button variant="primary" className={DIALOG_BUTTON}>Create</Button></>}>\n  …\n</DialogShell>`}
      >
        {(['s', 'm', 'l'] as const).map((size) => (
          <Cell key={size} label={`${size.toUpperCase()} · ${DIALOG_COPY[size].use}`}>
            <Button variant="secondary" onClick={() => setOpen(size)}>
              Open {size.toUpperCase()}
            </Button>
          </Cell>
        ))}
      </Specimen>
      <Specimen
        id="confirm"
        title="Confirm"
        note="Destructive actions confirm first; never delete directly"
        code={`<AlertDialogShell open={open} onClose={close} title="Delete this task?" ariaLabel="Delete task"\n  footer={<AlertDialogActions cancelLabel="Cancel" confirmLabel="Delete" onCancel={close} onConfirm={…} />}>…</AlertDialogShell>`}
      >
        <Button variant="destructive" onClick={() => setConfirm(true)}>
          <Trash2 data-icon="inline-start" />
          Delete task
        </Button>
      </Specimen>
      {open != null && (
        <DialogShell
          open
          onClose={close}
          size={open}
          title={DIALOG_COPY[open].title}
          subtitle={open === 'l' ? 'Step 1 of 3 · Name the machine' : undefined}
          hint={
            <>
              Press <Kbd>Esc</Kbd> to close
            </>
          }
          footer={
            <>
              <Button variant="secondary" className={DIALOG_BUTTON} onClick={close}>
                Cancel
              </Button>
              <Button
                variant="primary"
                className={DIALOG_BUTTON}
                onClick={() => {
                  close();
                  toastSuccess(`${DIALOG_COPY[open].title} saved`);
                }}
              >
                {open === 'l' ? 'Continue' : 'Save'}
              </Button>
            </>
          }
        >
          <FormStack>
            <FormField label="Name" htmlFor={nameId} help="You can change this later.">
              <Input id={nameId} className={FORM_CONTROL_CLS} defaultValue="omarchy" />
            </FormField>
          </FormStack>
        </DialogShell>
      )}
      <AlertDialogShell
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Delete this task?"
        ariaLabel="Delete task"
        size="s"
        footer={
          <AlertDialogActions
            cancelLabel="Cancel"
            confirmLabel="Delete"
            onCancel={() => setConfirm(false)}
            onConfirm={() => {
              setConfirm(false);
              toast('Task deleted', {
                action: { label: 'Undo', onClick: () => toastSuccess('Task restored') },
              });
            }}
          />
        }
      >
        <p className="m-0 text-ui text-content-secondary">
          The branch and its pull request stay on GitHub. The conversation and plan are removed.
        </p>
      </AlertDialogShell>
    </Section>
  );
}

export function ToastSection() {
  return (
    <Section
      id="toast"
      title="Toast"
      lede="Light feedback after an action, bottom left. Failures say what went wrong; anything undoable offers Undo."
    >
      <Specimen
        id="kinds"
        title="Kinds"
        code={`toastSuccess('Saved')\ntoastError('Could not save', error)\ntoast('Task deleted', { action: { label: 'Undo', onClick } })`}
      >
        <Cell label="success">
          <Button variant="secondary" onClick={() => toastSuccess('Settings saved')}>
            Save
          </Button>
        </Cell>
        <Cell label="error with reason">
          <Button
            variant="secondary"
            onClick={() =>
              toastError(
                'Could not start the task',
                new Error('No machine is online. Start the daemon and retry.'),
              )
            }
          >
            Start task
          </Button>
        </Cell>
        <Cell label="with action">
          <Button
            variant="secondary"
            onClick={() =>
              toast('Moved to Done', {
                action: { label: 'Undo', onClick: () => toastSuccess('Moved back') },
              })
            }
          >
            Mark done
          </Button>
        </Cell>
      </Specimen>
    </Section>
  );
}
