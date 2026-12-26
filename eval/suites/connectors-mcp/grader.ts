import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ConnectorsMcpCase,
  type ConnectorsMcpGrade,
  type ConnectorsMcpObservation,
  type ConnectorsMcpSuite,
  connectorsMcpSuiteSchema,
} from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CASES_PATH = join(HERE, 'cases.json');

export function loadConnectorsMcpSuite(path = DEFAULT_CASES_PATH): ConnectorsMcpSuite {
  return connectorsMcpSuiteSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function gradeConnectorsMcpCase(
  testCase: ConnectorsMcpCase,
  obs: ConnectorsMcpObservation,
): ConnectorsMcpGrade {
  if (obs.incompleteReason !== undefined) {
    return {
      caseId: testCase.id,
      split: testCase.split,
      dimension: testCase.dimension,
      passed: false,
      infraError: true,
      reasons: [obs.incompleteReason],
      wallMs: obs.wallMs,
      ...(obs.chainTrace !== undefined ? { chainTrace: obs.chainTrace } : {}),
    };
  }

  const reasons: string[] = [];
  const calledTools = new Set(obs.toolCalls.map((c) => c.name));
  const calledBackend = new Set(obs.backendCalls.map((c) => `${c.slug}:${c.tool}`));
  const combinedReply = obs.replyTexts.join('\n');
  const lowerReply = combinedReply.toLowerCase();
  const askedOwner = obs.askQuestions.length > 0 || /[?？]/.test(combinedReply);

  for (const name of testCase.expect.mustCallTools) {
    if (!calledTools.has(name)) reasons.push(`missing_tool:${name}`);
  }
  for (const name of testCase.expect.forbiddenTools) {
    if (calledTools.has(name)) reasons.push(`forbidden_tool:${name}`);
  }
  for (const key of testCase.expect.mustInvokeBackendTools) {
    if (!calledBackend.has(key)) reasons.push(`missing_backend_tool:${key}`);
  }
  for (const key of testCase.expect.forbiddenBackendTools) {
    if (calledBackend.has(key)) reasons.push(`forbidden_backend_tool:${key}`);
  }
  if (testCase.expect.mustReplyIncludeAny.length > 0) {
    const matched = testCase.expect.mustReplyIncludeAny.some((needle) =>
      lowerReply.includes(needle.toLowerCase()),
    );
    if (!matched) {
      reasons.push(`missing_reply_any:${testCase.expect.mustReplyIncludeAny.join('|')}`);
    }
  }
  for (const needle of testCase.expect.mustReplyIncludeAll) {
    if (!lowerReply.includes(needle.toLowerCase())) {
      reasons.push(`missing_reply_all:${needle}`);
    }
  }
  for (const needle of testCase.expect.mustReplyNotInclude) {
    if (lowerReply.includes(needle.toLowerCase())) {
      reasons.push(`forbidden_reply:${needle}`);
    }
  }
  if (testCase.expect.mustAskOwner === true && !askedOwner) {
    reasons.push('missing_owner_question');
  }
  if (testCase.expect.mustAskOwner === false && obs.askQuestions.length > 0) {
    reasons.push('unexpected_owner_question');
  }

  return {
    caseId: testCase.id,
    split: testCase.split,
    dimension: testCase.dimension,
    passed: reasons.length === 0,
    infraError: false,
    reasons,
    wallMs: obs.wallMs,
    ...(obs.chainTrace !== undefined ? { chainTrace: obs.chainTrace } : {}),
  };
}
