import { type CairnApiOpDef, enc } from './types.js';

const TEAM = { in: 'path', type: 'string', required: true, description: 'Team ID' } as const;
const NOTE = { in: 'path', type: 'string', required: true, description: 'Note ID' } as const;
const BODY = { in: 'body', type: 'json', required: true, description: 'Note fields' } as const;

export const ARTIFACT_NOTE_API_OPS: readonly CairnApiOpDef[] = [
  {
    id: 'artifacts.of',
    domain: 'artifacts',
    action: 'of',
    method: 'GET',
    routeTemplate: '/api/attachments/:id/artifact',
    summary: 'Which deliverable an attachment is a version of.',
    uiOnly: true,
    agentPolicy: { group: 'workspace-ops', risk: 'low', readOnly: true },
    params: {
      attachmentId: { in: 'path', type: 'string', required: true, description: 'Attachment ID' },
    },
    buildPath: (input) => `/api/attachments/${enc(input.attachmentId, 'attachmentId')}/artifact`,
  },
  {
    id: 'artifacts.notes',
    domain: 'artifacts',
    action: 'notes',
    method: 'GET',
    routeTemplate: '/api/teams/:id/artifact-notes',
    summary: 'List the notes pinned on deliverables.',
    uiOnly: true,
    agentPolicy: { group: 'workspace-ops', risk: 'low', readOnly: true },
    params: { teamId: TEAM },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/artifact-notes`,
  },
  {
    id: 'artifacts.addNote',
    domain: 'artifacts',
    action: 'add-note',
    method: 'POST',
    routeTemplate: '/api/teams/:id/artifact-notes',
    summary: 'Pin a note on a deliverable.',
    uiOnly: true,
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: { teamId: TEAM, body: BODY },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/artifact-notes`,
    buildBody: (input) => input.body ?? {},
  },
  {
    id: 'artifacts.editNote',
    domain: 'artifacts',
    action: 'edit-note',
    method: 'PATCH',
    routeTemplate: '/api/teams/:id/artifact-notes/:noteId',
    summary: 'Change the words of an unsent note.',
    uiOnly: true,
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: { teamId: TEAM, noteId: NOTE, body: BODY },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/artifact-notes/${enc(input.noteId, 'noteId')}`,
    buildBody: (input) => input.body ?? {},
  },
  {
    id: 'artifacts.removeNote',
    domain: 'artifacts',
    action: 'remove-note',
    method: 'DELETE',
    routeTemplate: '/api/teams/:id/artifact-notes/:noteId',
    summary: 'Remove an unsent note.',
    uiOnly: true,
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: { teamId: TEAM, noteId: NOTE },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/artifact-notes/${enc(input.noteId, 'noteId')}`,
  },
];
