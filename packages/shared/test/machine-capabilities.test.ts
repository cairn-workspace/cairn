import { describe, expect, it } from 'vitest';
import {
  agentRecordSchema,
  antigravityReportSchema,
  machineCapabilitiesSchema,
  machineEnrollBodySchema,
  machineHardwareSchema,
  machinePresenceBodySchema,
  machineRecordSchema,
  machineStrain,
  machineStreamEventSchema,
  mergeReportedCapabilities,
  osPlatformOf,
  parseReportedCapabilities,
  parseStoredCapabilities,
  RUNNER_PROTOCOL_VERSION,
  requiredCapabilitiesSchema,
  runnerNeedsVersionUpdate,
  stepJournalRowSchema,
} from '../src/index.js';

describe('machineCapabilitiesSchema (daemon-reported machine capability list)', () => {
  it('valid list: mcpServers slug set + local skill name set', () => {
    const parsed = machineCapabilitiesSchema.parse({
      mcpServers: ['figma', 'context7'],
      skills: ['verify-cairn', 'pr-cairn'],
    });
    expect(parsed.mcpServers).toEqual(['figma', 'context7']);
    expect(parsed.skills).toEqual(['verify-cairn', 'pr-cairn']);
  });

  it('empty set legal (machine without MCP / without local skills)', () => {
    expect(machineCapabilitiesSchema.parse({ mcpServers: [], skills: [] })).toEqual({
      mcpServers: [],
      skills: [],
    });
  });

  it('type error = reject (server safeParse criterion: bad fields dropped, heartbeat unblocked)', () => {
    expect(machineCapabilitiesSchema.safeParse({ mcpServers: 'figma', skills: [] }).success).toBe(
      false,
    );
    expect(machineCapabilitiesSchema.safeParse({ mcpServers: [1], skills: [] }).success).toBe(
      false,
    );
    expect(machineCapabilitiesSchema.safeParse('figma').success).toBe(false);
    expect(machineCapabilitiesSchema.safeParse(null).success).toBe(false);
  });
});

describe('requiredCapabilitiesSchema (agent capability-requirement declaration)', () => {
  it('each dimension optional; empty object = explicit no requirement', () => {
    expect(requiredCapabilitiesSchema.parse({})).toEqual({});
    expect(requiredCapabilitiesSchema.parse({ mcpServers: ['figma'] })).toEqual({
      mcpServers: ['figma'],
    });
    expect(requiredCapabilitiesSchema.parse({ models: ['glm-5.3'] })).toEqual({
      models: ['glm-5.3'],
    });
  });

  it('type error = reject (write-side 400 criterion)', () => {
    expect(requiredCapabilitiesSchema.safeParse({ mcpServers: 'figma' }).success).toBe(false);
    expect(requiredCapabilitiesSchema.safeParse({ models: [3] }).success).toBe(false);
  });
});

describe('heartbeat red line: the capabilities field is always lenient at the body-parsing layer (02 §5.4)', () => {
  it('presence body: with valid capabilities / without (old daemon) / with malformed shape, all three pass body parsing', () => {
    expect(
      machinePresenceBodySchema.parse({
        cliVersion: '0.1.0',
        capabilities: { mcpServers: ['figma'], skills: [] },
      }).capabilities,
    ).toEqual({ mcpServers: ['figma'], skills: [] });
    expect(machinePresenceBodySchema.parse({ cliVersion: '0.1.0' }).capabilities).toBeUndefined();
    expect(
      machinePresenceBodySchema.parse({ capabilities: { mcpServers: 'oops' } }).capabilities,
    ).toEqual({ mcpServers: 'oops' });
    expect(machinePresenceBodySchema.parse({ capabilities: 42 }).capabilities).toBe(42);
  });

  it('enroll body: same rule (capabilities reported at registration; malformed shapes do not block enrollment)', () => {
    expect(
      machineEnrollBodySchema.parse({
        teamId: 'team-1',
        capabilities: { mcpServers: [], skills: ['a'] },
      }).capabilities,
    ).toEqual({ mcpServers: [], skills: ['a'] });
    expect(machineEnrollBodySchema.parse({ teamId: 'team-1' }).capabilities).toBeUndefined();
    expect(
      machineEnrollBodySchema.parse({ teamId: 'team-1', capabilities: 'x' }).capabilities,
    ).toBe('x');
  });
});

describe('record additive contract (old server / old daemon parse both ways)', () => {
  const agentBase = {
    id: 'agent-1',
    displayName: 'Implementer',
    description: null,
    status: 'active' as const,
    avatarUrl: null,
    provider: null,
    modelId: null,
    thinkingLevel: null,
    tools: [],
    secrets: [],
    defaultSkill: null,
    skillsAllowlist: null,
    mcpServers: [],
  };

  it('agentRecordSchema: without requiredCapabilities (existing rows / old server) still parses', () => {
    const parsed = agentRecordSchema.parse(agentBase);
    expect(parsed.requiredCapabilities ?? null).toBeNull();
  });

  it('agentRecordSchema: with requiredCapabilities passed through verbatim', () => {
    const parsed = agentRecordSchema.parse({
      ...agentBase,
      requiredCapabilities: { mcpServers: ['figma'] },
    });
    expect(parsed.requiredCapabilities).toEqual({ mcpServers: ['figma'] });
  });

  const machineBase = {
    id: 'machine-1',
    name: 'mbp',
    teamId: 'team-1',
    online: true,
    latestCliVersion: null,
    kind: 'local' as const,
    enabledRuntimes: ['pi'],
  };

  it('machineRecordSchema: capabilities three states -- absent (old server) / null (never reported) / list', () => {
    expect(machineRecordSchema.parse(machineBase).capabilities).toBeUndefined();
    expect(
      machineRecordSchema.parse({ ...machineBase, capabilities: null }).capabilities,
    ).toBeNull();
    expect(
      machineRecordSchema.parse({
        ...machineBase,
        capabilities: { mcpServers: ['figma'], skills: [] },
      }).capabilities,
    ).toEqual({ mcpServers: ['figma'], skills: [] });
  });

  it('machineRecordSchema: running threads are optional, so an older server record still parses', () => {
    const running = [{ threadId: 'todo-1', title: 'Thread', projectId: 'project-1', startedAt: 1 }];
    expect(machineRecordSchema.parse({ ...machineBase, running }).running).toEqual(running);
    expect(machineRecordSchema.parse(machineBase).running).toBeUndefined();
  });
});

describe('queue projection blocked bit (#1251 visible pending reason)', () => {
  const rowBase = {
    id: 'step-1',
    buildId: 'build-1',
    kind: 'build' as const,
    machineId: null,
    createdAt: 1,
    status: 'pending' as const,
    checkpointCommit: null,
    skillInjection: null,
  };

  it('blocked absent = old server (queue rendering degrades, zero regression)', () => {
    const parsed = stepJournalRowSchema.parse({
      ...rowBase,
      queue: { position: 1, waitingFor: null },
    });
    expect(parsed.queue?.blocked).toBeUndefined();
  });

  it('capability-missing: missing item names in readable form travel with the row', () => {
    const parsed = stepJournalRowSchema.parse({
      ...rowBase,
      queue: {
        position: 1,
        waitingFor: null,
        blocked: { kind: 'capability-missing', missing: ['MCP server "figma"'] },
      },
    });
    expect(parsed.queue?.blocked).toEqual({
      kind: 'capability-missing',
      missing: ['MCP server "figma"'],
    });
  });

  it('machine-offline: waiting for the machine to come online (missing empty)', () => {
    const parsed = stepJournalRowSchema.parse({
      ...rowBase,
      queue: { position: 1, waitingFor: null, blocked: { kind: 'machine-offline', missing: [] } },
    });
    expect(parsed.queue?.blocked?.kind).toBe('machine-offline');
  });

  it('blocked-by: the queue names the task the step waits on, not a machine', () => {
    const parsed = stepJournalRowSchema.parse({
      ...rowBase,
      queue: {
        position: 1,
        waitingFor: null,
        blocked: { kind: 'blocked-by', missing: ['Write the spec'] },
      },
    });
    expect(parsed.queue?.blocked).toEqual({
      kind: 'blocked-by',
      missing: ['Write the spec'],
    });
  });

  it('kinds outside the vocabulary = rejected', () => {
    expect(
      stepJournalRowSchema.safeParse({
        ...rowBase,
        queue: { position: 1, waitingFor: null, blocked: { kind: 'vibes', missing: [] } },
      }).success,
    ).toBe(false);
  });
});

describe('executor kind (host)', () => {
  it('a machine report carries executor host and drops legacy orb', () => {
    expect(
      machineCapabilitiesSchema.parse({ mcpServers: [], skills: [], executor: 'orb' }).executor,
    ).toBeUndefined();
    expect(
      machineCapabilitiesSchema.parse({ mcpServers: [], skills: [], executor: 'host' }).executor,
    ).toBe('host');
  });

  it('an unknown executor kind is dropped on the wire', () => {
    expect(
      machineCapabilitiesSchema.parse({ mcpServers: [], skills: [], executor: 'vm' }).executor,
    ).toBeUndefined();
  });

  it('the server keeps the reported disk-floor state and drops a malformed one without losing the list', () => {
    expect(
      parseReportedCapabilities({
        mcpServers: [],
        skills: [],
        workspaceDisk: { freeMb: 2048, floorMb: 5120, blocked: true, reclaimed: 3 },
      }),
    ).toEqual({
      mcpServers: [],
      skills: [],
      workspaceDisk: { freeMb: 2048, floorMb: 5120, blocked: true, reclaimed: 3 },
    });
    expect(
      parseReportedCapabilities({ mcpServers: ['a'], skills: [], workspaceDisk: { freeMb: 1 } }),
    ).toEqual({ mcpServers: ['a'], skills: [] });
  });

  it('the server keeps a reported host executor and drops a malformed or legacy one without losing the list', () => {
    expect(parseReportedCapabilities({ mcpServers: [], skills: [], executor: 'host' })).toEqual({
      mcpServers: [],
      skills: [],
      executor: 'host',
    });
    expect(parseReportedCapabilities({ mcpServers: ['a'], skills: [], executor: 7 })).toEqual({
      mcpServers: ['a'],
      skills: [],
    });
  });

  it('the server keeps a reported arch and drops an unknown value', () => {
    expect(parseReportedCapabilities({ mcpServers: [], skills: [], arch: 'arm64' })).toEqual({
      mcpServers: [],
      skills: [],
      arch: 'arm64',
    });
    expect(parseReportedCapabilities({ mcpServers: [], skills: [], arch: 'mips' })).toEqual({
      mcpServers: [],
      skills: [],
    });
  });

  it('the server keeps a reported computer name and hostname and drops a malformed name alone', () => {
    expect(
      parseReportedCapabilities({
        mcpServers: [],
        skills: [],
        computerName: 'xmon 的 MacBook Pro',
        hostname: 'studioMac-0001.local',
      }),
    ).toEqual({
      mcpServers: [],
      skills: [],
      computerName: 'xmon 的 MacBook Pro',
      hostname: 'studioMac-0001.local',
    });
    expect(
      parseReportedCapabilities({
        mcpServers: [],
        skills: [],
        computerName: 'bad\u0000name',
        hostname: 'omarchy',
      }),
    ).toEqual({ mcpServers: [], skills: [], hostname: 'omarchy' });
  });

  it('an old daemon that reports no executor stays unreported, never defaulted to host', () => {
    expect(parseReportedCapabilities({ mcpServers: [], skills: [] })?.executor).toBeUndefined();
  });

  it('legacy executor "orb" and secretGateway are dropped while "host" survives', () => {
    expect(
      parseReportedCapabilities({
        mcpServers: [],
        skills: [],
        executor: 'orb',
        secretGateway: true,
      }),
    ).toEqual({ mcpServers: [], skills: [] });
    expect(
      parseStoredCapabilities({
        mcpServers: [],
        skills: [],
        executor: 'orb',
        secretGateway: true,
      }),
    ).toEqual({ mcpServers: [], skills: [] });
    expect(
      parseReportedCapabilities({ mcpServers: [], skills: [], executor: 'host' })?.executor,
    ).toBe('host');
    expect(requiredCapabilitiesSchema.parse({ executor: 'orb', mcpServers: ['figma'] })).toEqual({
      mcpServers: ['figma'],
    });
  });
});

describe('#1241 parseReportedCapabilities (field-level tightening)', () => {
  const hardware = {
    cpuCores: 8,
    memoryTotalMb: 16384,
    memoryAvailableMb: 4096,
    loadAvg1: 0.5,
    diskFreeMb: 20480,
  };

  it('7 valid fingerprints preserved verbatim in the bundle', () => {
    expect(
      parseReportedCapabilities({ mcpServers: ['figma'], skills: ['deploy'], hardware }),
    ).toEqual({ mcpServers: ['figma'], skills: ['deploy'], hardware });
  });

  it('7 malformed fingerprint shape (zero cores): only hardware dropped, mcp/skills still accepted', () => {
    expect(
      parseReportedCapabilities({
        mcpServers: ['figma'],
        skills: [],
        hardware: { ...hardware, cpuCores: 0 },
      }),
    ).toEqual({ mcpServers: ['figma'], skills: [] });
  });

  it('7 pre-upgrade fingerprints without memoryTotalMb accepted as-is (read side does not fail whole rows on new fields)', () => {
    const { memoryTotalMb: _dropped, ...legacy } = hardware;
    expect(parseReportedCapabilities({ mcpServers: [], skills: [], hardware: legacy })).toEqual({
      mcpServers: [],
      skills: [],
      hardware: legacy,
    });
  });

  it('7 old daemon without hardware: list accepted, hardware absent', () => {
    expect(parseReportedCapabilities({ mcpServers: [], skills: ['a'] })).toEqual({
      mcpServers: [],
      skills: ['a'],
    });
  });

  it('7 malformed list itself (mcpServers not an array) -> whole bundle undefined, regardless of hardware validity', () => {
    expect(
      parseReportedCapabilities({ mcpServers: 'figma', skills: [], hardware }),
    ).toBeUndefined();
  });

  it('7 non-object / array -> undefined', () => {
    expect(parseReportedCapabilities(null)).toBeUndefined();
    expect(parseReportedCapabilities(['figma'])).toBeUndefined();
  });

  it('7 machineHardwareSchema rejects negative memory and non-integer cores', () => {
    expect(machineHardwareSchema.safeParse({ ...hardware, memoryAvailableMb: -1 }).success).toBe(
      false,
    );
    expect(machineHardwareSchema.safeParse({ ...hardware, memoryTotalMb: -1 }).success).toBe(false);
    expect(machineHardwareSchema.safeParse({ ...hardware, cpuCores: 2.5 }).success).toBe(false);
  });
});

describe('machine tools replace the retired boolean computer capability flags', () => {
  const browserNavigate = {
    name: 'browser_navigate',
    description: 'Open a URL in the machine browser.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    ready: true,
  };

  it('keeps a valid machineTools list verbatim', () => {
    const report = { mcpServers: [], skills: [], machineTools: [browserNavigate] };
    expect(parseReportedCapabilities(report)).toEqual(report);
    expect(machineCapabilitiesSchema.parse(report)).toEqual(report);
  });

  it('drops the whole machineTools list when any entry is invalid, without dropping the rest', () => {
    const base = { mcpServers: [], skills: [] };
    for (const machineTools of [
      [{ ...browserNavigate, name: 'BrowserNavigate' }],
      [{ ...browserNavigate, inputSchema: null }],
      [{ ...browserNavigate, ready: 'yes' }],
      [browserNavigate, { ...browserNavigate, name: 'x'.repeat(65) }],
    ]) {
      expect(parseReportedCapabilities({ ...base, machineTools })).toEqual(base);
    }
  });

  it('keeps an unavailableReason only inside the bounds and drops a malformed list', () => {
    const unavailable = {
      ...browserNavigate,
      ready: false,
      unavailableReason: 'agent-browser is not installed on this computer',
    };
    expect(
      parseReportedCapabilities({ mcpServers: [], skills: [], machineTools: [unavailable] }),
    ).toEqual({
      mcpServers: [],
      skills: [],
      machineTools: [unavailable],
    });
    expect(
      parseReportedCapabilities({
        mcpServers: [],
        skills: [],
        machineTools: [{ ...unavailable, unavailableReason: 'x'.repeat(301) }],
      }),
    ).toEqual({ mcpServers: [], skills: [] });
  });

  it('strips every deleted boolean flag instead of retaining it as a capability', () => {
    expect(
      parseReportedCapabilities({
        mcpServers: [],
        skills: [],
        computer: true,
        ownComputer: true,
        ownComputerShell: true,
        computerCallAck: true,
        screenHandoff: true,
        agentBrowser: true,
        agentBrowserStream: true,
        workspaceFileRead: true,
        ownBrowser: true,
        computerKind: 'host',
        mcpConnectors: true,
      }),
    ).toEqual({
      mcpServers: [],
      skills: [],
      ownBrowser: true,
      computerKind: 'host',
      mcpConnectors: true,
    });
  });

  it('parses ownBrowserStatus across valid states, drops invalid status, and does not carry stale connected status on merge', () => {
    const validStates = [
      {
        state: 'connected',
        layer: 'authoritative',
        daemonRunning: true,
        daemonVersion: '2.5.0',
        browserCount: 1,
        tabCount: 23,
        browserLabel: 'Chrome',
        checkedAt: 1000,
      },
      {
        state: 'pairing',
        layer: 'authoritative',
        daemonRunning: true,
        pairingCode: '482 910',
        checkedAt: 1001,
      },
      {
        state: 'paused',
        layer: 'authoritative',
        daemonRunning: true,
        checkedAt: 1002,
      },
      {
        state: 'not-connected',
        layer: 'passive',
        daemonRunning: false,
        reason: 'daemon-stopped',
        checkedAt: 1003,
      },
    ] as const;

    for (const ownBrowserStatus of validStates) {
      expect(
        parseReportedCapabilities({
          mcpServers: [],
          skills: [],
          ...(ownBrowserStatus.state === 'connected' ? { ownBrowser: true } : {}),
          ownBrowserStatus,
        }),
      ).toEqual({
        mcpServers: [],
        skills: [],
        ...(ownBrowserStatus.state === 'connected' ? { ownBrowser: true } : {}),
        ownBrowserStatus,
      });
    }

    expect(
      parseReportedCapabilities({
        mcpServers: [],
        skills: [],
        ownBrowserStatus: {
          state: 'pairing',
          layer: 'authoritative',
          daemonRunning: true,
          pairingCode: 'bad-code',
          checkedAt: 1000,
        },
      }),
    ).toEqual({ mcpServers: [], skills: [] });

    const prev = parseReportedCapabilities({
      mcpServers: [],
      skills: [],
      ownBrowser: true,
      ownBrowserStatus: validStates[0],
    });
    const next = parseReportedCapabilities({
      mcpServers: [],
      skills: [],
      ownBrowserStatus: validStates[3],
    });
    if (!next) throw new Error('expected next capabilities to parse');
    expect(mergeReportedCapabilities(prev, next, 2000)).toEqual({
      mcpServers: [],
      skills: [],
      ownBrowserStatus: validStates[3],
    });
  });

  it('negative control: the schema no longer has any of the eight deleted flag fields', () => {
    for (const flag of [
      'computer',
      'ownComputer',
      'ownComputerShell',
      'computerCallAck',
      'screenHandoff',
      'agentBrowser',
      'agentBrowserStream',
      'workspaceFileRead',
    ]) {
      expect(machineCapabilitiesSchema.shape).not.toHaveProperty(flag);
    }
  });
});

it('keeps only Codex login state and expiry in reported capabilities', () => {
  const report = {
    mcpServers: [],
    skills: [],
    codexLogin: {
      state: 'ok',
      expiresAt: 2000,
      access: 'secret',
      refresh: 'private',
    },
  };
  const expected = { mcpServers: [], skills: [], codexLogin: { state: 'ok', expiresAt: 2000 } };
  expect(parseReportedCapabilities(report)).toEqual(expected);
  expect(machineCapabilitiesSchema.parse(report)).toEqual(expected);
  expect(parseReportedCapabilities({ ...report, codexLogin: { state: 'bogus' } })).toEqual({
    mcpServers: [],
    skills: [],
  });
});

it('keeps a valid agent-reach report and drops a malformed one without losing the rest', () => {
  const report = { mcpServers: ['figma'], skills: [] };
  const agentReach = { version: '1.6.1', channels: [{ channel: 'github', status: 'unverified' }] };
  expect(parseReportedCapabilities({ ...report, agentReach })).toEqual({ ...report, agentReach });
  expect(
    parseReportedCapabilities({ ...report, agentReach: { version: '', channels: [] } }),
  ).toEqual(report);
  expect(
    parseReportedCapabilities({
      ...report,
      agentReach: { version: '1.6.1', channels: [{ channel: 'x'.repeat(33), status: 'ok' }] },
    }),
  ).toEqual(report);
});

it('keeps HTTP-ready Scrapling metadata without leaking extra fields, and accepts older reports', () => {
  const base = { mcpServers: ['docs'], skills: [] };
  expect(
    parseReportedCapabilities({ ...base, scrapling: { version: '0.5.1', cookie: 'private' } }),
  ).toEqual({ ...base, scrapling: { version: '0.5.1' } });
  for (const scrapling of [
    undefined,
    null,
    { version: '' },
    { version: 123 },
    { version: 'x'.repeat(33) },
  ]) {
    expect(parseReportedCapabilities({ ...base, scrapling })).toEqual(base);
  }
  expect(
    machineCapabilitiesSchema
      .omit({ scrapling: true })
      .parse({ ...base, scrapling: { version: '0.5.1' } }),
  ).toEqual(base);
});

it('keeps a devin report with an advertised model catalog and drops a malformed one without losing the rest', () => {
  const base = { mcpServers: [], skills: [] };
  const devin = {
    installed: true,
    version: '1.2.3',
    models: [
      { id: 'swe-3', name: 'SWE-3' },
      { id: 'adaptive', name: 'Adaptive' },
    ],
  };
  expect(parseReportedCapabilities({ ...base, devin })).toEqual({ ...base, devin });
  expect(parseReportedCapabilities({ ...base, devin: { installed: true } })).toEqual({
    ...base,
    devin: { installed: true },
  });
  for (const bad of [
    { installed: true, models: 'swe-3' },
    { installed: true, models: [{ id: '', name: 'SWE-3' }] },
    { installed: true, models: [{ value: 'swe-3', name: 'SWE-3' }] },
    { installed: 'yes', models: [] },
  ]) {
    expect(parseReportedCapabilities({ ...base, devin: bad })).toEqual(base);
  }
});

it('keeps a valid host-permissions report and drops a malformed one without losing the rest', () => {
  const report = { mcpServers: ['figma'], skills: [] };
  const hostPermissions = {
    accessibility: 'granted',
    automation: 'not_required',
    screenRecording: 'denied',
  };
  expect(parseReportedCapabilities({ ...report, hostPermissions })).toEqual({
    ...report,
    hostPermissions,
  });
  expect(
    parseReportedCapabilities({
      ...report,
      hostPermissions: { accessibility: 'granted', automation: 'not_required' },
    }),
  ).toEqual(report);
  expect(
    parseReportedCapabilities({
      ...report,
      hostPermissions: {
        accessibility: 'maybe',
        automation: 'granted',
        screenRecording: 'granted',
      },
    }),
  ).toEqual(report);
  expect(
    parseReportedCapabilities({
      ...report,
      hostPermissions: {
        accessibility: 'granted',
        automation: 'granted',
        screenRecording: 'granted',
        extra: true,
      },
    }),
  ).toEqual(report);
});

describe('Runner OS platform', () => {
  it('preserves optional distribution IDs and drops malformed metadata without losing capabilities', () => {
    const base = { mcpServers: ['figma'], skills: ['deploy'], osPlatform: 'linux' as const };
    for (const osDistribution of ['arch', 'ubuntu', 'opensuse-tumbleweed', 'a'.repeat(64)]) {
      const report = { ...base, osDistribution };
      expect(parseReportedCapabilities(report)).toEqual(report);
      expect(machineCapabilitiesSchema.parse(report)).toEqual(report);
    }
    for (const osDistribution of [
      undefined,
      null,
      42,
      '',
      'Arch',
      'arch linux',
      '../arch',
      'a'.repeat(65),
    ]) {
      expect(parseReportedCapabilities({ ...base, osDistribution })).toEqual(base);
    }
    expect(parseReportedCapabilities(base)).toEqual(base);
    expect(
      mergeReportedCapabilities({ ...base, osDistribution: 'ubuntu' }, { ...base }).osDistribution,
    ).toBe('ubuntu');
  });

  it('maps Node platform names, with Windows as its own value', () => {
    expect(osPlatformOf('linux')).toBe('linux');
    expect(osPlatformOf('darwin')).toBe('darwin');
    expect(osPlatformOf('win32')).toBe('windows');
    expect(osPlatformOf('freebsd')).toBe('other');
  });

  it('a reported windows platform survives parsing; an unknown one is dropped', () => {
    expect(
      parseReportedCapabilities({ mcpServers: [], skills: [], osPlatform: 'windows' })?.osPlatform,
    ).toBe('windows');
    expect(
      parseReportedCapabilities({ mcpServers: [], skills: [], osPlatform: 'win32' })?.osPlatform,
    ).toBeUndefined();
  });
});

describe('machine strain reads CPU utilization and memory pressure, not the load average', () => {
  const ownerMac = {
    cpuCores: 8,
    memoryTotalMb: 16_384,
    memoryAvailableMb: 6_062,
    loadAvg1: 12.4,
    loadAvg5: 12.1,
    cpuUtilization: 0.03,
    memoryPressure: 0.63,
    diskFreeMb: 182_000,
  };

  it('a Mac with load 12 on 8 cores, 3% CPU and 63% memory pressure is not strained', () => {
    expect(machineStrain(ownerMac)).toEqual([]);
  });

  it('a pinned CPU is strained even when the load average is low', () => {
    expect(
      machineStrain({ ...ownerMac, loadAvg1: 0.4, loadAvg5: 0.3, cpuUtilization: 0.97 }),
    ).toEqual(['cpu']);
  });

  it('memory pressure above 90% is strained even while some memory is still free', () => {
    expect(machineStrain({ ...ownerMac, memoryAvailableMb: 4_000, memoryPressure: 0.93 })).toEqual([
      'memory',
    ]);
  });

  it('a Runner that reports no CPU utilization is never strained by the load average alone', () => {
    const { cpuUtilization: _dropped, ...oldRunner } = ownerMac;
    expect(machineStrain({ ...oldRunner, loadAvg1: 40, loadAvg5: 30 })).toEqual([]);
  });

  it('a Runner that reports no memory pressure still strains on the available share', () => {
    const { memoryPressure: _dropped, ...oldRunner } = ownerMac;
    expect(machineStrain({ ...oldRunner, memoryAvailableMb: 1_000 })).toEqual(['memory']);
  });

  it('CPU utilization and memory pressure are fractions between 0 and 1 on the wire', () => {
    for (const bad of [
      { cpuUtilization: 1.2 },
      { cpuUtilization: -0.1 },
      { memoryPressure: 1.2 },
    ]) {
      expect(machineHardwareSchema.safeParse({ ...ownerMac, ...bad }).success).toBe(false);
    }
    expect(machineHardwareSchema.parse(ownerMac)).toEqual(ownerMac);
  });
});

describe('machineDesktopSchema & desktop stream control frames (s112 shared contract)', () => {
  const base = { mcpServers: [], skills: [] };

  it('accepts ready, all 6 unavailable reasons, permissions, detail, and install metadata', () => {
    expect(parseReportedCapabilities({ ...base, desktop: { ready: true } })?.desktop).toEqual({
      ready: true,
    });
    for (const reason of [
      'unsupported-platform',
      'no-display',
      'not-installed',
      'installing',
      'install-failed',
      'needs-permission',
      'screen-sharing-off',
    ] as const) {
      expect(
        parseReportedCapabilities({
          ...base,
          desktop: { ready: false, reason, detail: `detail-${reason}` },
        })?.desktop,
      ).toEqual({ ready: false, reason, detail: `detail-${reason}` });
    }

    const macNeedsPerm = {
      ready: false,
      reason: 'needs-permission' as const,
      detail: 'Missing macOS Screen Recording permission for CuaDriver.app',
      permissions: { accessibility: 'granted' as const, screenRecording: 'denied' as const },
      grantTarget: {
        appName: 'CuaDriver',
        bundleId: 'com.trycua.driver',
        path: '/Applications/CuaDriver.app',
        version: '0.73.7',
      },
      nextStep: 'grant-screen-recording' as const,
      install: { auto: true, command: 'cua-driver update --apply' },
    };
    expect(parseReportedCapabilities({ ...base, desktop: macNeedsPerm })?.desktop).toEqual(
      macNeedsPerm,
    );

    const macUnknown = {
      ready: false,
      reason: 'needs-permission' as const,
      permissions: { accessibility: 'unknown' as const, screenRecording: 'unknown' as const },
      grantTarget: {
        appName: 'CuaDriver',
        bundleId: 'com.trycua.driver',
        path: '/Applications/CuaDriver.app',
        version: '0.38.0',
      },
      nextStep: 'upgrade' as const,
    };
    expect(parseReportedCapabilities({ ...base, desktop: macUnknown })?.desktop).toEqual(
      macUnknown,
    );

    // Rolling-deploy compatibility: legacy boolean permissions normalize to granted/denied
    expect(
      parseReportedCapabilities({
        ...base,
        desktop: {
          ready: false,
          reason: 'needs-permission',
          permissions: { accessibility: true, screenRecording: false },
        },
      })?.desktop,
    ).toEqual({
      ready: false,
      reason: 'needs-permission',
      permissions: { accessibility: 'granted', screenRecording: 'denied' },
    });
  });

  it('preprocesses legacy protocol-6 reason no-vnc-server to not-installed during rolling deploy', () => {
    expect(
      parseReportedCapabilities({
        ...base,
        desktop: { ready: false, reason: 'no-vnc-server' },
      })?.desktop,
    ).toEqual({
      ready: false,
      reason: 'not-installed',
    });
    expect(
      machineCapabilitiesSchema.parse({
        ...base,
        desktop: { ready: false, reason: 'no-vnc-server' },
      }).desktop,
    ).toEqual({
      ready: false,
      reason: 'not-installed',
    });
    expect(
      machinePresenceBodySchema.safeParse({
        capabilities: {
          ...base,
          desktop: { ready: false, reason: 'no-vnc-server' },
        },
      }).success,
    ).toBe(true);
  });

  it('preserves optional macOS lockscreen status booleans on desktop while keeping strict validation', () => {
    expect(
      parseReportedCapabilities({
        ...base,
        desktop: {
          ready: true,
          screenLocked: true,
          loginWindow: false,
          autoUnlockConfigured: true,
        },
      })?.desktop,
    ).toEqual({
      ready: true,
      screenLocked: true,
      loginWindow: false,
      autoUnlockConfigured: true,
    });
  });

  it('rejects unknown fields on strict desktop, permissions, and install objects', () => {
    expect(
      parseReportedCapabilities({
        ...base,
        desktop: { ready: true, unexpected: 1 },
      }),
    ).toEqual(base);
    expect(
      parseReportedCapabilities({
        ...base,
        desktop: {
          ready: false,
          reason: 'needs-permission',
          permissions: { accessibility: true, screenRecording: false, extra: true },
        },
      }),
    ).toEqual(base);
    expect(
      parseReportedCapabilities({
        ...base,
        desktop: {
          ready: false,
          reason: 'not-installed',
          install: { auto: true, extra: 'no' },
        },
      }),
    ).toEqual(base);
  });

  it('parses machine.desktop.install and machine.desktop.permission_settings stream events', () => {
    expect(machineStreamEventSchema.parse({ type: 'machine.desktop.install' })).toEqual({
      type: 'machine.desktop.install',
    });
    expect(machineStreamEventSchema.parse({ type: 'machine.desktop.permission_settings' })).toEqual(
      {
        type: 'machine.desktop.permission_settings',
      },
    );
    expect(
      machineStreamEventSchema.parse({
        type: 'machine.desktop.permission_settings',
        permission: 'screenRecording',
      }),
    ).toEqual({
      type: 'machine.desktop.permission_settings',
      permission: 'screenRecording',
    });
  });

  it('parses machine.desktop.start_driver stream event', () => {
    expect(machineStreamEventSchema.parse({ type: 'machine.desktop.start_driver' })).toEqual({
      type: 'machine.desktop.start_driver',
    });
  });

  it('runnerNeedsVersionUpdate escapes 0.2.0-hot.* toward 0.1.x while rejecting real downgrades', () => {
    expect(
      runnerNeedsVersionUpdate(
        {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.2.0-hot.20261214171008.g915cb6f',
        },
        '0.1.900',
      ),
    ).toBe(true);
    expect(
      runnerNeedsVersionUpdate(
        {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.1.901',
        },
        '0.1.900',
      ),
    ).toBe(false);
    expect(
      runnerNeedsVersionUpdate(
        {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.2.0-hot.20261214171008.g915cb6f',
        },
        '0.2.0-hot.20261214180000.g1111111',
      ),
    ).toBe(true);
    expect(
      runnerNeedsVersionUpdate(
        {
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.2.0-hot.20261214180000.g1111111',
        },
        '0.2.0-hot.20261214171008.g915cb6f',
      ),
    ).toBe(false);
  });
});

describe('antigravity report', () => {
  it('keeps the mark of a model whose effort menu Antigravity could not confirm', () => {
    const report = antigravityReportSchema.parse({
      installed: true,
      models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', thinkingUnknown: true }],
    });
    expect(report.models?.[0]?.thinkingUnknown).toBe(true);
  });
});

describe('Runner OS version', () => {
  it('preserves a clean osVersion, drops malformed ones, and keeps the last one when a report omits it', () => {
    const base = { mcpServers: [], skills: [], osPlatform: 'linux' as const };
    for (const osVersion of ['24.04', '12', '11', '3.20']) {
      const report = { ...base, osVersion };
      expect(parseReportedCapabilities(report)).toEqual(report);
      expect(machineCapabilitiesSchema.parse(report)).toEqual(report);
    }
    for (const osVersion of [undefined, null, 42, '', '24.04 LTS', '../x', 'a'.repeat(33)]) {
      expect(parseReportedCapabilities({ ...base, osVersion })).toEqual(base);
    }
    expect(mergeReportedCapabilities({ ...base, osVersion: '24.04' }, { ...base }).osVersion).toBe(
      '24.04',
    );
  });
});

describe('parseReportedCapabilities element-by-element filtering (#7787)', () => {
  it('preserves valid runtimes and harnesses while silently dropping retired or unknown runtime entries', () => {
    const ops = {
      open: 'supported',
      prompt: 'supported',
      stream: 'supported',
      abort: 'supported',
      dispose: 'supported',
      resume: 'supported',
      appendSystemPrompt: 'supported',
      replaceSystemPrompt: 'supported',
      stdioHostTools: 'supported',
      httpHostToolsWithCredentials: 'supported',
      installation: 'supported',
      login: 'supported',
      accountUsage: 'supported',
      upgrade: 'supported',
    } as const;

    const parsed = parseReportedCapabilities({
      mcpServers: [],
      skills: [],
      runtimes: [
        {
          runtime: 'claude',
          installState: 'available',
          installable: true,
          authState: 'logged_in',
          probedAt: 1_750_000_000_000,
        },
        {
          runtime: 'retired-non-mcp-harness',
          installState: 'available',
          installable: false,
          authState: 'logged_out',
          probedAt: 1_750_000_000_000,
        },
      ],
      harnesses: [
        {
          runtime: 'codex',
          version: '1.0.0',
          probedAt: 1_750_000_000_000,
          operations: ops,
        },
        {
          runtime: 'retired-non-mcp-harness',
          version: '1.0.0',
          probedAt: 1_750_000_000_000,
          operations: ops,
        },
      ],
    });

    expect(parsed?.runtimes).toHaveLength(1);
    expect(parsed?.runtimes?.[0]?.runtime).toBe('claude');
    expect(parsed?.harnesses).toHaveLength(1);
    expect(parsed?.harnesses?.[0]?.runtime).toBe('codex');
  });
});
