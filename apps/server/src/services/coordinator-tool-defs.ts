import {
  CHIEF_REMOTE_TOOLS,
  CHIEF_REPLY_TOOLS,
  CHIEF_ROUTER_TOOLS,
  COMPUTER_DESKTOP_TOOLS,
  COORDINATOR_ATTACH_FILE_TOOL,
  COORDINATOR_WORKSPACE_TOOLS,
  computerRemoteTools,
  DISPATCH_TASK_TOOL,
  isComputerBrowserTool,
  OWN_BROWSER_TOOL_DEF,
  ownComputerTools,
  READ_RESULT_TOOL_DEF,
  REQUEST_SECRET_TOOL_DEF,
  type RemoteToolDef,
  SLICE1_ACTIONS,
  SUBAGENT_TOOL_DEF,
} from '@cairn/shared';

const ACTION_COPY: Record<string, string> = {
  archive_project: 'Archive a project. It stays readable and can be unarchived.',
  unarchive_project: 'Unarchive a project so it can be changed again.',
  delete_project:
    'Ask the owner to approve deleting a project. This call deletes nothing: the server parks an approval card and deletes only when the owner approves it there, and the delete cannot be undone. Tell the owner you are waiting for that approval and end the turn.',
};

const AGENT_BROWSER_TOOLS: ReadonlySet<string> = new Set([
  'browser_navigate',
  'browser_snapshot',
  'browser_act',
]);

const AGENT_BROWSER_NOTE = ` These calls run in the agent browser on any online enrolled computer (prefer this over search tools when browsing across machines), in a session of its own that never touches the owner's Chrome or interrupts them. Follow-up actions on a page stay on that computer or refuse, and every result says whether a browser ran, which machine ran it, or that nothing opened or acted. If a call answers that the agent browser is not ready or no online browser is available, tell the owner it is still being set up on that computer or explain why before falling back, and end the turn when waiting on setup.`;
const AGENT_BROWSER_TAKEOVER_NOTE = ` Passwords and one-time codes are never typed by you: hand the sign-in to the owner with request_takeover.`;

export type CoordinatorComputerToolOffer =
  | { offered: 'when_a_machine_can_run_a_browser' }
  | { offered: 'when_somebody_can_take_over' }
  | { offered: 'when_machine_reports_computer' }
  | { offered: 'when_owner_thread_and_team_has_mac' }
  | { offered: 'when_a_tool_can_return_an_image_or_file' }
  | { offered: 'when_owner_mac_reports_own_browser' }
  | { offered: 'when_in_server_and_team_computer_runs_workspace' }
  | { withheld: string };

function actionToolDefs(): RemoteToolDef[] {
  return SLICE1_ACTIONS.flatMap((entry) => {
    const name = entry.toolName;
    if (name === undefined || !entry.surfaces.includes('coordinator')) return [];
    if (CHIEF_REMOTE_TOOLS.some((def) => def.name === name)) return [];
    const description = ACTION_COPY[name];
    if (description === undefined) throw new Error(`no Coordinator copy for ${name}`);
    return [
      {
        name,
        description,
        parameters: {
          type: 'object' as const,
          properties: {
            projectId: { type: 'string' as const, description: 'Project id' },
          },
          required: ['projectId'],
        },
      },
    ];
  });
}

export function coordinatorToolDefs(
  options: {
    routerTools?: boolean;
    desktopTools?: boolean;
    ownComputer?: boolean;
    ownComputerWorkspace?: boolean;
    ownBrowser?: boolean;
    agentBrowser?: boolean;
    takeover?: boolean;
    phoneComputer?: readonly string[];
    workspaceTools?: boolean;
    includeSubagent?: boolean;
  } = {},
): RemoteToolDef[] {
  const takeover = options.takeover !== false;
  const agentBrowser = options.agentBrowser;
  const browserTools = computerRemoteTools({ takeover })
    .filter((def) => (isComputerBrowserTool(def.name) ? agentBrowser !== false : takeover))
    .map((def) =>
      agentBrowser === true && AGENT_BROWSER_TOOLS.has(def.name)
        ? {
            ...def,
            description: `${def.description}${AGENT_BROWSER_NOTE}${takeover ? AGENT_BROWSER_TAKEOVER_NOTE : ''}`,
          }
        : def,
    );
  return [
    ...CHIEF_REMOTE_TOOLS.filter((def) => def.name !== 'create_todo'),
    DISPATCH_TASK_TOOL,
    ...(options.routerTools === false ? [] : CHIEF_ROUTER_TOOLS),
    ...CHIEF_REPLY_TOOLS,
    REQUEST_SECRET_TOOL_DEF,
    READ_RESULT_TOOL_DEF,
    ...browserTools,
    ...(options.desktopTools === true ? COMPUTER_DESKTOP_TOOLS : []),
    ...(options.ownComputer === true
      ? [
          ...ownComputerTools({
            workspaceCwd: options.ownComputerWorkspace === true,
            browser: false,
          }),
        ]
      : []),
    ...(options.ownComputer === true ||
    options.ownBrowser === true ||
    options.agentBrowser === true ||
    options.desktopTools === true ||
    options.workspaceTools === true
      ? [COORDINATOR_ATTACH_FILE_TOOL]
      : []),
    ...(options.ownBrowser === true ? [OWN_BROWSER_TOOL_DEF] : []),
    ...(options.workspaceTools === true ? COORDINATOR_WORKSPACE_TOOLS : []),
    ...actionToolDefs(),
    ...(options.includeSubagent === false ? [] : [SUBAGENT_TOOL_DEF]),
  ];
}
