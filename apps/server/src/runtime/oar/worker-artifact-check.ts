import { readFileSync } from 'node:fs';
import {
  attachmentExtOf,
  neutralizeIssueAttachmentTokens,
  oarSessionCreator,
  redactSecrets,
  type TodoRecord,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '@cairn/shared';
import { and, asc, eq, gte, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment } from '../../db/schema.js';
import { containedAttachmentPath } from '../../runtime/conversations/attachments.js';

export { WORKER_ARTIFACT_CHECK_HEADER };

export const WORKER_ARTIFACT_CHECK_FALLBACK_REMINDER = `${WORKER_ARTIFACT_CHECK_HEADER} status=check_required (this receipt carries no automatic comparison. Before you reply, check that the attached files are the kind of thing the task asked for. If a file is wrong, of the wrong kind, or the Worker apologised and sent it again, tell the user in plain words, and use message_task if the right file is still missing.)`;

export type ArtifactCategory =
  | 'screenshot'
  | 'video'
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
  readonly hasEmbeddedVisualMedia?: boolean | null;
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
  screenshot: 'UI screenshot',
  video: 'video recording',
  diagram: 'diagram',
  image: 'image',
  html: 'HTML page',
  slides: 'slides/PDF',
  spreadsheet: 'spreadsheet',
  document: 'document',
  data: 'data file',
  other: 'other file',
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

const VIDEO_EXT_RE = /^(?:mp4|webm|mov|m4v)$/;
const NSH_UI_GIT_FILE_RE =
  /^apps\/nsh\/(?:src\/(?:components|ui|mobile|store|hooks)\/.+|src\/App\.tsx|App\.tsx)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.[^/]+$/i;
const NO_VISUAL_CHANGE_MARKER_RE = /\[no-visual-change:\s*[^\]]+\]/i;
const EMBEDDED_DATA_MEDIA_RE =
  /data:(?:image\/(?:png|jpeg|jpg|webp|gif|avif)|video\/(?:mp4|webm|quicktime));base64,[A-Za-z0-9+/=\s]{64,}/i;
const EVIDENCE_MEDIA_URL_RE =
  /https?:\/\/[^\s"'<>)]*(?:cairn-evidence|user-attachments\/assets)[^\s"'<>)]*\.(?:png|jpe?g|webp|gif|avif|mp4|webm|mov)(?:[?#][^\s"'<>)]*)?/i;
const SKIPPED_VISUAL_VERIFY_RE =
  /(?:未在开发机拉起|未在本地拉起|按仓库隔离要求[^。\n;；]{0,24}(?:未|跳过)|跳过\s*(?:mac\s*mini|真机|原生|实机)?\s*(?:ui\s*)?验收|仅跑了?无头单测[^。\n;；]{0,16}(?:替代|跳过)|skipped\s+(?:the\s+)?(?:mac\s*mini|native|visual|device)\s+verification|unable\s+to\s+launch\s+(?:the\s+app|nsh|ui)\s+on\s+(?:the\s+)?developer\s+workstation)/i;
const UI_VISUAL_VERIFY_REMEDIATION =
  'Run the repository’s native UI verification workflow to capture real screenshots/video and attach a self-contained HTML report embedding them via `attach_file` (or document `[no-visual-change: <reason>]` for genuinely non-visual internals).';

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

export function isNshUiGitFile(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (TEST_FILE_RE.test(normalized)) return false;
  return NSH_UI_GIT_FILE_RE.test(normalized);
}

export function inspectHtmlDeliverableMedia(html: string): boolean {
  if (typeof html !== 'string' || html.length === 0) return false;
  return EMBEDDED_DATA_MEDIA_RE.test(html) || EVIDENCE_MEDIA_URL_RE.test(html);
}

export function detectSkippedVisualVerification(workerReply: string | null | undefined): string[] {
  if (!workerReply || workerReply.trim() === '') return [];
  const clauses = workerReply.split(/[。！？!?\n;；]+/);
  const matches: string[] = [];
  const seen = new Set<string>();
  for (const raw of clauses) {
    const clause = raw.trim();
    if (clause === '') continue;
    if (SKIPPED_VISUAL_VERIFY_RE.test(clause)) {
      const snippet = sanitizeInline(clause, 64);
      if (snippet !== '' && !seen.has(snippet)) {
        seen.add(snippet);
        matches.push(snippet);
        if (matches.length >= 3) break;
      }
    }
  }
  return matches;
}

export function enrichDeliverablesWithVisualInspection<
  T extends {
    readonly fileName: string;
    readonly mimeType?: string | null;
    readonly storageKey: string;
  },
>(
  attachmentsDir: string | undefined,
  deliverables: readonly T[],
): Array<T & { readonly hasEmbeddedVisualMedia?: boolean | null }> {
  if (!attachmentsDir || deliverables.length === 0) return [...deliverables];
  return deliverables.map((item) => {
    if (classifyDeliverableCategory(item.fileName, item.mimeType) !== 'html') {
      return item;
    }
    try {
      const fullPath = containedAttachmentPath(attachmentsDir, item.storageKey);
      const html = readFileSync(fullPath, 'utf8');
      return { ...item, hasEmbeddedVisualMedia: inspectHtmlDeliverableMedia(html) };
    } catch {
      return { ...item, hasEmbeddedVisualMedia: null };
    }
  });
}

export function classifyDeliverableCategory(
  fileName: string,
  mimeType?: string | null,
): ArtifactCategory {
  const ext = attachmentExtOf(fileName);
  const mime = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (VIDEO_EXT_RE.test(ext) || mime.startsWith('video/')) return 'video';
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
  return `${sanitizeInline(fileName, 120)} (${label})`;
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
    readonly sinceMs?: number;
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
    .where(
      and(
        eq(attachment.teamId, args.teamId),
        or(...filters),
        ...(args.sinceMs !== undefined ? [gte(attachment.createdAt, args.sinceMs)] : []),
      ),
    )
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
  if (classified.length === 0) return 'no files';
  const counts = new Map<ArtifactCategory, number>();
  for (const item of classified) {
    counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([category, count]) => `${count} x ${CATEGORY_LABEL[category]}`)
    .join(', ');
}

function joinNames(
  items: readonly { readonly fileName: string; readonly prior: boolean }[],
): string {
  const shown = items.slice(0, 6).map((item) => {
    const name = sanitizeInline(item.fileName, 80);
    return item.prior ? `${name} (attached in an earlier turn)` : name;
  });
  return items.length > 6
    ? `${shown.join(', ')} and ${items.length - shown.length} more`
    : shown.join(', ');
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
      ...(item.hasEmbeddedVisualMedia !== undefined
        ? { hasEmbeddedVisualMedia: item.hasEmbeddedVisualMedia }
        : {}),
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
  const videos = classified.filter((item) => item.category === 'video');
  const htmlItems = classified.filter((item) => item.category === 'html');
  const hasDiagramOrDoc = classified.some(
    (item) =>
      item.category === 'diagram' || item.category === 'document' || item.category === 'data',
  );
  const hasSlides = classified.some((item) => item.category === 'slides');
  const hasSpreadsheet = classified.some((item) => item.category === 'spreadsheet');
  const hasHtml = htmlItems.length > 0;
  const hasAnyImageOrHtml = classified.some(
    (item) =>
      item.category === 'screenshot' ||
      item.category === 'image' ||
      item.category === 'video' ||
      item.category === 'diagram' ||
      item.category === 'html',
  );

  const findings: string[] = [];

  if (expectsStructureOrTree && !expectsUiOrVisual) {
    if (screenshots.length > 0) {
      findings.push(
        `Wrong kind of file: the task is about reorganising folders, a file tree or a diagram, not the UI, but ${screenshots.length} UI screenshot(s) are attached (${joinNames(screenshots)})${gitTouchesUi ? '' : ', and the change touches no UI file'}.`,
      );
    } else if (plainImages.length > 0 && !hasDiagramOrDoc) {
      findings.push(
        `Possibly the wrong kind of file: the task asks for a folder layout, a file tree or a diagram, but only ${plainImages.length} plain image(s) are attached (${joinNames(plainImages)}), and no diagram or document.`,
      );
    }
  } else if (
    expectsDocOrReport &&
    !expectsUiOrVisual &&
    screenshots.length > 0 &&
    !hasDiagramOrDoc
  ) {
    findings.push(
      `Wrong kind of file: the task asks for a document, a report or a list, but ${screenshots.length} UI screenshot(s) are attached (${joinNames(screenshots)}), and no document or diagram.`,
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
      `Possibly the wrong kind of file: the task asks for no UI change and no screenshot, and ${hasGitFiles ? 'the change touches no UI file' : 'no UI change is on record'}, but ${screenshots.length} UI screenshot(s) are attached (${joinNames(screenshots)}).`,
    );
  }

  if (classified.length > 0) {
    if (expectsSlides && !hasSlides) {
      findings.push(
        `The task asks for slides, but no .pptx or .pdf file is attached (attached: ${summaryText}).`,
      );
    }
    if (expectsSpreadsheet && !hasSpreadsheet) {
      findings.push(
        `The task asks for a spreadsheet, but no .xlsx, .xls, .csv or .tsv file is attached (attached: ${summaryText}).`,
      );
    }
    if (expectsHtmlPrototype && !hasHtml) {
      findings.push(
        `The task asks for an HTML page or a prototype, but no .html file is attached (attached: ${summaryText}).`,
      );
    }
  }

  if (expectsExplicitScreenshots && !hasAnyImageOrHtml) {
    findings.push('The task asks for a screenshot, but no image or HTML file is attached.');
  }

  const nshUiFiles = hasGitFiles ? input.gitFiles.filter(isNshUiGitFile) : [];
  const hasNoVisualChangeOptOut = NO_VISUAL_CHANGE_MARKER_RE.test(input.workerReply ?? '');
  if (nshUiFiles.length > 0 && !hasNoVisualChangeOptOut) {
    const skipSnippets = detectSkippedVisualVerification(input.workerReply);
    if (skipSnippets.length > 0) {
      findings.push(
        `The Worker skipped required native visual verification (${skipSnippets.map((s) => JSON.stringify(s)).join(', ')}) for UI changes (${nshUiFiles.slice(0, 3).join(', ')}). ${UI_VISUAL_VERIFY_REMEDIATION}`,
      );
    }
    const hasDirectMedia = screenshots.length > 0 || plainImages.length > 0 || videos.length > 0;
    const hasHtmlWithEmbeddedMedia = htmlItems.some((item) => item.hasEmbeddedVisualMedia === true);
    const allHtmlExplicitlyEmpty =
      htmlItems.length > 0 && htmlItems.every((item) => item.hasEmbeddedVisualMedia === false);
    if (!hasDirectMedia && !hasHtmlWithEmbeddedMedia) {
      if (htmlItems.length === 0) {
        findings.push(
          `apps/nsh UI files changed (${nshUiFiles.slice(0, 3).join(', ')}), but no screenshot, video, or self-contained HTML visual report is attached. ${UI_VISUAL_VERIFY_REMEDIATION}`,
        );
      } else if (allHtmlExplicitlyEmpty) {
        findings.push(
          `apps/nsh UI files changed (${nshUiFiles.slice(0, 3).join(', ')}), but the attached HTML report (${joinNames(htmlItems)}) contains no embedded real screenshots or video. ${UI_VISUAL_VERIFY_REMEDIATION}`,
        );
      }
    }
  }

  const apologySnippets = detectWorkerDeliverableApology(input.workerReply);
  if (apologySnippets.length > 0) {
    findings.push(
      `The Worker's reply says a file was wrong, or apologises for one (${apologySnippets.map((s) => JSON.stringify(s)).join(', ')}). Check whether a file already shown in the conversation needs an explanation or a replacement.`,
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
        ? 'no files; nothing looks wrong'
        : `attached: ${result.summaryText}; nothing looks wrong`;
    return [`${WORKER_ARTIFACT_CHECK_HEADER} status=ok (${detail})`];
  }
  const list =
    result.classified.length === 0
      ? 'none'
      : result.classified
          .map((item) => {
            const name = sanitizeInline(item.fileName, 120);
            return `${name} (${item.label}${item.prior ? ', attached in an earlier turn' : ''})`;
          })
          .join(', ');
  return [
    `${WORKER_ARTIFACT_CHECK_HEADER} status=warn`,
    `Attached files (${result.classified.length}): ${list}`,
    'Problems found:',
    ...result.findings.map((line) => `- ${line}`),
    "What to do: if a wrong or unrelated file is already shown in the conversation, tell the user in plain words, in the user's language, what was attached, how it differs from what the task asked for, and whether the right file has been sent or is being made again. Speak of files by name and of the task by its link; this label and the IDs are for your tool calls. If the right file is still missing, ask for it with message_task.",
  ];
}
