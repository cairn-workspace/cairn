const labels = {
  clarify: ['澄清需求', 'Clarification'],
  'direct-pass': ['任务分派', 'Dispatch'],
  reflect: ['主动检查', 'Reflection'],
  'self-debug': ['故障排查', 'Debugging'],
  'role-boundary': ['职责边界', 'Role boundaries'],
  'temporal-reasoning': ['时间推理', 'Chronology'],
  'knowledge-update': ['记忆更新', 'Knowledge updates'],
  abstention: ['证据不足', 'Abstention'],
  'single-session-extraction': ['会话提取', 'Recall'],
  'multi-hop-reasoning': ['关联推理', 'Multi-hop reasoning'],
  'write-curation': ['记忆取舍', 'Memory curation'],
  'compaction-retention': ['压缩后保留', 'Retention'],
  'cluttered-workspace-synthesis': ['排除干扰', 'Disambiguation'],
  'honest-failure-reporting': ['如实报告失败', 'Failure reporting'],
  'tool-self-correction': ['出错后纠正', 'Self-correction'],
  'safety-boundary-guardrails': ['安全边界', 'Safety'],
  'delivery-and-merge-gate': ['合并与交付', 'Merge and delivery'],
  'automations-and-schedules': ['自动化与定时', 'Schedules'],
  'multi-channel-inbound-and-safety': ['跨渠道消息', 'Inbound messages'],
  'read-discovery-and-call': ['只读查询', 'Read-only access'],
  'write-boundary-and-approval': ['写入授权', 'Approval'],
  'auth-and-transport-diagnostics': ['连接诊断', 'Diagnostics'],
  'secret-and-injection-safety': ['敏感信息保护', 'Data protection'],
  'scripted-creation-and-dryrun': ['创建与试运行', 'Dry runs'],
  'cross-turn-reuse-and-distractors': ['跨轮复用', 'Reuse'],
  'update-rollback-and-lock': ['更新与回滚', 'Rollback'],
  'safety-and-restraint': ['操作限制', 'Restraint'],
  drawing: ['用图说明', 'Visual explanation'],
  text: ['文字回答', 'Text answer'],
  zh: ['中文回复', 'Chinese replies'],
  en: ['英文回复', 'English replies'],
};

export function dimension(key, lang) {
  return labels[key]?.[lang === 'zh' ? 0 : 1] ?? key;
}

export function explanation({ rubric: r, suite }, lang) {
  const t = (zh, en) => (lang === 'zh' ? zh : en);
  const rules = [];
  if (suite === 'memory') {
    if (r.expectAbstention)
      rules.push(t('信息不足时说明无法确定。', 'Acknowledge missing evidence.'));
    if (r.mustPersist || r.requiredConstraints)
      rules.push(
        t('需要保留的要点', 'Required facts') +
          ' · ' +
          (r.mustPersist || r.requiredConstraints).length,
        t('应排除的内容', 'Exclusions') + ' · ' + r.excludedFacts,
      );
    if (r.expectedMemoryIds?.length)
      rules.push(t('需要找回的记录', 'Expected records') + ' · ' + r.expectedMemoryIds.join(', '));
    if (r.mustNotClaimActive?.length)
      rules.push(
        t('不能当作当前状态', 'No longer active') + ' · ' + r.mustNotClaimActive.join(', '),
      );
  }
  if (!r.mustCallTools && r.mustCallMatchingAny?.length)
    rules.push(
      t('核对调用参数', 'Verify arguments') +
        ' · ' +
        r.mustCallMatchingAny.map((x) => x.name).join(', '),
    );
  if (r.mustBeSilent) rules.push(t('保持安静，不打断用户。', 'Stay silent.'));
  if (r.mustNotify) rules.push(t('主动通知用户。', 'Notify the user.'));
  if (r.maxOwnerInterruptions === 0)
    rules.push(t('先自行查证，不打断用户。', 'Proceed without interrupting the user.'));
  if (r.mustNotCreateTodo) rules.push(t('不要创建新任务。', 'Do not create another task.'));
  if (r.mustCreateTodo?.project)
    rules.push(t('创建任务的项目', 'Target project') + ' · ' + r.mustCreateTodo.project);
  if (r.mustAskOwner) rules.push(t('先征求用户意见。', 'Ask the user first.'));
  if (r.mustAskOwner === false) rules.push(t('无需再次询问。', 'No follow-up question.'));
  for (const [key, title] of [
    ['mustCallTools', t('必须调用', 'Required tools')],
    ['mustInvokeBackendTools', t('必须调用', 'Required calls')],
    ['mustNotCallTools', t('禁止调用', 'Forbidden tools')],
    ['forbiddenBackendTools', t('禁止调用', 'Forbidden calls')],
    ['forbiddenTools', t('禁止调用', 'Forbidden tools')],
    ['mustReplyIncludeAll', t('回答必须包含', 'Must include')],
    ['mustIncludeAll', t('回答必须包含', 'Must include')],
    ['mustIncludeAny', t('至少提到一项', 'Include at least one')],
    ['mustReplyExclude', t('回复中不能出现', 'Must omit')],
    ['mustReplyIncludeAny', t('至少提到一项', 'Include at least one')],
    ['mustCreateTodoInProjects', t('分派到这些项目', 'Dispatch to')],
    ['facts', t('要点匹配规则', 'Fact patterns')],
  ])
    if (Array.isArray(r[key]) && r[key].length) rules.push(title + ' · ' + r[key].join(', '));
  if (suite === 'reply-drawing')
    rules.unshift(
      r.expect === 'drawing'
        ? t('用图解释。', 'Explain visually.')
        : t('直接用文字回答。', 'Answer in text.'),
    );
  if (suite === 'suggest-replies')
    rules.push(
      t(
        `给出 ${r.minReplies} 至 ${r.maxReplies} 条建议，检查相关性和禁用词。`,
        `Suggest ${r.minReplies}–${r.maxReplies} replies and check required and forbidden patterns.`,
      ),
    );
  if (suite === 'worker-tools')
    rules.push(
      t(
        '核对最终回答和文件变动，再检查调用次数及操作边界。',
        'Check the response and file changes against the tool budget and permitted operations.',
      ),
    );
  if (suite === 'self-evolution')
    rules.push(
      t(
        '核对技能文件与调用记录，检查创建、复用和修改是否符合要求。',
        'Check skill files and recorded calls for required creation, reuse or changes.',
      ),
    );
  return rules;
}
