import { extractSearchQueryTokens, stemEnglishWord, tokenizeCjkBigrams } from './cjk-fts5.js';

interface CrossLingualConcept {
  en: readonly string[];
  zh: readonly string[];
}

const CROSS_LINGUAL_CONCEPTS: readonly CrossLingualConcept[] = [
  { en: ['project', 'projects'], zh: ['项目'] },
  { en: ['nightly', 'night', 'overnight'], zh: ['夜间', '每晚'] },
  { en: ['telemetry', 'metrics'], zh: ['遥测', '指标'] },
  { en: ['archive', 'archives', 'dump', 'dumps'], zh: ['归档'] },
  { en: ['bucket', 'buckets', 'storage'], zh: ['存储桶', '对象存储', '存储'] },
  { en: ['cold', 'cold_tier'], zh: ['冷存储', '冷层'] },
  { en: ['backup', 'backups'], zh: ['备份'] },
  { en: ['service', 'services'], zh: ['服务'] },
  { en: ['outage', 'down', 'downtime', 'incident'], zh: ['宕机', '故障', '事故'] },
  {
    en: ['notify', 'notification', 'notifications', 'alert', 'alerts', 'page', 'pages'],
    zh: ['通知', '告警'],
  },
  { en: ['oncall', 'rotation', 'roster', 'schedule'], zh: ['值班', '排班', '排班表'] },
  { en: ['escalation', 'escalate'], zh: ['升级', '值班升级'] },
  { en: ['mobile'], zh: ['移动', '手机'] },
  { en: ['push'], zh: ['推送'] },
  { en: ['europe', 'eu'], zh: ['欧洲'] },
  { en: ['bastion'], zh: ['堡垒机', '跳板机'] },
  { en: ['emergency', 'urgent'], zh: ['紧急'] },
  { en: ['approve', 'approval', 'approved', 'sign', 'signoff'], zh: ['审批', '批准', '签字'] },
  { en: ['security'], zh: ['安全'] },
  { en: ['owner', 'lead', 'responsible'], zh: ['负责人'] },
  { en: ['access', 'permission', 'permissions'], zh: ['访问', '权限'] },
  { en: ['month', 'monthly'], zh: ['本月', '每月'] },
  { en: ['enterprise', 'company', 'corporate'], zh: ['企业', '公司'] },
  { en: ['annual', 'yearly'], zh: ['年度', '每年'] },
  { en: ['contract', 'contracts'], zh: ['合同'] },
  { en: ['renewal', 'renewals', 'renew'], zh: ['续费', '续约'] },
  { en: ['budget', 'budgets'], zh: ['预算', '预算单'] },
  { en: ['submit', 'submission', 'request'], zh: ['提交', '申请'] },
  { en: ['expiration', 'expiry', 'expire', 'expires'], zh: ['到期', '过期'] },
  { en: ['finance', 'financial', 'billing', 'invoice'], zh: ['财务', '计费', '账单'] },
  { en: ['process', 'workflow'], zh: ['流程'] },
  { en: ['workspace'], zh: ['工作区'] },
  { en: ['client'], zh: ['客户端'] },
  { en: ['server'], zh: ['服务器'] },
  { en: ['port', 'ports'], zh: ['端口'] },
  { en: ['database', 'db'], zh: ['数据库'] },
  { en: ['shard', 'prefix'], zh: ['分片', '前缀'] },
  { en: ['gateway', 'proxy'], zh: ['网关', '代理'] },
  { en: ['pipeline'], zh: ['流水线'] },
  { en: ['runner', 'label'], zh: ['执行器', '标签'] },
  { en: ['release', 'deploy', 'deployment'], zh: ['发布', '发版', '部署'] },
  { en: ['rollback'], zh: ['回滚'] },
  { en: ['migrate', 'migration'], zh: ['迁移'] },
  { en: ['certificate', 'cert'], zh: ['证书'] },
  { en: ['rotate'], zh: ['轮换'] },
  { en: ['secret', 'token', 'password', 'passphrase'], zh: ['密钥', '口令', '密码'] },
  { en: ['region'], zh: ['区域'] },
  { en: ['cluster', 'cache'], zh: ['集群', '缓存'] },
  { en: ['cron', 'window'], zh: ['定时', '窗口'] },
];

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export interface CrossLingualExpansion {
  ftsTerms: string[];
  equivalentsByToken: Map<string, Set<string>>;
}

function addEquivalent(map: Map<string, Set<string>>, token: string, equiv: string): void {
  let set = map.get(token);
  if (set === undefined) {
    set = new Set<string>();
    map.set(token, set);
  }
  set.add(equiv);
}

export function expandCrossLingualQuery(query: string): CrossLingualExpansion {
  const norm = query.normalize('NFKC').toLowerCase();
  const baseTokens = extractSearchQueryTokens(query);
  const ftsTerms = new Set<string>();
  const equivalentsByToken = new Map<string, Set<string>>();

  const enTokens = baseTokens.filter((tok) => !CJK_CHAR_RE.test(tok));
  const cjkTokens = baseTokens.filter((tok) => CJK_CHAR_RE.test(tok));
  const enByStem = new Map<string, string[]>();
  for (const tok of enTokens) {
    const stem = stemEnglishWord(tok);
    const list = enByStem.get(stem) ?? [];
    list.push(tok);
    enByStem.set(stem, list);
  }

  for (const concept of CROSS_LINGUAL_CONCEPTS) {
    const matchedEnTokens: string[] = [];
    for (const enWord of concept.en) {
      const enStem = stemEnglishWord(enWord);
      for (const tok of enTokens) {
        if (tok === enWord && !matchedEnTokens.includes(tok)) matchedEnTokens.push(tok);
      }
      const fromStem = enByStem.get(enStem);
      if (fromStem !== undefined) {
        for (const tok of fromStem) {
          if (!matchedEnTokens.includes(tok)) matchedEnTokens.push(tok);
        }
      }
    }

    if (matchedEnTokens.length > 0) {
      for (const zhPhrase of concept.zh) {
        const zhBigrams = tokenizeCjkBigrams(zhPhrase);
        for (const bg of zhBigrams) {
          ftsTerms.add(bg);
          for (const tok of matchedEnTokens) {
            addEquivalent(equivalentsByToken, tok, bg);
          }
        }
      }
    }

    const matchedZhPhrases = concept.zh.filter((zhPhrase) => norm.includes(zhPhrase));
    if (matchedZhPhrases.length > 0) {
      const matchedCjkTokens = cjkTokens.filter((tok) =>
        matchedZhPhrases.some((phrase) => phrase.includes(tok)),
      );
      for (const enWord of concept.en) {
        const enStem = stemEnglishWord(enWord);
        ftsTerms.add(enWord);
        if (enStem !== enWord && enStem.length >= 4) ftsTerms.add(enStem);
        for (const tok of matchedCjkTokens) {
          addEquivalent(equivalentsByToken, tok, enWord);
          if (enStem !== enWord && enStem.length >= 4) {
            addEquivalent(equivalentsByToken, tok, enStem);
          }
        }
      }
    }
  }

  return { ftsTerms: [...ftsTerms], equivalentsByToken };
}
