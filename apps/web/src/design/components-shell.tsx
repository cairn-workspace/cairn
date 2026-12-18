import type { TeamRoutingSettings } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cn } from 'cn';
import { Archive, CalendarClock, FolderGit2, Inbox, LayoutGrid } from 'lucide-react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { DRAWER_SECTION_LABEL } from '../board/drawer-rows.js';
import { BrandGlyph } from '../components/brand-glyph.js';
import { ListCard, ListRow } from '../components/list-card.js';
import { NoticeBanner } from '../components/notice-banner.js';
import { SettingsDangerZone } from '../components/settings-list.js';
import { PhoneTabBar } from '../components/shell/phone-tab-bar.js';
import { ArchivedProjectCard, ProjectCard } from '../components/shell/project-card.js';
import { SidebarNavRow } from '../components/shell/sidebar-nav-row.js';
import {
  SidebarProjectGroupHeader,
  SidebarProjectRow,
} from '../components/shell/sidebar-project.js';
import { Button } from '../components/ui/button.js';
import { toastSuccess } from '../components/ui/toaster.js';
import type { ModelOption } from '../fixtures/records.js';
import { RoleRoutingMatrix } from '../resources/role-routing-matrix.js';
import { Greeting } from './prototypes/greeting.js';
import { Section, Specimen } from './specimen.js';

export function SidebarSection() {
  const [active, setActive] = useState('cairn');
  const [sideOpen, setSideOpen] = useState(true);
  return (
    <Section
      id="sidebar"
      title="Sidebar parts"
      lede="The sidebar sits on the window: the pinned Coordinator entry with the needs-you count, the Projects section label, Rex capsule rows of one height with a bare glyph (no tile), owner-made groups under a caption label that fold to a count, an ochre dot when a task waits on the owner and a spinner while one runs."
    >
      <Specimen
        id="sidebar"
        title="Sidebar"
        note="Click a project"
        stage="canvas"
        code={`<SidebarNavRow icon={<BrandGlyph />} label="Coordinator" count={2} status="2 items waiting on you" active />\n<h2 className={DRAWER_SECTION_LABEL}>Projects</h2>\n<SidebarProjectRow name="cairn" waiting="A task is waiting on you" />\n<SidebarProjectRow name="api-latency" working />\n<SidebarProjectGroupHeader name="Side projects" count={1} expanded onToggle={toggle} spaced />\n<SidebarProjectRow name="site" />`}
      >
        <div className="flex w-60 flex-col gap-0.5 px-2 py-1">
          <SidebarNavRow
            icon={<BrandGlyph />}
            label="Coordinator"
            count={2}
            status="2 items waiting on you"
            active={active === 'coordinator'}
            onClick={() => setActive('coordinator')}
          />
          <h2 className={cn(DRAWER_SECTION_LABEL, 'mt-2.5')}>Projects</h2>
          <SidebarProjectRow
            name="cairn"
            icon="mountain"
            waiting="A task is waiting on you"
            status="Needs you · Approve the plan"
            active={active === 'cairn'}
            onClick={() => setActive('cairn')}
          />
          <SidebarProjectRow
            name="api-latency"
            working
            status="1 in progress"
            active={active === 'api'}
            onClick={() => setActive('api')}
          />
          <SidebarProjectGroupHeader
            name="Side projects"
            count={1}
            spaced
            expanded={sideOpen}
            onToggle={() => setSideOpen((open) => !open)}
          />
          {sideOpen && (
            <SidebarProjectRow
              name="site"
              active={active === 'site'}
              onClick={() => setActive('site')}
            />
          )}
        </div>
      </Specimen>
    </Section>
  );
}

export function ProjectsSection() {
  const [tab, setTab] = useState('coordinator');
  return (
    <Section
      id="projects-lists"
      title="Project card, list rows and phone tab bar"
      lede="The Projects page card, the shared list row used by Library and settings lists, and the phone tab bar with an inbox badge."
    >
      <Specimen
        id="project-cards"
        title="Project cards"
        stage="canvas"
        code={`<ProjectCard name="cairn" tone={0} repo="xiechimon/cairn" created="Oct 2" goal="…" waiting={2} running={2} threads={11} merged={34} />`}
      >
        <div className="grid w-full max-w-190 grid-cols-1 gap-3 md:grid-cols-2">
          <ProjectCard
            name="cairn"
            tone={0}
            icon="mountain"
            color="moss"
            repo="xiechimon/cairn"
            created="Oct 2"
            goal="Make Cairn a self-hostable agent team that works through a backlog while you sleep and brings back only what needs you."
            waiting={2}
            running={2}
            threads={11}
            merged={34}
            onOpen={() => toastSuccess('cairn opened')}
          />
          <ProjectCard
            name="api-latency"
            tone={2}
            icon="server"
            color="slate"
            repo="xiechimon/api"
            created="Oct 19"
            goal="Bring p95 latency under 200 ms across the whole API."
            waiting={0}
            running={0}
            threads={3}
            merged={1}
          />
          <ArchivedProjectCard name="old-site" tone={5} note="Archived Oct 28 · 8 threads" />
        </div>
      </Specimen>
      <Specimen
        id="list-rows"
        title="List rows"
        stage="canvas"
        code={`<ListCard>\n  <ListRow icon={<FileText />} title="plan-b2.md" subtitle="Coordinator · 12 KB" trailing="2h ago" />\n</ListCard>`}
      >
        <ListCard className="w-full max-w-130">
          <ListRow
            icon={<Inbox className="size-5" />}
            title="batch-b2-plan.md"
            subtitle="Coordinator · 12 KB"
            trailing="2h ago"
          />
          <ListRow
            icon={<FolderGit2 className="size-5" />}
            title="screenshots"
            subtitle="Thread 2235 · 6 files"
            trailing="Yesterday"
          />
          <ListRow
            icon={<CalendarClock className="size-5" />}
            title="weekly-report.md"
            subtitle="Scheduled task · 3 KB"
            trailing="Oct 27"
          />
        </ListCard>
      </Specimen>
      <Specimen
        id="phone-tab-bar"
        title="Phone tab bar"
        note="62px, badge counts what waits on you"
        stage="canvas"
        code={`<PhoneTabBar active="inbox" tabs={[{ id: 'inbox', label: 'Inbox', icon: <Inbox />, badge: 2 }]} />`}
      >
        <div className="w-93.75 overflow-hidden rounded-(--radius-card) bg-background shadow-(--e1)">
          <PhoneTabBar
            active={tab}
            onChange={setTab}
            tabs={[
              { id: 'inbox', label: 'Inbox', icon: <Inbox className="size-5" />, badge: 2 },
              {
                id: 'coordinator',
                label: 'Coordinator',
                icon: <BrandGlyph className="size-5" />,
              },
              { id: 'projects', label: 'Projects', icon: <LayoutGrid className="size-5.5" /> },
            ]}
          />
        </div>
      </Specimen>
      <Specimen
        id="settings-danger-zone"
        title="Settings danger zone"
        note="The existing SettingsDangerZone row with the danger outline"
        stage="canvas"
        code={`<SettingsDangerZone label="Delete project" actionLabel="Delete…" className="ring-danger-line" />`}
      >
        <div className="flex w-full max-w-170 flex-col gap-3">
          <SettingsDangerZone
            className="ring-danger-line"
            label="Delete project"
            actionLabel="Delete…"
          />
        </div>
      </Specimen>
    </Section>
  );
}

export function CoordinatorStreamSection() {
  return (
    <Section
      id="coordinator"
      title="Coordinator stream parts"
      lede="The pieces around the thread cards: the greeting and the archived banner that replaces the composer."
    >
      <Specimen
        id="stream-header"
        title="Stream header"
        note="The greeting line that opens the Coordinator home"
        code={`<Greeting since="Since last night">Morning, ian.</Greeting>`}
      >
        <div className="flex w-full max-w-170 flex-col gap-3">
          <Greeting since="Since last night">Morning, ian.</Greeting>
        </div>
      </Specimen>
      <Specimen
        id="archived-banner"
        title="Archived banner"
        code={`<NoticeBanner tone="waiting" icon={Archive} title="This project is archived." actions={<Button size="sm">Unarchive</Button>} />`}
      >
        <div className="w-full max-w-170">
          <NoticeBanner
            tone="waiting"
            icon={Archive}
            title="This project is archived."
            body="Threads are read-only and scheduled tasks are paused."
            actions={
              <Button size="sm" onClick={() => toastSuccess('Unarchived')}>
                Unarchive
              </Button>
            }
          />
        </div>
      </Specimen>
    </Section>
  );
}

const SPECIMEN_ROUTING_SETTINGS: TeamRoutingSettings = {
  rules: [
    {
      id: 'spec-coord',
      teamId: 't1',
      use: 'coordinator',
      provider: 'anthropic',
      modelId: 'claude-opus-4-5',
      thinkingLevel: 'high',
      machineId: null,
      requiredCapabilities: null,
      seededFromAgentId: null,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'spec-session',
      teamId: 't1',
      use: 'session',
      provider: 'gone-proxy',
      modelId: 'glm-5.3',
      thinkingLevel: null,
      machineId: null,
      requiredCapabilities: null,
      seededFromAgentId: null,
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  policies: [],
};

const SPECIMEN_ROUTING_OPTIONS: ModelOption[] = [
  {
    runtime: 'claude-code',
    provider: 'anthropic',
    providerLabel: 'Claude Code',
    modelId: 'claude-opus-4-5',
    modelName: 'Claude Opus 4.5',
    thinkingLevels: ['low', 'medium', 'high'],
    thinkingDefault: 'high',
    coordinatorThinkingLevels: ['low', 'medium', 'high'],
    coordinatorThinkingDefault: 'high',
  },
  {
    runtime: 'openai-compat',
    provider: 'openai',
    providerLabel: 'OpenAI',
    modelId: 'gpt-5.2',
    modelName: 'GPT-5.2',
    thinkingLevels: ['medium', 'high'],
    thinkingDefault: 'medium',
  },
];

const SPECIMEN_QUERY_CLIENT = new QueryClient();

export function RoutingSection() {
  const [settings, setSettings] = useState<TeamRoutingSettings>(SPECIMEN_ROUTING_SETTINGS);
  return (
    <Section
      id="routing"
      title="Role routing matrix"
      lede="Each role picks its default model and thinking level inline. Unavailable models highlight with an amber notice and a one-click replace button."
    >
      <Specimen
        id="routing-nodes"
        title="Role routing matrix"
        stage="sheet"
        code={`<RoleRoutingMatrix settings={settings} targets={targets} options={options} onSave={save} fixer={fixer} />`}
      >
        <QueryClientProvider client={SPECIMEN_QUERY_CLIENT}>
          <MemoryRouter>
            <div className="flex w-full max-w-170 flex-col gap-4">
              <RoleRoutingMatrix
                settings={settings}
                targets={[]}
                options={SPECIMEN_ROUTING_OPTIONS}
                fixer={{ pendingUse: null, apply: () => {} }}
                onSave={(use, body) =>
                  setSettings((prev) => ({
                    ...prev,
                    rules: [
                      ...prev.rules.filter((r) => r.use !== use),
                      {
                        id: `spec-${use}`,
                        teamId: 't1',
                        use,
                        provider: body.provider,
                        modelId: body.modelId,
                        thinkingLevel: body.thinkingLevel,
                        machineId: null,
                        requiredCapabilities: null,
                        seededFromAgentId: null,
                        createdAt: 1,
                        updatedAt: 2,
                      },
                    ],
                  }))
                }
              />
            </div>
          </MemoryRouter>
        </QueryClientProvider>
      </Specimen>
    </Section>
  );
}
