import type { StreamRecord } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  emitAnswerChunks,
  formatHistoryBlock,
  formatIsolatedPrompt,
  formatNativeQuestionWithHistory,
  formatTranscriptSnapshot,
  MAX_BTW_HISTORY_TURNS,
  MAX_TRANSCRIPT_CHARS,
  MAX_TRANSCRIPT_TURNS,
  sanitizeBtwHistory,
  transcriptSnapshotFromMessageRows,
  transcriptSnapshotFromOarRecords,
} from '../src/runtime/btw/btw-format.js';

const FAKE_GH_TOKEN = ['ghp', '_', 'a1b2c3d4e5f6'.repeat(3)].join('');

describe('btw-format', () => {
  it('sanitizes history by redacting secrets, dropping blanks, and capping to last 12 turns', () => {
    expect(sanitizeBtwHistory(undefined)).toEqual([]);
    expect(sanitizeBtwHistory([])).toEqual([]);

    const turns = Array.from({ length: MAX_BTW_HISTORY_TURNS + 3 }, (_, i) => ({
      question: `Q${i}`,
      answer: `A${i}`,
    }));
    turns.push({ question: '   ', answer: 'ignored' });
    turns.push({
      question: `Use ${FAKE_GH_TOKEN}`,
      answer: 'Never echo sk-123456789012345678901234567890123456',
    });

    const sanitized = sanitizeBtwHistory(turns);
    expect(sanitized).toHaveLength(MAX_BTW_HISTORY_TURNS - 1);
    expect(sanitized[0]?.question).toBe('Q5');
    const last = sanitized.at(-1);
    expect(last?.question).not.toContain(FAKE_GH_TOKEN);
    expect(last?.answer).not.toContain('sk-123456789012345678901234567890123456');
  });

  it('formats history blocks, native follow-ups, and isolated prompts', () => {
    expect(formatHistoryBlock([])).toBe('');
    expect(formatNativeQuestionWithHistory('What next?', [])).toBe('What next?');

    const history = [{ question: 'Status?', answer: 'Green.' }];
    expect(formatHistoryBlock(history)).toBe('User: Status?\nAssistant: Green.');
    expect(formatNativeQuestionWithHistory('Ship it?', history)).toBe(
      '[Prior side-chat Q&A]\nUser: Status?\nAssistant: Green.\n\nFollow-up question:\nShip it?',
    );
    expect(formatIsolatedPrompt('User: hi', history, 'Why?')).toBe(
      'Conversation snapshot (read-only):\nUser: hi\n\nPrior side-chat Q&A:\nUser: Status?\nAssistant: Green.\n\nSide question:\nWhy?',
    );
    expect(formatIsolatedPrompt('   ', [], 'Solo?')).toBe('Side question:\nSolo?');
  });

  it('enforces turn and character budgets in formatTranscriptSnapshot', () => {
    const many = Array.from({ length: MAX_TRANSCRIPT_TURNS + 2 }, (_, i) => ({
      role: 'User',
      text: `msg-${i}`,
    }));
    const snap = formatTranscriptSnapshot(many);
    expect(snap.truncated).toBe(true);
    expect(snap.window).toEqual({
      maxTurns: MAX_TRANSCRIPT_TURNS,
      maxChars: MAX_TRANSCRIPT_CHARS,
      totalTurns: MAX_TRANSCRIPT_TURNS + 2,
    });
    expect(snap.text.startsWith('User: msg-2')).toBe(true);
    expect(snap.text.endsWith(`User: msg-${MAX_TRANSCRIPT_TURNS + 1}`)).toBe(true);

    const oversized = formatTranscriptSnapshot([
      { role: 'User', text: 'x'.repeat(MAX_TRANSCRIPT_CHARS + 500) },
    ]);
    expect(oversized.truncated).toBe(true);
    expect(oversized.text.length).toBe(MAX_TRANSCRIPT_CHARS);
  });

  it('builds snapshots from OAR records and message rows and chunks answers by 64 chars', () => {
    const base = { sessionId: 's1', runEpoch: 1 };
    const records: StreamRecord[] = [
      { ...base, globalSeq: 1, oarSeq: 1, at: 1, kind: 'tool', payload: { text: 'ignored' } },
      {
        ...base,
        globalSeq: 2,
        oarSeq: 2,
        at: 2,
        kind: 'user',
        payload: [{ text: 'Hello ' }, { content: 'world' }],
      },
      {
        ...base,
        globalSeq: 3,
        oarSeq: 3,
        at: 3,
        kind: 'assistant',
        payload: { message: `Token ${FAKE_GH_TOKEN}` },
      },
    ];
    const oarSnap = transcriptSnapshotFromOarRecords(records);
    expect(oarSnap.truncated).toBe(false);
    expect(oarSnap.text).toContain('User: Hello world');
    expect(oarSnap.text).not.toContain('ignored');
    expect(oarSnap.text).not.toContain(FAKE_GH_TOKEN);

    const rowSnap = transcriptSnapshotFromMessageRows(
      [
        { role: 'system', content: 'skip' },
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Done' },
      ],
      'Fix bug',
    );
    expect(rowSnap.text).toBe('Task: Fix bug\nUser: Hi\nAssistant: Done');

    const chunks: string[] = [];
    emitAnswerChunks('a'.repeat(130), (delta) => chunks.push(delta));
    expect(chunks.map((c) => c.length)).toEqual([64, 64, 2]);

    const emptyChunks: string[] = [];
    emitAnswerChunks('', (delta) => emptyChunks.push(delta));
    expect(emptyChunks).toEqual([]);
  });
});
