import {
  attachmentExtOf,
  neutralizeIssueAttachmentTokens,
  oarSessionCreator,
  redactSecrets,
  type TodoRecord,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '@cairn/shared';
import { and, asc, eq, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment } from '../../db/schema.js';

export { WORKER_ARTIFACT_CHECK_HEADER };

export const WORKER_ARTIFACT_CHECK_FALLBACK_REMINDER = `${WORKER_ARTIFACT_CHECK_HEADER} status=check_required（本回执未附带自动产物比对结果；回复用户前请核对已附产物类型是否匹配任务性质，若出现误附、类型不符或 Worker 致歉补交，请勿当作正常完工带过，直接用自然人话提醒用户并视需要 steer_task 补交。）`;

export type ArtifactCategory =
  | 'screenshot'
  | 'diagram'
  | 'image'
  | 'html'
  | 'slides'
  | 'spreadsheet'
  | 'document'
  | 'data'
  | 'other';

export interface ArtifactCheckDeliverable {
  readonly id?: string;
  readonly fileName: string;
  readonly mimeType?: string | null;
}

export interface SessionDeliverableRow {
  readonly id: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly storageKey: string;
}

export interface ArtifactCheckInput {
  readonly title: string;
  readonly requestText?: string | null;
  readonly spec?: string | null;
  readonly ownerFollowup?: string | null;
  readonly workerReply?: string | null;
  readonly gitFiles?: readonly string[] | null;
  readonly deliverables: readonly ArtifactCheckDeliverable[];
  readonly freshDeliverableIds?: ReadonlySet<string> | null;
  readonly hasChanges?: boolean;
}

export interface ArtifactCheckResult {
  readonly status: 'ok' | 'warn';
  readonly findings: readonly string[];
  readonly classified: readonly {
    readonly id?: string;
    readonly fileName: string;
    readonly category: ArtifactCategory;
    readonly label: string;
    readonly prior: boolean;
  }[];
  readonly apologySnippets: readonly string[];
  readonly summaryText: string;
}

const CATEGORY_LABEL: Record<ArtifactCategory, string> = {
  screenshot: '界面截图',
  diagram: '结构图',
  image: '图片',
  html: 'HTML 页面',
  slides: '幻灯片/PDF',
  spreadsheet: '表格',
  document: '文档',
  data: '数据文件',
  other: '其他文件',
};

const DIAGRAM_EXTS = new Set(['svg', 'mermaid', 'mmd', 'excalidraw']);
const RASTER_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'ico']);
const HTML_EXTS = new Set(['html', 'htm']);
const SLIDES_EXTS = new Set(['pptx', 'ppt', 'pdf']);
const SPREADSHEET_EXTS = new Set(['xlsx', 'xls', 'csv', 'tsv']);
const DOCUMENT_EXTS = new Set([
  'md',
  'markdown',
  'txt',
  'rst',
  'adoc',
  'docx',
  'doc',
  'log',
  'diff',
  'patch',
]);
const DATA_EXTS = new Set(['json', 'yaml', 'yml', 'toml', 'xml', 'sql', 'graphql', 'proto']);

const DIAGRAM_NAME_RE =
  /(?:diagram|arch(?:itecture)?|flow(?:chart)?|topology|sitemap|dir[-_]?tree|file[-_]?tree|folder[-_]?tree|structure|schema|graph|mind[-_]?map|org[-_]?chart|erd|seq(?:uence)?|目录树|结构图|架构图|流程图|拓扑|关系图|思维导图)/i;

const SCREENSHOT_NAME_RE =
  /(?:desktop|mobile|tablet|viewport|screen(?:shot)?|shot|capture|preview|1440|1280|1024|800|768|390|375|light|dark|home|modal|dialog|drawer|sidebar|settings|page|ui|web|app|手机|桌面|界面|截图|预览|深色|浅色|窄屏|宽屏)/i;

const NEGATED_UI_RE =
  /(?:不(?:要|需|用|得)?(?:改动?|涉及|调整|动)?(?:界面|前端|\bui\b)|非界面|不是界面|(?:无需|不需要|不要|不附|别附)(?:桌面|手机|界面|页面){0,3}截图|non[- ]?ui|no[- ]?ui|without screenshots?|no screenshots?)/gi;

const STRUCTURE_TASK_RE =
  /(?:目录重组|目录整理|目录结构|目录树|文件整理|文件重组|重构目录|结构图|架构图|流程图|拓扑图|directory\s+reorg|folder\s+reorg|reorgani[sz]e\s+(?:the\s+)?(?:director|folder|file)|directory\s+tree|file\s+tree|folder\s+structure|architecture\s+diagram|sitemap|mermaid|excalidraw)/i;

const DOC_TASK_RE =
  /(?:说明文档|设计文档|方案文档|总结文档|文档整理|编写文档|清单|报告|markdown|docx|readme|changelog)/i;

const SLIDES_TASK_RE = /(?:幻灯片|演示文稿|pptx|\bppt\b|\bslides?\b|\bkeynote\b|\bdeck\b)/i;

const SPREADSHEET_TASK_RE = /(?:表格|excel|xlsx|\bxls\b|\bcsv\b|\btsv\b|spreadsheet)/i;

const HTML_TASK_RE = /(?:\bhtml\b|交互原型|灰度原型|网页原型|原型图|原型|prototype|mockup)/i;

const UI_TASK_RE =
  /(?:界面|页面|弹窗|样式|配色|排版|布局|图标|截图|视觉|前端|改版|海报|插画|封面|配图|\bui\b|\bux\b|\bcss\b|dark\s*mode|light\s*mode|responsive|screenshot|visual|layout|redesign|banner|poster|avatar|icon|logo)/i;

const EXPLICIT_SCREENSHOT_TASK_RE = /(?:截图|截屏|screenshot|screenshots)/i;

const UI_GIT_FILE_RE =
  /\.(?:tsx|jsx|css|scss|less|html|htm|vue|svelte|astro)$|(?:^|\/)(?:web|ui|components|styles|pages|views)\//i;

const EXPLICIT_WRONG_ATTACHMENT_RE =
  /(?:附错|误附|错附|发错|放错|误传|传错|错传|多附了|多余的截图|不相关的截图|不需要的截图|不是要的截图|错把.{0,12}截图|wrong\s+(?:attachment|deliverable|screenshot|image|file)s?|mistakenly\s+attached|accidentally\s+attached|unintended\s+(?:attachment|screenshot|image)s?|irrelevant\s+(?:attachment|screenshot|image)s?|should\s+not\s+have\s+attached)/i;

const APOLOGY_RE =
  /(?:抱歉|不好意思|对不起|致歉|\bsorry\b|\bapolog(?:ize|ise|ies)\b|my\s+mistake)/i;

const ARTIFACT_WORD_RE =
  /(?:截图|附件|图片|产物|目录树|结构图|架构图|screenshot|attachment|deliverable|artifact|diagram|directory\s*tree)/i;

function stripControlAndBrackets(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const ch = text[i] ?? '';
    if (code < 0x20 || ch === '[' || ch === ']') {
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out;
}

function sanitizeInline(text: string, maxLen = 80): string {
  const redacted = String(redactSecrets(text).value ?? '');
  const safe = stripControlAndBrackets(neutralizeIssueAttachmentTokens(redacted))
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(safe);
  return chars.length > maxLen ? `${chars.slice(0, maxLen).join('')}…` : safe;
}

export function classifyDeliverableCategory(
  fileName: string,
  mimeType?: string | null,
): ArtifactCategory {
  const ext = attachmentExtOf(fileName);
  const mime = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (DIAGRAM_EXTS.has(ext) || mime === 'image/svg+xml') return 'diagram';
  if (HTML_EXTS.has(ext) || mime === 'text/html') return 'html';
  if (SLIDES_EXTS.has(ext) || mime === 'application/pdf') return 'slides';
  if (SPREADSHEET_EXTS.has(ext) || mime === 'text/csv' || mime === 'text/tab-separated-values') {
    return 'spreadsheet';
  }
  if (DOCUMENT_EXTS.has(ext) || mime === 'text/markdown' || mime === 'text/plain') {
    return 'document';
  }
  if (DATA_EXTS.has(ext) || mime === 'application/json') return 'data';
  if (RASTER_IMAGE_EXTS.has(ext) || mime.startsWith('image/')) {
    if (DIAGRAM_NAME_RE.test(fileName)) return 'diagram';
    if (SCREENSHOT_NAME_RE.test(fileName)) return 'screenshot';
    return 'image';
  }
  return 'other';
}

export function deliverableCategoryLabel(category: ArtifactCategory): string {
  return CATEGORY_LABEL[category];
}

export function formatDeliverableWithCategory(fileName: string, mimeType?: string | null): string {
  const label = deliverableCategoryLabel(classifyDeliverableCategory(fileName, mimeType));
  return `${sanitizeInline(fileName, 120)}（${label}）`;
}

export function requestTextOfTodo(record: Pick<TodoRecord, 'request' | 'spec'>): string {
  const segments = record.request?.segments ?? [];
  const joined = segments
    .map((seg) => seg.text.trim())
    .filter((text) => text !== '')
    .join('\n');
  return joined !== '' ? joined : record.spec;
}

export function listSessionDeliverables(
  db: Db,
  args: {
    readonly teamId: string;
    readonly sessionId?: string | null;
    readonly todoId?: string | null;
  },
): SessionDeliverableRow[] {
  const filters = [];
  if (args.sessionId) {
    filters.push(eq(attachment.createdBy, oarSessionCreator(args.sessionId)));
  }
  if (args.todoId) {
    filters.push(and(eq(attachment.todoId, args.todoId), eq(attachment.scope, 'deliverable')));
  }
  if (filters.length === 0) return [];
  const rows = db
    .select({
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      storageKey: attachment.storageKey,
    })
    .from(attachment)
    .where(and(eq(attachment.teamId, args.teamId), or(...filters)))
    .orderBy(asc(attachment.createdAt))
    .all();
  const seen = new Set<string>();
  const unique: SessionDeliverableRow[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    unique.push(row);
  }
  return unique;
}

function detectWorkerDeliverableApology(workerReply: string | null | undefined): string[] {
  if (!workerReply || workerReply.trim() === '') return [];
  const clauses = workerReply.split(/[。！？!?\n;；]+/);
  const matches: string[] = [];
  const seen = new Set<string>();
  for (const raw of clauses) {
    const clause = raw.trim();
    if (clause === '') continue;
    const hitWrong = EXPLICIT_WRONG_ATTACHMENT_RE.exec(clause);
    const hitApology = APOLOGY_RE.exec(clause);
    const hitArtifact = ARTIFACT_WORD_RE.exec(clause);
    if (hitWrong !== null || (hitApology !== null && hitArtifact !== null)) {
      const snippet = sanitizeInline(clause, 48);
      if (snippet !== '' && !seen.has(snippet)) {
        seen.add(snippet);
        matches.push(snippet);
        if (matches.length >= 3) break;
      }
    }
  }
  return matches;
}

function summarizeCategories(
  classified: readonly { readonly category: ArtifactCategory }[],
): string {
  if (classified.length === 0) return '无附件';
  const counts = new Map<ArtifactCategory, number>();
  for (const item of classified) {
    counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([category, count]) => `${count} 个${CATEGORY_LABEL[category]}`)
    .join('、');
}

function joinNames(
  items: readonly { readonly fileName: string; readonly prior: boolean }[],
): string {
  const shown = items.slice(0, 6).map((item) => {
    const name = sanitizeInline(item.fileName, 80);
    return item.prior ? `${name}（前轮已附）` : name;
  });
  return items.length > 6 ? `${shown.join('、')} 等 ${items.length} 个` : shown.join('、');
}

export function evaluateWorkerArtifactCheck(input: ArtifactCheckInput): ArtifactCheckResult {
  const classified = input.deliverables.map((item) => {
    const category = classifyDeliverableCategory(item.fileName, item.mimeType);
    const prior =
      item.id !== undefined &&
      input.freshDeliverableIds != null &&
      !input.freshDeliverableIds.has(item.id);
    return {
      ...(item.id !== undefined ? { id: item.id } : {}),
      fileName: item.fileName,
      category,
      label: CATEGORY_LABEL[category],
      prior,
    };
  });

  const summaryText = summarizeCategories(classified);
  const rawTaskText = [
    input.title,
    input.requestText ?? '',
    input.spec ?? '',
    input.ownerFollowup ?? '',
  ]
    .filter((part) => part.trim() !== '')
    .join('\n');
  const taskTextWithoutNegatedUi = rawTaskText.replace(NEGATED_UI_RE, ' ');

  const expectsStructureOrTree = STRUCTURE_TASK_RE.test(rawTaskText);
  const expectsDocOrReport = DOC_TASK_RE.test(rawTaskText);
  const expectsSlides = SLIDES_TASK_RE.test(rawTaskText);
  const expectsSpreadsheet = SPREADSHEET_TASK_RE.test(rawTaskText);
  const expectsHtmlPrototype = HTML_TASK_RE.test(rawTaskText);
  const expectsUiOrVisual = UI_TASK_RE.test(taskTextWithoutNegatedUi);
  const expectsExplicitScreenshots = EXPLICIT_SCREENSHOT_TASK_RE.test(taskTextWithoutNegatedUi);

  const hasGitFiles = Array.isArray(input.gitFiles) && input.gitFiles.length > 0;
  const gitTouchesUi = hasGitFiles && input.gitFiles.some((file) => UI_GIT_FILE_RE.test(file));

  const screenshots = classified.filter((item) => item.category === 'screenshot');
  const plainImages = classified.filter((item) => item.category === 'image');
  const hasDiagramOrDoc = classified.some(
    (item) =>
      item.category === 'diagram' || item.category === 'document' || item.category === 'data',
  );
  const hasSlides = classified.some((item) => item.category === 'slides');
  const hasSpreadsheet = classified.some((item) => item.category === 'spreadsheet');
  const hasHtml = classified.some((item) => item.category === 'html');
  const hasAnyImageOrHtml = classified.some(
    (item) =>
      item.category === 'screenshot' ||
      item.category === 'image' ||
      item.category === 'diagram' ||
      item.category === 'html',
  );

  const findings: string[] = [];

  if (expectsStructureOrTree && !expectsUiOrVisual) {
    if (screenshots.length > 0) {
      findings.push(
        `产物类型与任务性质不符：任务偏向目录重组/目录树/结构图（非界面任务），却附带了 ${screenshots.length} 张界面截图（${joinNames(screenshots)}）${gitTouchesUi ? '' : '，且代码改动未涉及前端界面文件'}。`,
      );
    } else if (plainImages.length > 0 && !hasDiagramOrDoc) {
      findings.push(
        `产物类型可能与任务性质不符：任务要求目录重组/目录树/结构图，当前附件只有 ${plainImages.length} 张普通图片（${joinNames(plainImages)}），未见结构图或文档文件。`,
      );
    }
  } else if (
    expectsDocOrReport &&
    !expectsUiOrVisual &&
    screenshots.length > 0 &&
    !hasDiagramOrDoc
  ) {
    findings.push(
      `产物类型与任务性质不符：任务要求文档/报告/清单，却附带了 ${screenshots.length} 张界面截图（${joinNames(screenshots)}），未见文档或结构图文件。`,
    );
  } else if (
    !expectsStructureOrTree &&
    !expectsUiOrVisual &&
    !expectsSlides &&
    !expectsHtmlPrototype &&
    screenshots.length >= 2 &&
    !gitTouchesUi
  ) {
    findings.push(
      `产物类型可能与任务性质不符：任务未要求界面改动或截图，且${hasGitFiles ? '本次代码改动未涉及前端界面文件' : '无前端界面改动记录'}，却附带了 ${screenshots.length} 张界面截图（${joinNames(screenshots)}）。`,
    );
  }

  if (classified.length > 0) {
    if (expectsSlides && !hasSlides) {
      findings.push(
        `任务要求幻灯片/PPT，但已附产物中未见 .pptx/.pdf 文件（当前：${summaryText}）。`,
      );
    }
    if (expectsSpreadsheet && !hasSpreadsheet) {
      findings.push(
        `任务要求表格/CSV/Excel，但已附产物中未见 .xlsx/.xls/.csv/.tsv 文件（当前：${summaryText}）。`,
      );
    }
    if (expectsHtmlPrototype && !hasHtml) {
      findings.push(
        `任务要求 HTML/原型文件，但已附产物中未见 .html 文件（当前：${summaryText}）。`,
      );
    }
  }

  if (expectsExplicitScreenshots && !hasAnyImageOrHtml) {
    findings.push('任务明确要求截图，但当前未附带任何图片或 HTML 产物。');
  }

  const apologySnippets = detectWorkerDeliverableApology(input.workerReply);
  if (apologySnippets.length > 0) {
    findings.push(
      `Worker 回复中出现产物误附/致歉/补交表述（命中：「${apologySnippets.join('」/「')}」），请核对已展示在对话中的附件是否需要澄清或替换。`,
    );
  }

  return {
    status: findings.length > 0 ? 'warn' : 'ok',
    findings,
    classified,
    apologySnippets,
    summaryText,
  };
}

export function formatWorkerArtifactCheckLines(result: ArtifactCheckResult): string[] {
  if (result.status === 'ok') {
    const detail =
      result.classified.length === 0
        ? '无附件；未发现产物类型不符或误附迹象'
        : `已附：${result.summaryText}；未发现产物类型不符或误附迹象`;
    return [`${WORKER_ARTIFACT_CHECK_HEADER} status=ok（${detail}）`];
  }
  const list =
    result.classified.length === 0
      ? '无附件'
      : result.classified
          .map((item) => {
            const name = sanitizeInline(item.fileName, 120);
            return `${name}（${item.label}${item.prior ? '，前轮已附' : ''}）`;
          })
          .join('、');
  return [
    `${WORKER_ARTIFACT_CHECK_HEADER} status=warn`,
    `已附产物（${result.classified.length}）：${list}`,
    '发现异常：',
    ...result.findings.map((line) => `- ${line}`),
    '处理要求：不要把本次回执当作正常完工带过；若错误/无关产物已展示在对话里，必须用自然人话主动提醒用户（说明实际附了什么、与任务要什么不符、是否已补交或需要重出；不要向用户暴露 DEBUGTRACE 标签或内部编号），需要补交正确产物时用 steer_task。',
  ];
}
