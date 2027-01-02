import { describe, expect, it } from 'vitest';
import {
  extractCardMetadata,
  parsePendingCardContent,
} from '../src/node/task-cli/questions-commands.js';
import {
  ACTION_PROPOSAL_CARD_MARKER,
  OAR_QUESTION_SESSION_PREFIX,
  OAR_SESSION_PREFIX,
} from '../src/protocol/markers.js';
import { ASK_USER_QUESTION_KIND } from '../src/protocol/message.js';

describe('node/task-cli/questions-commands', () => {
  it('parses valid pending question cards from objects or JSON strings and rejects non-pending or invalid payloads', () => {
    const valid = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'req-1',
      status: 'pending',
      questions: [{ header: 'Approve', question: 'Run cmd?', options: [{ label: 'Yes' }] }],
    };
    expect(parsePendingCardContent(valid)).toEqual(valid);
    expect(parsePendingCardContent(`  ${JSON.stringify(valid)}  `)).toEqual(valid);

    expect(parsePendingCardContent('plain text')).toBeNull();
    expect(parsePendingCardContent('{bad json')).toBeNull();
    expect(parsePendingCardContent(null)).toBeNull();
    expect(parsePendingCardContent([])).toBeNull();
    expect(parsePendingCardContent({ ...valid, kind: 'other' })).toBeNull();
    expect(parsePendingCardContent({ ...valid, status: 'answered' })).toBeNull();
    expect(parsePendingCardContent({ ...valid, requestId: 123 })).toBeNull();
    expect(parsePendingCardContent({ ...valid, questions: 'nope' })).toBeNull();
  });

  it('extracts approval/question kind, sessionId, and proposalId from markers, forwardedFrom, and decision options', () => {
    const proposal = extractCardMetadata({
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'r1',
      status: 'pending',
      questions: [],
      askedFor: [`${ACTION_PROPOSAL_CARD_MARKER}prop-42`],
    });
    expect(proposal).toEqual({ kind: 'approval', sessionId: null, proposalId: 'prop-42' });

    const oarQuestion = extractCardMetadata({
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'r2',
      status: 'pending',
      questions: [{ header: 'Pick', question: 'Which?', options: [{ label: 'A' }] }],
      askedFor: [`${OAR_QUESTION_SESSION_PREFIX}sess-q`],
    });
    expect(oarQuestion).toEqual({ kind: 'question', sessionId: 'sess-q', proposalId: null });

    const oarApproval = extractCardMetadata({
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'r3',
      status: 'pending',
      questions: [],
      askedFor: [`${OAR_SESSION_PREFIX}sess-a`],
    });
    expect(oarApproval).toEqual({ kind: 'approval', sessionId: 'sess-a', proposalId: null });

    const optionApproval = extractCardMetadata({
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'r4',
      status: 'pending',
      questions: [
        {
          header: 'Allow',
          question: 'Proceed?',
          options: [
            { label: 'Allow once', decision: 'allow-once' },
            { label: 'Deny', decision: 'refuse' },
          ],
        },
      ],
      forwardedFrom: { todoId: 't1', buildId: 'b1', requestId: 'r4' },
    });
    expect(optionApproval).toEqual({ kind: 'approval', sessionId: 'b1', proposalId: null });
  });
});
