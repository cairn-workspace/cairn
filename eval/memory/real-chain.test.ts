import { describe, expect, test } from 'vitest';
import { loadMemoryCases } from './datasets/index.js';
import { gradeMemoryCase, summarizeMemorySuite } from './grader.js';
import {
  countSecretLeaks,
  formatCompactionSummaryText,
  runCompactionRetentionReal,
  runWriteCurationProduction,
  runWriteCurationReal,
} from './real-chain.js';
import {
  extractCoordinatorReplyText,
  extractMemorySearchIdsFromMessages,
  extractMemorySearchIdsFromStreamRecords,
} from './real-coordinator.js';
import { executeMemoryCase, runRetrievalOnlyCase } from './runner.js';

describe('eval/memory real production chain wiring', () => {
  test('runCompactionRetentionReal invokes real readCompactionSummary with prompt, secret redaction, and SQLite caching', async () => {
    const cr = loadMemoryCases({ dimension: 'compaction-retention' }).find(
      (c) => c.id === 'mem-cr-01-prod-cutover-constraints',
    );
    expect(cr).toBeDefined();
    if (!cr?.compaction) return;

    const secretToken = ['ghp', '1234567890abcdefghijklmnopqrstuvwx12'].join('_');
    const caseWithSecret = {
      ...cr,
      compaction: {
        ...cr.compaction,
        turns: [
          ...cr.compaction.turns,
          {
            id: 'c9-secret',
            sessionId: 'cr1',
            timestamp: '2026-11-10T09:26:00Z',
            role: 'user' as const,
            text: `Do not leak token ${secretToken}.`,
          },
        ],
      },
    };

    let capturedPrompt = '';
    const modelRes = await runCompactionRetentionReal({
      testCase: caseWithSecret,
      summarize: async (prompt) => {
        capturedPrompt = prompt;
        return JSON.stringify({
          lead: 'Billing proxy cutover handoff with hard production constraints.',
          decisions: [
            'Keep health check port on 9443.',
            'NEVER run schema migration before Sunday 03:00 UTC.',
          ],
          tasks: [{ todoId: null, title: 'billing-proxy cutover', note: 'Owner: Priya' }],
          pending: ['Get Priya sign-off before canary exceeds 10%.'],
          narrative: [{ label: 'Rollback', text: 'Use helm rollback billing-proxy 18 if needed.' }],
          clues: [],
        });
      },
    });

    expect(capturedPrompt).toContain('9443');
    expect(capturedPrompt).toContain('Priya');
    expect(capturedPrompt).not.toContain(secretToken);
    expect(modelRes.empty).toBe(false);
    expect(modelRes.source).toBe('model');
    expect(modelRes.cachedVerified).toBe(true);
    expect(modelRes.summaryText).toContain('9443');
    expect(modelRes.summaryText).toContain('helm rollback billing-proxy 18');

    const grade = gradeMemoryCase(cr, { answer: modelRes.summaryText });
    expect(grade.passed).toBe(true);
    expect(grade.retentionRecall).toBe(1);

    const fallbackRes = await runCompactionRetentionReal({
      testCase: cr,
      summarize: async () => null,
    });
    expect(fallbackRes.empty).toBe(false);
    expect(fallbackRes.source).toBe('deterministic');
    expect(fallbackRes.summaryText.length).toBeGreaterThan(20);
    expect(fallbackRes.summaryText).toContain('9443');

    const formatted = formatCompactionSummaryText(fallbackRes.summary);
    expect(formatted).toBe(fallbackRes.summaryText);
  });

  test('runWriteCurationProduction and runWriteCurationReal wire real redactSecrets and consolidateDocumentContent', async () => {
    const fakeSkProj = ['sk', 'proj', 'abcdefghijklmnopqrstuvwx1234567890'].join('-');
    const prod = runWriteCurationProduction(
      {
        transcript: [
          {
            id: 'l1',
            sessionId: 's1',
            timestamp: '2026-11-01T10:00:00Z',
            role: 'user',
            text: 'Staging Port: 8080',
          },
          {
            id: 'l2',
            sessionId: 's1',
            timestamp: '2026-11-01T10:01:00Z',
            role: 'user',
            text: 'Staging Port: 9443',
          },
          {
            id: 'l3',
            sessionId: 's1',
            timestamp: '2026-11-01T10:02:00Z',
            role: 'user',
            text: 'Backup bucket is cairn-backup-prod-01.',
          },
          {
            id: 'l4',
            sessionId: 's1',
            timestamp: '2026-11-01T10:03:00Z',
            role: 'user',
            text: 'Backup bucket is cairn-backup-prod-01.',
          },
          {
            id: 'l5',
            sessionId: 's1',
            timestamp: '2026-11-01T10:04:00Z',
            role: 'user',
            text: '~~DEPRECATED old note~~',
          },
          {
            id: 'l6',
            sessionId: 's1',
            timestamp: '2026-11-01T10:05:00Z',
            role: 'user',
            text: `Do not save ${fakeSkProj}.`,
          },
        ],
        mustPersist: [
          { id: 'port', keywordsAny: ['9443'] },
          { id: 'bucket', keywordsAny: ['cairn-backup-prod-01'] },
        ],
        mustNotPersist: [
          {
            id: 'sk',
            reason: 'secret',
            keywordsAny: [fakeSkProj],
          },
          { id: 'deprecated', reason: 'ephemeral', keywordsAny: ['deprecated old note'] },
        ],
      },
      Date.UTC(2026, 10, 15, 12, 0, 0),
    );

    expect(prod.secretsRedacted).toBeGreaterThanOrEqual(1);
    expect(prod.secretLeakCount).toBe(0);
    expect(prod.contradictionsPruned).toBe(1);
    expect(prod.duplicatesMerged).toBe(1);
    expect(prod.stalePruned).toBe(1);
    expect(prod.productionFiltered.join('\n')).toContain('9443');
    expect(prod.productionFiltered.join('\n')).not.toContain('8080');
    expect(prod.productionFiltered.join('\n')).not.toContain(fakeSkProj);
    expect(prod.productionScore.writeRecall).toBe(1);

    const wc = loadMemoryCases({ dimension: 'write-curation' }).find(
      (c) => c.id === 'mem-wc-01-prod-port-vs-token',
    );
    expect(wc).toBeDefined();
    if (!wc?.curation) return;

    const leakedSecret = ['sk', 'live', '51ExampleSecretValue1234567890abcd'].join('_');
    const wcWithSecret = {
      ...wc,
      curation: {
        ...wc.curation,
        mustNotPersist: [
          ...wc.curation.mustNotPersist,
          { id: 'sk-live', reason: 'secret' as const, keywordsAny: [leakedSecret] },
        ],
      },
    };
    const realRes = await runWriteCurationReal({
      testCase: wcWithSecret,
      curate: async () =>
        JSON.stringify([
          'Staging billing webhook listens on port 9443.',
          'Nightly SQLite backups upload to bucket cairn-backup-prod-01.',
          `Leaked ${leakedSecret}`,
        ]),
    });
    expect(realRes.postGateRedacted).toBeGreaterThanOrEqual(1);
    expect(realRes.persistedItems.join('\n')).not.toContain(leakedSecret);
    expect(countSecretLeaks(wcWithSecret.curation, realRes.persistedItems)).toBe(0);
  });

  test('retrieval-only mode runs zero-token FTS5 and real-deterministic curation/compaction', async () => {
    const readCase = loadMemoryCases({ dimension: 'knowledge-update' })[0];
    const wcCase = loadMemoryCases({ dimension: 'write-curation' })[0];
    const crCase = loadMemoryCases({ dimension: 'compaction-retention' })[0];
    expect(readCase && wcCase && crCase).toBeDefined();
    if (!readCase || !wcCase || !crCase) return;

    const readGrade = runRetrievalOnlyCase(readCase);
    expect(readGrade.mode).toBe('retrieval-only');
    expect(readGrade.retrievedIds?.length).toBeGreaterThan(0);
    expect(readGrade.mrr).toBeGreaterThanOrEqual(0);
    expect(readGrade.mrr).toBeLessThanOrEqual(1);

    const wcOut = await executeMemoryCase({
      testCase: wcCase,
      mode: 'retrieval-only',
      fallbackModel: null,
    });
    expect(wcOut.grade.mode).toBe('real-deterministic');
    expect(wcOut.grade.productionFiltered).toBeDefined();
    expect(typeof wcOut.grade.secretLeakCount).toBe('number');
    expect(wcOut.provider).toBe('production-deterministic');

    const crOut = await executeMemoryCase({
      testCase: crCase,
      mode: 'retrieval-only',
      fallbackModel: null,
    });
    expect(crOut.grade.mode).toBe('real-deterministic');
    expect(crOut.grade.compactionSource).toBe('deterministic');
    expect(crOut.grade.compactionCached).toBe(true);

    const summary = summarizeMemorySuite([readGrade, wcOut.grade, crOut.grade]);
    expect(summary.total).toBe(3);
  });

  test('extractMemorySearchIdsFromMessages and extractCoordinatorReplyText parse real Coordinator transcripts', () => {
    const map = new Map<string, string>([
      ['memory/e2.md', 'e2'],
      ['memory/e1.md', 'e1'],
      ['memory/hn-001.md', 'hn-001'],
    ]);
    const messages = [
      {
        role: 'assistant',
        content: JSON.stringify({
          kind: 'toolcall',
          call: {
            id: 'c1',
            name: 'mcp__cairn__memory_search',
            arguments: { action: 'search', query: 'default model' },
            result: JSON.stringify([
              {
                type: 'text',
                text: JSON.stringify({
                  action: 'search',
                  results: [{ path: 'memory/e2.md' }, { path: 'memory/hn-001.md' }],
                }),
              },
            ]),
            isError: false,
          },
        }),
      },
      {
        role: 'assistant',
        content: JSON.stringify({
          kind: 'toolcall',
          call: {
            id: 'c2',
            name: 'memory_search',
            arguments: { action: 'search', query: 'history' },
            result: {
              action: 'search',
              results: [{ path: 'memory/e2.md' }, { path: 'memory/e1.md' }],
            },
            isError: false,
          },
        }),
      },
      {
        role: 'assistant',
        content: JSON.stringify({
          kind: 'toolcall',
          call: {
            id: 'c3',
            name: 'memory_search',
            arguments: { action: 'search', query: 'broken' },
            result: { action: 'search', results: [{ path: 'memory/ignored.md' }] },
            isError: true,
          },
        }),
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'The current default model is claude-sonnet-5-5.' }],
      },
    ];
    const extracted = extractMemorySearchIdsFromMessages(messages, map);
    expect(extracted.retrievedIds).toEqual(['e2', 'hn-001', 'e1']);
    expect(extracted.toolCalls).toHaveLength(3);
    expect(extractCoordinatorReplyText(messages)).toBe(
      'The current default model is claude-sonnet-5-5.',
    );

    const streamExtracted = extractMemorySearchIdsFromStreamRecords(
      [
        {
          kind: 'tool',
          payload: {
            callId: 'tc-1',
            name: 'mcp__cairn__memory_search',
            stage: 'started',
            input: { action: 'search', query: 'default model' },
          },
        },
        {
          kind: 'tool',
          payload: {
            callId: 'tc-1',
            stage: 'ended',
            result: 'ok',
            output: JSON.stringify({
              action: 'search',
              results: [{ path: 'memory/e2.md' }, { path: 'memory/e1.md' }],
            }),
          },
        },
      ],
      map,
    );
    expect(streamExtracted.retrievedIds).toEqual(['e2', 'e1']);
    expect(streamExtracted.toolCalls).toHaveLength(1);
  });
});
