import { describe, expect, it } from 'vitest';
import {
  CLAIM_PAYLOAD_VERSION,
  claimedStepSchema,
  claimPayloadVersionOf,
  claimPayloadVersionSchema,
  daemonJsonSchema,
} from '../src/index.js';
import {
  antigravityCheckIdSchema,
  browserActionSchema,
  DELIVERABLE_LIMITS,
  enrollDisplayName,
  FINDINGS_ERROR_CHAR_LIMIT,
  localFolderActionResultSchema,
  localMergeResultSchema,
  MACHINE_ACCESS_TOKEN_PREFIX,
  MACHINE_ENROLL_CHALLENGE_SUBJECT,
  MACHINE_WIRE,
  MACHINE_WIRE_EXTENSIONS,
  MACHINE_WORKSPACE_QUERY_MAX,
  machineAccountLoginEventBodySchema,
  machineClaimBodySchema,
  machineClaimResponseSchema,
  machineComputerSkillsReportBodySchema,
  machineComputerSkillUploadBodySchema,
  machineCredentialChallengeBodySchema,
  machineCredentialTokenResponseSchema,
  machineDoneBodySchema,
  machineEnrollConfirmBodySchema,
  machineEnrollPollBodySchema,
  machineEnrollPollResponseSchema,
  machineEnrollStartBodySchema,
  machineHeartbeatBodySchema,
  machineLocaleResponseSchema,
  machineModelTurnBodySchema,
  machineModelTurnClaimSchema,
  machineOarStdioMcpServerSchema,
  machineOfflineBodySchema,
  machinePresenceActionSchema,
  machinePresenceBodySchema,
  machinePresenceHeldSessionSchema,
  machinePresenceResponseSchema,
  machineStreamEventSchema,
  machineUploadUrlsBodySchema,
  machineWorkspaceReclaimBodySchema,
  manualShellRequestSchema,
  normalizeEnrollCode,
  oarWorkerWorkspaceSchema,
  openManualShellBodySchema,
  parseLocalFolderActionInstruction,
  parseLocalMergeInstruction,
  pendingMachineEnrollmentSchema,
  QUOTA_BLOCK_REASON_MAX_CHARS,
  quotaBlockSchema,
  startAccountLoginBodySchema,
  subscriptionQuotaWindowSchema,
} from '../src/protocol/machine-wire.js';

const HEX_40 = 'a'.repeat(40);
const HEX_64 = 'b'.repeat(64);
const UUID_V4 = '550e8400-e29b-41d4-a716-446655440000';

describe('machine-wire helper functions & branch boundaries', () => {
  it('enrollDisplayName validates undefined, blank, >253 length, and Unicode control characters', () => {
    expect(enrollDisplayName(undefined)).toBeUndefined();
    expect(enrollDisplayName('')).toBeUndefined();
    expect(enrollDisplayName('   \t  ')).toBeUndefined();
    expect(enrollDisplayName('a'.repeat(254))).toBeUndefined();
    expect(enrollDisplayName('Mac\x00mini')).toBeUndefined();
    expect(enrollDisplayName('Mac\nmini')).toBeUndefined();
    expect(enrollDisplayName('Mac\u001b[31mmini')).toBeUndefined();
    expect(enrollDisplayName('Mac\u007fmini')).toBeUndefined();

    expect(enrollDisplayName('a'.repeat(253))).toBe('a'.repeat(253));
    expect(enrollDisplayName('Mac mini 办公室')).toBe('Mac mini 办公室');
    expect(enrollDisplayName('  padded-host  ')).toBe('  padded-host  ');
  });

  it('normalizeEnrollCode uppercases and strips whitespace and hyphens', () => {
    expect(normalizeEnrollCode('ab-cd ef\t12\n34')).toBe('ABCDEF1234');
    expect(normalizeEnrollCode('---')).toBe('');
    expect(normalizeEnrollCode('ZX90')).toBe('ZX90');
  });

  it('parseLocalMergeInstruction handles nullish, non-JSON, malformed JSON, wrong kind, and valid payload', () => {
    const validCmd = {
      projectId: 'proj_12345',
      buildId: 'build_12345',
      defaultBranch: 'main',
      workBranch: 'cairn/task-1',
      judgedBase: HEX_40,
      judgedHead: 'f'.repeat(40),
      message: 'feat: merge work',
      identity: { name: 'Ada', email: 'ada@example.com' },
    };

    expect(parseLocalMergeInstruction(null)).toBeNull();
    expect(parseLocalMergeInstruction(undefined)).toBeNull();
    expect(parseLocalMergeInstruction('')).toBeNull();
    expect(
      parseLocalMergeInstruction(` ${JSON.stringify({ kind: 'local-merge', command: validCmd })}`),
    ).toBeNull();
    expect(parseLocalMergeInstruction('{malformed json')).toBeNull();
    expect(
      parseLocalMergeInstruction(
        JSON.stringify({ kind: 'local-folder-action', command: validCmd }),
      ),
    ).toBeNull();
    expect(
      parseLocalMergeInstruction(
        JSON.stringify({
          kind: 'local-merge',
          command: { ...validCmd, judgedBase: 'A'.repeat(40) },
        }),
      ),
    ).toBeNull();
    expect(
      parseLocalMergeInstruction(
        JSON.stringify({
          kind: 'local-merge',
          command: { ...validCmd, judgedHead: 'a'.repeat(39) },
        }),
      ),
    ).toBeNull();

    expect(
      parseLocalMergeInstruction(JSON.stringify({ kind: 'local-merge', command: validCmd })),
    ).toEqual(validCmd);
  });

  it('parseLocalFolderActionInstruction covers all branches and action enums', () => {
    expect(parseLocalFolderActionInstruction(null)).toBeNull();
    expect(parseLocalFolderActionInstruction(undefined)).toBeNull();
    expect(parseLocalFolderActionInstruction('plain prompt')).toBeNull();
    expect(parseLocalFolderActionInstruction('{bad')).toBeNull();
    expect(
      parseLocalFolderActionInstruction(
        JSON.stringify({
          kind: 'local-merge',
          command: { action: 'undo', projectId: 'proj_1', buildId: 'b_1' },
        }),
      ),
    ).toBeNull();
    expect(
      parseLocalFolderActionInstruction(
        JSON.stringify({
          kind: 'local-folder-action',
          command: { action: 'rebase', projectId: 'proj_1', buildId: 'b_1' },
        }),
      ),
    ).toBeNull();
    expect(
      parseLocalFolderActionInstruction(
        JSON.stringify({
          kind: 'local-folder-action',
          command: { action: 'undo', projectId: 123, buildId: 'b_1' },
        }),
      ),
    ).toBeNull();

    for (const action of ['undo', 'merge'] as const) {
      expect(
        parseLocalFolderActionInstruction(
          JSON.stringify({
            kind: 'local-folder-action',
            command: { action, projectId: 'proj_123', buildId: 'build_456' },
          }),
        ),
      ).toEqual({ action, projectId: 'proj_123', buildId: 'build_456' });
    }
  });

  it('claimPayloadVersionOf defaults undefined to CLAIM_PAYLOAD_VERSION and claimPayloadVersionSchema enforces literal 1', () => {
    expect(CLAIM_PAYLOAD_VERSION).toBe(1);
    expect(claimPayloadVersionOf({})).toBe(1);
    expect(claimPayloadVersionOf({ payloadVersion: undefined })).toBe(1);
    expect(claimPayloadVersionOf({ payloadVersion: 1 })).toBe(1);

    expect(claimPayloadVersionSchema.safeParse(1).success).toBe(true);
    expect(claimPayloadVersionSchema.safeParse(0).success).toBe(false);
    expect(claimPayloadVersionSchema.safeParse(2).success).toBe(false);
    expect(claimPayloadVersionSchema.safeParse('1').success).toBe(false);
  });
});

describe('machine-wire & claim-payload behavioral schema contracts', () => {
  it('validates machineClaimBodySchema, machineClaimResponseSchema, claimedStepSchema sub-shapes, and daemonJsonSchema', () => {
    expect(machineClaimBodySchema.safeParse({}).success).toBe(true);
    expect(
      machineClaimBodySchema.safeParse({
        verifyAttachments: true,
        maxWorkers: 1,
        role: 'coordinator',
      }).success,
    ).toBe(true);
    expect(machineClaimBodySchema.safeParse({ verifyAttachments: false }).success).toBe(false);
    expect(machineClaimBodySchema.safeParse({ maxWorkers: 0 }).success).toBe(false);
    expect(machineClaimBodySchema.safeParse({ maxWorkers: 1.5 }).success).toBe(false);
    expect(machineClaimBodySchema.safeParse({ role: 'worker' }).success).toBe(false);

    expect(machineClaimResponseSchema.safeParse({ step: null }).success).toBe(true);
    expect(claimedStepSchema.safeParse({}).success).toBe(false);
    expect(
      claimedStepSchema.shape.session.safeParse({
        action: 'new',
        sessionId: null,
      }).success,
    ).toBe(true);
    expect(
      claimedStepSchema.shape.session.safeParse({
        action: 'invalid',
        sessionId: null,
      }).success,
    ).toBe(false);
    expect(
      claimedStepSchema.shape.chief.safeParse({
        threadId: 'thread_1',
        systemPrompt: 'sys',
        trigger: 'user',
        ownerTurn: true,
      }).success,
    ).toBe(true);
    expect(
      claimedStepSchema.shape.chief.safeParse({
        threadId: 'thread_1',
        systemPrompt: 'sys',
        trigger: 'unknown',
      }).success,
    ).toBe(false);

    expect(
      daemonJsonSchema.safeParse({
        pid: 1234,
        startedAt: 1_700_000_000_000,
        runner: 'cli',
      }).success,
    ).toBe(true);
    expect(daemonJsonSchema.safeParse({ pid: 1.5, startedAt: 100, runner: 'cli' }).success).toBe(
      false,
    );
    expect(daemonJsonSchema.safeParse({ pid: 1234, startedAt: 100, runner: 'web' }).success).toBe(
      false,
    );
  });

  it('validates enrollment, credential token, and presence schemas', () => {
    expect(machineEnrollStartBodySchema.safeParse({ name: 'tw-dev' }).success).toBe(true);
    expect(
      machineEnrollStartBodySchema.safeParse({
        legacyHostKeys: Array.from({ length: 9 }, (_, i) => `hk_${i}`),
      }).success,
    ).toBe(false);

    expect(machineEnrollPollBodySchema.safeParse({ enrollId: 'e1', pollSecret: 's' }).success).toBe(
      true,
    );
    expect(machineEnrollPollBodySchema.safeParse({ enrollId: 'e1', pollSecret: '' }).success).toBe(
      false,
    );

    for (const status of ['pending', 'expired', 'rejected'] as const) {
      expect(machineEnrollPollResponseSchema.safeParse({ status }).success).toBe(true);
    }
    expect(machineEnrollPollResponseSchema.safeParse({ status: 'unknown' }).success).toBe(false);

    expect(
      pendingMachineEnrollmentSchema.safeParse({
        enrollId: 'e1',
        code: 'ABCD',
        createdAt: 100,
        expiresAt: 200,
      }).success,
    ).toBe(true);
    expect(
      pendingMachineEnrollmentSchema.safeParse({
        enrollId: 'e1',
        code: 'ABCD',
        createdAt: 100.5,
        expiresAt: 200,
      }).success,
    ).toBe(false);

    expect(machineEnrollConfirmBodySchema.safeParse({ enrollId: 'e_1' }).success).toBe(true);
    expect(machineEnrollConfirmBodySchema.safeParse({ code: 'C'.repeat(32) }).success).toBe(true);
    expect(machineEnrollConfirmBodySchema.safeParse({ code: 'C'.repeat(33) }).success).toBe(false);

    expect(
      machineCredentialChallengeBodySchema.safeParse({
        machineId: MACHINE_ENROLL_CHALLENGE_SUBJECT,
      }).success,
    ).toBe(true);
    expect(machineCredentialChallengeBodySchema.safeParse({ machineId: 'mach_123' }).success).toBe(
      true,
    );
    expect(machineCredentialChallengeBodySchema.safeParse({ machineId: 12345 }).success).toBe(
      false,
    );

    expect(
      machineCredentialTokenResponseSchema.safeParse({
        token: `${MACHINE_ACCESS_TOKEN_PREFIX}payload`,
        expiresInMs: 60_000,
      }).success,
    ).toBe(true);
    expect(
      machineCredentialTokenResponseSchema.safeParse({
        token: 'bad.prefix',
        expiresInMs: 60_000,
      }).success,
    ).toBe(false);
    expect(
      machineCredentialTokenResponseSchema.safeParse({
        token: `${MACHINE_ACCESS_TOKEN_PREFIX}payload`,
        expiresInMs: 0,
      }).success,
    ).toBe(false);

    expect(
      machinePresenceHeldSessionSchema.safeParse({
        sessionId: 'sess_1',
        runEpoch: 1,
        phase: 'running',
      }).success,
    ).toBe(true);
    expect(
      machinePresenceHeldSessionSchema.safeParse({
        sessionId: 'sess_1',
        runEpoch: 0,
        phase: 'running',
      }).success,
    ).toBe(false);

    expect(machinePresenceBodySchema.safeParse({ connectionId: null }).success).toBe(true);
    expect(machinePresenceBodySchema.safeParse({ connectionId: '' }).success).toBe(false);

    expect(
      machinePresenceActionSchema.safeParse({
        type: 'close',
        sessionId: 'sess_1',
        runEpoch: 2,
        reason: 'stale_run_epoch',
      }).success,
    ).toBe(true);
    expect(
      machinePresenceActionSchema.safeParse({
        type: 'close',
        sessionId: 'sess_1',
        runEpoch: 2,
        reason: 'bad_reason',
      }).success,
    ).toBe(false);
    expect(
      machinePresenceActionSchema.safeParse({
        type: 'accept_terminal',
        sessionId: 'sess_1',
        runEpoch: 1,
      }).success,
    ).toBe(true);

    expect(machinePresenceResponseSchema.safeParse({ ok: true }).success).toBe(true);
    expect(machinePresenceResponseSchema.safeParse({ ok: false }).success).toBe(false);
  });

  it('validates workspace reclaim, offline, merge/folder outcomes, quota windows, and model turn probes', () => {
    expect(
      machineWorkspaceReclaimBodySchema.safeParse({
        conversationIds: Array.from({ length: MACHINE_WORKSPACE_QUERY_MAX }, (_, i) => `c_${i}`),
      }).success,
    ).toBe(true);
    expect(
      machineWorkspaceReclaimBodySchema.safeParse({
        conversationIds: Array.from(
          { length: MACHINE_WORKSPACE_QUERY_MAX + 1 },
          (_, i) => `c_${i}`,
        ),
      }).success,
    ).toBe(false);

    expect(machineOfflineBodySchema.safeParse({ connectionId: 'conn_1' }).success).toBe(true);
    expect(machineOfflineBodySchema.safeParse({ connectionId: '' }).success).toBe(false);

    expect(localMergeResultSchema.safeParse({ outcome: 'merged', commit: HEX_40 }).success).toBe(
      true,
    );
    expect(localMergeResultSchema.safeParse({ outcome: 'merged', commit: 'bad' }).success).toBe(
      false,
    );
    expect(
      localMergeResultSchema.safeParse({ outcome: 'held', reason: 'dirty tree' }).success,
    ).toBe(true);
    expect(localMergeResultSchema.safeParse({ outcome: 'failed', reason: '' }).success).toBe(false);

    expect(
      localFolderActionResultSchema.safeParse({ outcome: 'undone', commit: HEX_40 }).success,
    ).toBe(true);
    expect(localFolderActionResultSchema.safeParse({ outcome: 'invalid' }).success).toBe(false);

    for (const utilization of [0, 0.5, 1]) {
      expect(
        subscriptionQuotaWindowSchema.safeParse({
          name: '5h',
          utilization,
          resetsAt: null,
          observedAt: 0,
        }).success,
      ).toBe(true);
    }
    expect(
      subscriptionQuotaWindowSchema.safeParse({
        name: '5h',
        utilization: -0.01,
        resetsAt: null,
        observedAt: 0,
      }).success,
    ).toBe(false);
    expect(
      subscriptionQuotaWindowSchema.safeParse({
        name: '5h',
        utilization: 1.01,
        resetsAt: null,
        observedAt: 0,
      }).success,
    ).toBe(false);
    expect(
      subscriptionQuotaWindowSchema.safeParse({
        name: '5h',
        utilization: 0.5,
        resetsAt: null,
        observedAt: -1,
      }).success,
    ).toBe(false);

    expect(
      machineModelTurnClaimSchema.safeParse({ mode: 'devin', model: 'swe', token: 'tok' }).success,
    ).toBe(true);
    expect(
      machineModelTurnClaimSchema.safeParse({ mode: 'antigravity-host', model: 'agy' }).success,
    ).toBe(true);
    expect(
      machineModelTurnBodySchema.safeParse({ phase: 'claim', connectionId: 'c1' }).success,
    ).toBe(true);
    expect(
      machineModelTurnBodySchema.safeParse({
        phase: 'result',
        connectionId: 'c1',
        result: { status: 'ok' },
      }).success,
    ).toBe(true);

    expect(antigravityCheckIdSchema.safeParse('chk_Az-09').success).toBe(true);
    expect(antigravityCheckIdSchema.safeParse('').success).toBe(false);
    expect(antigravityCheckIdSchema.safeParse('a'.repeat(65)).success).toBe(false);
    expect(antigravityCheckIdSchema.safeParse('bad/id').success).toBe(false);
  });

  it('validates worker workspace, stdio MCP defaults, manual shell strictness, stream events, and WIRE tables', () => {
    expect(
      oarWorkerWorkspaceSchema.safeParse({
        repoKind: 'local',
        projectId: 'proj_1',
        localPath: '/home/xmon/repo',
      }).success,
    ).toBe(true);
    expect(
      oarWorkerWorkspaceSchema.safeParse({
        repoKind: 'github',
        projectId: 'proj_1',
        cloneUrl: 'https://github.com/org/repo.git',
      }).success,
    ).toBe(true);
    expect(
      oarWorkerWorkspaceSchema.safeParse({
        repoKind: 'local',
        projectId: 'proj_1',
      }).success,
    ).toBe(false);

    const mcpParsed = machineOarStdioMcpServerSchema.parse({
      slug: 'local-mail',
      command: 'node',
    });
    expect(mcpParsed.args).toEqual([]);
    expect(mcpParsed.env).toEqual({});

    expect(
      openManualShellBodySchema.safeParse({ cols: 80, rows: 24, warmIdleMs: 5_000 }).success,
    ).toBe(true);
    expect(openManualShellBodySchema.safeParse({ cols: 9 }).success).toBe(false);
    expect(openManualShellBodySchema.safeParse({ cols: 501 }).success).toBe(false);
    expect(openManualShellBodySchema.safeParse({ rows: 3 }).success).toBe(false);
    expect(openManualShellBodySchema.safeParse({ warmIdleMs: 99 }).success).toBe(false);
    expect(openManualShellBodySchema.safeParse({ extraKey: true }).success).toBe(false);

    expect(
      manualShellRequestSchema.safeParse({
        id: HEX_64,
        machineId: 'mach_1',
        sessionKey: 'pty-1',
        warmIdleMs: 1_000,
        expiresAt: 0,
      }).success,
    ).toBe(true);

    expect(
      browserActionSchema.safeParse({ action: 'open', url: 'https://example.com' }).success,
    ).toBe(true);
    expect(
      machineHeartbeatBodySchema.safeParse({ baseSha: null, harnessHash: HEX_64 }).success,
    ).toBe(true);
    expect(machineHeartbeatBodySchema.safeParse({ baseSha: 'short' }).success).toBe(false);

    expect(
      machineUploadUrlsBodySchema.safeParse({
        files: [{ name: 'a'.repeat(DELIVERABLE_LIMITS.maxNameChars), size: 0 }],
      }).success,
    ).toBe(true);
    expect(
      machineUploadUrlsBodySchema.safeParse({
        files: [{ name: 'a'.repeat(DELIVERABLE_LIMITS.maxNameChars + 1) }],
      }).success,
    ).toBe(false);
    expect(
      machineUploadUrlsBodySchema.safeParse({
        files: Array.from({ length: 9 }, (_, i) => ({ name: `f_${i}.txt` })),
      }).success,
    ).toBe(false);

    expect(
      quotaBlockSchema.safeParse({
        kind: 'quota',
        providerId: 'claude',
        reason: 'r'.repeat(QUOTA_BLOCK_REASON_MAX_CHARS),
        retryAfterMs: 1_000,
      }).success,
    ).toBe(true);
    expect(
      quotaBlockSchema.safeParse({
        kind: 'quota',
        providerId: 'claude',
        reason: 'r'.repeat(QUOTA_BLOCK_REASON_MAX_CHARS + 1),
      }).success,
    ).toBe(false);

    expect(
      machineDoneBodySchema.safeParse({
        status: 'success',
        preservedCommits: [HEX_40, HEX_64],
        findingsError: 'e'.repeat(FINDINGS_ERROR_CHAR_LIMIT),
        unpushedCommits: 0,
      }).success,
    ).toBe(true);
    expect(
      machineDoneBodySchema.safeParse({
        status: 'failed',
        findingsError: 'e'.repeat(FINDINGS_ERROR_CHAR_LIMIT + 1),
      }).success,
    ).toBe(false);

    const validSkill = {
      name: 'my-skill',
      contentHash: HEX_64,
      modifiedAtMs: 0,
      files: [{ path: 'SKILL.md', sizeBytes: 12, sha256: HEX_64 }],
    };
    expect(machineComputerSkillsReportBodySchema.safeParse({ skills: [validSkill] }).success).toBe(
      true,
    );
    expect(
      machineComputerSkillUploadBodySchema.safeParse({
        skill: validSkill,
        files: [{ path: 'SKILL.md', contentBase64: 'YWJj' }],
      }).success,
    ).toBe(true);
    expect(
      machineComputerSkillUploadBodySchema.safeParse({
        skill: validSkill,
        files: [],
      }).success,
    ).toBe(false);

    expect(machineLocaleResponseSchema.safeParse({ locale: 'zh' }).success).toBe(true);
    expect(machineLocaleResponseSchema.safeParse({ locale: 'fr' }).success).toBe(false);

    expect(
      startAccountLoginBodySchema.parse({ label: '  work  ', accountId: '  acc_1  ' }),
    ).toEqual({ label: 'work', accountId: 'acc_1' });
    expect(
      machineAccountLoginEventBodySchema.safeParse({
        loginId: 'lg_1',
        vendor: 'claude',
        state: 'completed',
      }).success,
    ).toBe(true);

    for (const event of [
      { type: 'wake' },
      { type: 'hello', connectionId: 'conn_1' },
      { type: 'shutdown' },
      { type: 'provider.model-test', requestId: UUID_V4 },
      { type: 'machine.account.login.start', loginId: 'l1', vendor: 'codex' },
      { type: 'machine.account.login.code', loginId: 'l1', code: '1234' },
      { type: 'machine.account.login.cancel', loginId: 'l1' },
      { type: 'machine.desktop.install' },
      { type: 'machine.desktop.start_driver' },
      { type: 'machine.desktop.permission_settings', permission: 'accessibility' },
      { type: 'machine.pty.close', sessionKey: 'pty-1' },
      { type: 'machine.account.order', vendor: 'claude', accountIds: ['a1', 'a2'] },
    ]) {
      expect(machineStreamEventSchema.safeParse(event).success).toBe(true);
    }
    expect(
      machineStreamEventSchema.safeParse({
        type: 'provider.model-test',
        requestId: 'not-a-uuid',
      }).success,
    ).toBe(false);

    const wireRoutes = new Set<string>();
    for (const route of MACHINE_WIRE) {
      const key = `${route.method} ${route.path}`;
      expect(wireRoutes.has(key)).toBe(false);
      wireRoutes.add(key);
    }
    for (const ext of MACHINE_WIRE_EXTENSIONS) {
      const key = `${ext.method} ${ext.path}`;
      expect(wireRoutes.has(key)).toBe(false);
      wireRoutes.add(key);
      expect(ext.reason.trim().length).toBeGreaterThan(0);
    }
  });
});
