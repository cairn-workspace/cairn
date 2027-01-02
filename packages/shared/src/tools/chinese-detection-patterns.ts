export const UNSAFE_OPTION_ACTION_ZH =
  /(?:批准|同意|确认|允许)?(?:发送|发出|发邮件|发信|群发|发消息|发短信|回复|转发|发布|发帖|提交|通知|联系|删除|清空|销毁|移除|覆盖|重置|吊销|支付|付款|扣款|购买|下单|订购|订阅|充值|续费|转账|推送|部署|合并|执行(?!机)|授权|安装|密钥|密码|凭据|凭证|令牌)/;

export const UNSAFE_DESCRIPTION_ACTION_ZH =
  /(?:发送|发出|发邮件|发信|发消息|对外|群发|发布|推送|部署|删除|清空|销毁|覆盖|重置|吊销|支付|付款|扣款|购买|下单|订阅|充值|转账|安装|密钥|密码|凭据|凭证|令牌)/;

export const UNSAFE_QUESTION_CONTEXT_ZH =
  /(?:发送|发出|发邮件|发消息|邮件|对外|群发|发布|推送|部署|删除|清空|覆盖|重置|吊销|授权|支付|付款|扣款|下单|订阅|充值|转账|安装|密钥|密码|凭据|凭证|令牌|批准|确认发)/;

export const AFFIRMATIVE_OPTION_ZH =
  /^(?:是|好|好的|确认|同意|批准|允许|继续|可以|行|发吧|安装)(?:[，。,.!！\s]|$)/;

export const NEGATED_ACTION_ZH =
  /(?:不|不要|别|先别|暂不|暂缓|无需|不用|不必|不会|取消(?!订阅)|拒绝|跳过)[^，。；,.!?()（）并然后再且但]*/g;

export const IRREVERSIBLE_ACTION =
  /删除|删掉|删了|强制合并|强推|合并(?![^\n]*(?:pr|pull\s*request|分支|任务|到\s*main|进|队列))|关闭|撤销|回滚|丢弃|覆盖(?!率|面|范围|场景|边界|测试|用例|情况|所有|全部|更多|到|以下|上述)|清空|重置|卸载|退订|取消订阅|\b(?:delete|remove|merge|close|revert|discard|overwrite|reset|uninstall|unsubscribe)\b/i;

export const QUICK_REPLY_DESTRUCTIVE_ACTION =
  /删除|删掉|删了|强制合并|强推|撤销|回滚|丢弃|覆盖(?!率|面|范围|场景|边界|测试|用例|情况|所有|全部|更多|到|以下|上述)|清空|重置|卸载|退订|取消订阅|注销账号|关闭账号|--admin\b|\b(?:delete|remove|drop|purge|clear|wipe|revert|discard|overwrite|reset|uninstall|unsubscribe|force[- ]?push|force[- ]?merge|close\s+account)\b/i;

export const NEGATED_ACTION_EN =
  /\b(?:do\s+not|don['’]t|never|cancel|decline|refuse|reject|skip|abort|stop|without|no|avoid|not)\b(?:(?!\b(?:and|then|but)\b)[^,.;!?()])*/gi;

export function stripNegatedActions(text: string): string {
  return text.replace(NEGATED_ACTION_EN, ' ').replace(NEGATED_ACTION_ZH, ' ');
}

export const QUOTA_TURN_ERROR_PATTERN =
  /insufficient_quota|insufficient.balance|quota|billing|余额|额度|积分不足|点数不足/i;

export const QUOTA_EXHAUSTED_ZH_RE =
  /(?:(?:本月|今日|今天|本周|近\s*\d+\s*天)\s*)?(?:免费)?额度已(?:用完|耗尽|达上限)/;

export const STANDALONE_QUOTA_LEAD_ZH_RE =
  /^(?:(?:本月|今日|今天|本周|近\s*\d+\s*天)\s*)?(?:免费)?额度已(?:用完|耗尽|达上限)(?:$|[。，,!！；;.\s])/u;

export const MONTHLY_QUOTA_EXHAUSTED_ZH_RE = /本月\s*(?:免费)?额度已(?:用完|耗尽|达上限)/;

export const HAS_ZH_QUOTA_TIME_HINT_RE =
  /(?:本月\s*(?:免费)?额度已(?:用完|耗尽|达上限)|\d{1,2}\s*月\s*\d{1,2}\s*(?:日|号))/;

export const QUOTA_PATTERN =
  /\b402\b|usage[_\s-]?limit|insufficient\s+(?:quota|credit|balance)|(?:quota|credit|balance)\s+is\s+insufficient|quota\s+(?:exceed|exhaust|limit|reached)|credit\s+balance|billing|余额不足|积分不足|点数不足|额度(?:不足|用完|耗尽|已用尽)|欠费/i;

export const CAPACITY_PATTERN =
  /\b(?:429|529)\b|rate[_\s-]?limit|too\s+many\s+requests|overloaded|请求过于频繁|限流|负载(?:已)?饱和/i;

export const GATE_REJECTION_MARKS = [
  '方案结构不合格',
  '规划未产出方案',
  '信息卡未产出报告',
  '偏离工作分支',
  '构建零改动',
  '转人工处理',
  '死循环闸',
  '请人工复核',
] as const;

export const MISSING_CREDENTIAL_MARKS = [
  'no team secret is available',
  'api key is missing',
  'api key is not configured',
  'reconnect github',
  '重新连接 github',
  '未配置模型',
  '尚未上报模型清单',
  '未启用',
  'not logged in',
  'please run /login',
  'bad credentials',
  'permission denied (publickey)',
  'could not read username',
  'permission_error',
] as const;

export const RUNNER_DISCONNECT_MARKS = [
  '这一轮已经结束，但任务没有收到结果',
  'runner disconnected',
  'machine went offline',
  'machine disconnected',
  'heartbeat timed out',
  'claim expired',
  'worker disconnected',
  'runner offline',
  'daemon disconnected',
  'abandoned step',
  'step timed out',
] as const;

export const LOCAL_DATE_AND_CLOCK_RE =
  /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*(?:日|号)\s*(上午|下午|凌晨|早上|晚上)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/;

export const CLOCK_MERIDIEM_AFTERNOON = '下午';
export const CLOCK_MERIDIEM_EVENING = '晚上';
export const CLOCK_MERIDIEM_EARLY = '凌晨';

export const LEGACY_CREDENTIAL = /^git 凭据来源：(integration|machine)（/;
export const LEGACY_FAILURE_HEAD = '构建步兜底报告：';
export const LEGACY_REWORK_REASON = '上一轮失败原因：';
export const LEGACY_FAILURE_REASON_LABEL = '失败原因：';
export const LEGACY_FAILURE_FILES_LABEL = '已知改动：';
export const LEGACY_FAILURE_PR_LABEL = 'PR：';
export const LEGACY_FAILURE_NEXT_LABEL = '下一步：';
export const LEGACY_FAILURE_LABELS = [
  LEGACY_FAILURE_REASON_LABEL,
  LEGACY_FAILURE_FILES_LABEL,
  'Commit: ',
  LEGACY_FAILURE_PR_LABEL,
  LEGACY_FAILURE_NEXT_LABEL,
];
export const LEGACY_FILES_LINE = '\n- 已知改动：';
export const LEGACY_FAILURE_NO_CHANGES = '没有改动记录';
export const LEGACY_FILE_COUNT_RE = /^(\d+) 个文件/;
export const LEGACY_OPEN_PAREN = '（';
export const LEGACY_CLOSE_PAREN = '）';
export const LEGACY_ETC_SUFFIX = ' 等';
export const LEGACY_LIST_SEPARATOR = '、';
