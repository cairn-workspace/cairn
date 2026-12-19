import { GitPullRequest } from 'lucide-react';
import { useState } from 'react';
import { ListCard } from '../../src/components/list-card.js';
import { SegmentedRadio } from '../../src/components/segmented.js';
import { TaskRelationLine } from '../../src/components/thread/task-relation-line.js';
import { TaskRow } from '../../src/components/thread/task-row.js';
import { Button } from '../../src/components/ui/button.js';
import { toastSuccess } from '../../src/components/ui/toaster.js';
import { NextSteps } from './prototypes/next-steps.js';
import { PermissionCard, type PermissionChoice } from './prototypes/permission-card.js';
import { PlanApproval } from './prototypes/plan-approval.js';
import { ScheduledTaskRow } from './prototypes/scheduled-task-row.js';
import { UsageStrip } from './prototypes/usage-strip.js';
import { Section, Specimen } from './specimen.js';

export function PermissionSection() {
  const [resolution, setResolution] = useState<PermissionChoice | null>(null);
  return (
    <Section
      id="permission"
      title="Permission card"
      lede="The card the agent puts in the stream when it needs a decision: ochre-outlined until answered, then folds to one line."
    >
      <Specimen
        id="permission-card"
        title="Permission card"
        note={resolution == null ? 'Pending' : 'Resolved'}
        stage="canvas"
        code={`<PermissionCard\n  title="Allow this command on omarchy?"\n  command={'$ pnpm db:migrate'}\n  help="Writes to the self-use database."\n  alwaysLabel="Always allow in this project"\n  resolution={null}\n  onChoose={(choice) => ...}\n/>`}
      >
        <div className="flex w-full max-w-130 flex-col gap-4">
          <PermissionCard
            title="Allow this command on omarchy?"
            command={
              '$ pnpm db:migrate\n+ ALTER TABLE thread ADD COLUMN owner_hint text;\n+ ALTER TABLE thread ADD COLUMN handoff_note text;'
            }
            help="Writes to the self-use database."
            alwaysLabel="Always allow in this project"
            resolution={resolution}
            resolvedBy="ian"
            resolvedAt="just now"
            onChoose={setResolution}
          />
          <div>
            <Button size="sm" variant="secondary" onClick={() => setResolution(null)}>
              Reset
            </Button>
          </div>
        </div>
      </Specimen>
      <Specimen
        id="permission-card-resolved-variants"
        title="Permission card, resolved variants"
        stage="canvas"
        className="flex-col"
      >
        {(['once', 'deny', 'always'] as const).map((choice) => (
          <PermissionCard
            key={choice}
            className="max-w-130"
            title=""
            command="pnpm db:migrate"
            alwaysLabel=""
            resolution={choice}
            resolvedBy="ian"
            resolvedAt="just now"
          />
        ))}
      </Specimen>
    </Section>
  );
}

export function PlanSection() {
  const [approved, setApproved] = useState(false);
  return (
    <Section
      id="plan"
      title="Plan approval, usage and next steps"
      lede="The plan approval row, then the usage strip and next steps that close a thread detail."
    >
      <Specimen
        id="plan-approval"
        title="Plan approval"
        note={approved ? 'Approved' : 'Waiting for approval'}
        stage="canvas"
        code={`<PlanApproval approved={false} onApprove={...} onEdit={...} />`}
      >
        <div className="flex w-full max-w-130 flex-col gap-3">
          <PlanApproval
            approved={approved}
            approvedText="Approved by ian · reading schedule-runner.ts"
            onApprove={() => setApproved(true)}
            onEdit={() => toastSuccess('Plan editor opened')}
          />
          <div>
            <Button size="sm" variant="secondary" onClick={() => setApproved(false)}>
              Reset
            </Button>
          </div>
        </div>
      </Specimen>
      <Specimen
        id="usage-strip-and-next-steps"
        title="Usage strip and next steps"
        stage="canvas"
        code={`<UsageStrip cost="$1.42" tokens="212k" cached="91%" duration="6m 02s" model="Opus 5.5" machine="omarchy" />`}
      >
        <div className="flex w-full max-w-130 flex-col gap-4">
          <UsageStrip
            cost="$1.42"
            tokens="212k"
            cached="91%"
            duration="6m 02s"
            model="Opus 5.5"
            machine="omarchy"
          />
          <NextSteps
            steps={[
              {
                label: 'Review PR',
                icon: <GitPullRequest />,
                onClick: () => toastSuccess('Review opened'),
              },
              { label: 'Update base' },
              { label: 'Ship' },
            ]}
          />
        </div>
      </Specimen>
    </Section>
  );
}

export function ScheduledSection() {
  const [trigger, setTrigger] = useState('weekly');
  return (
    <Section
      id="scheduled"
      title="Scheduled task row"
      lede="One row per scheduled task: a still clock mark, name, trigger and next run, and a state tag. Active runs; Paused waits; Auto-disabled needs your attention."
    >
      <Specimen
        id="row-states"
        title="Row states"
        stage="canvas"
        code={`<ScheduledTaskRow name="Nightly e2e sweep" trigger="Daily at 02:00" next="Sat Nov 1, 02:00" state="active" />`}
      >
        <ListCard className="w-full max-w-130">
          <ScheduledTaskRow
            name="Nightly e2e sweep"
            trigger="Daily at 02:00"
            next="Sat Nov 1, 02:00"
            state="active"
          />
          <ScheduledTaskRow name="Dependency bump" trigger="Weekly · Mon 09:00" state="paused" />
          <ScheduledTaskRow name="Flip detector" trigger="Hourly" state="disabled" />
        </ListCard>
      </Specimen>
      <Specimen
        id="trigger"
        title="Trigger"
        note="The existing segmented control picks how a task repeats"
        stage="canvas"
        code={`<SegmentedRadio label="Trigger" value={trigger} onChange={setTrigger} options={[{ value: 'daily', label: 'Daily' }]} />`}
      >
        <SegmentedRadio
          label="Trigger"
          value={trigger}
          onChange={setTrigger}
          options={[
            { value: 'once', label: 'Once' },
            { value: 'hourly', label: 'Hourly' },
            { value: 'daily', label: 'Daily' },
            { value: 'weekdays', label: 'Weekdays' },
            { value: 'weekly', label: 'Weekly' },
            { value: 'cron', label: 'Custom cron' },
          ]}
        />
      </Specimen>
    </Section>
  );
}

export function TaskRowSection() {
  return (
    <Section
      id="task-row"
      title="Task row"
      lede="A row in the Tasks panel: status glyph, title and age, then the status word with what is waiting, then where to act. A row the owner can mark done leads with the checkbox; any other row leads with one quiet glyph in the same spot whose tooltip says why. Only rows waiting on the owner add an action line."
    >
      <Specimen
        id="task-row"
        title="Task row"
        stage="canvas"
        code="<TaskRow title glyph why word what where age waiting onOpen />"
      >
        <div className="flex w-full max-w-110 flex-col">
          <TaskRow
            title="Inventory MCP servers across machines and keep secrets local"
            glyph="three-quarter"
            check={{ label: 'Mark done', onCheck: () => toastSuccess('Marked done') }}
            word="Ready for review"
            what="PR #3558: all checks passed (41/41)"
            where="Merge on the PR card"
            age="22 min ago"
            waiting
            onOpen={() => toastSuccess('Task opened')}
          />
          <TaskRow
            title="Remove Feishu entirely, or keep the notification channel?"
            glyph="question"
            why="A question from the Coordinator; answer it in the conversation"
            word="Needs input"
            what="Coordinator asks before creating a task"
            where="Choose on the question card"
            age="8 min ago"
            waiting
          />
          <TaskRow
            title="Enforce public-content checks in hooks and CI"
            glyph="failed"
            why="The run failed; rerun it first"
            word="Failed"
            what="The build failed"
            where={null}
            age="12 min"
            waiting={false}
          />
          <TaskRow
            title="Unify the task issue lifecycle"
            glyph="done"
            why="Done"
            word="Done"
            what="PR #3551 merged"
            where={null}
            age="2 h ago"
            waiting={false}
            muted
          />
        </div>
      </Specimen>
      <Specimen
        id="task-relation-line"
        title="Task relation line"
        stage="canvas"
        code="<TaskRelationLine links={links} onOpenThread={(id) => ...} />"
      >
        <div className="w-full max-w-110 pt-3">
          <TaskRelationLine
            links={[
              {
                kind: 'blocked_by',
                todoId: 'todo-schema',
                label: {
                  key: 'Waits for “{title}”',
                  params: { title: 'Migrate auth schema' },
                },
              },
              {
                kind: 'blocks',
                todoId: 'todo-tests',
                label: {
                  key: 'Blocks “{title}”',
                  params: { title: 'Add auth integration tests' },
                },
              },
            ]}
            onOpenThread={(id) => toastSuccess(`Opened ${id}`)}
          />
        </div>
      </Specimen>
    </Section>
  );
}
