import { cpSync, createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type HtmlTagDescriptor, type Plugin } from 'vite';

const devWebPort = Number(process.env.CAIRN_DEV_WEB_PORT) || 5173;
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const insideClaudeDir = (file: string) =>
  file.startsWith(repoRoot)
    ? file.slice(repoRoot.length).includes('/.claude/')
    : file.includes('/.claude/');

const LAZY_HEAVY_PRELOAD_RE =
  /(?:^|\/)(?:xterm-vendor|pdf-vendor|docx-vendor|novnc-vendor|acorn-parser)-/;
const ROUTE_META_EXCLUDED_RE = /^(?:catalog|add-provider-flow|en)-/;
const CORE_BOOT_PRELOAD_PREFIXES = [
  'rolldown-runtime-',
  'react-vendor-',
  'router-query-vendor-',
  'base-ui-vendor-',
  'ui-vendor-',
  'lucide-vendor-',
  'zod-vendor-',
  'app-core-',
  'app-shell-',
  'desktop-shell-',
  'App-',
  'chief-root-',
] as const;
const BOOT_CORE_RE =
  /[\\/]apps[\\/]web[\\/]src[\\/](?:safe-storage|theme|pointer-focus|i18n[\\/](?:locale|dict)|keymap[\\/](?:boot-search|bindings))\.ts$/;
const BRAND_ICONS_RE =
  /[\\/]apps[\\/]web[\\/]src[\\/](?:icons[\\/]oar-brands\.ts$|components[\\/](?:model-identity|runtime-brand-icon|accounts[\\/]account-parts)\.(?:ts|tsx)$|settings[\\/]model-picker\.tsx$)/;
const APP_CORE_RE =
  /[\\/]apps[\\/]web[\\/]src[\\/](?:api[\\/](?!(?:runner-accounts|conversation-model|subscription-quota|computer-screen|workspace-file|attachments|use-computer-control|model-choices|drafts|compaction|host-permissions|usage-daily|coordinator-not-ready)\.ts$)|i18n[\\/](?!oauth-reason\.ts$)|hooks[\\/](?!(?:use-scroll-region|use-unsaved-draft-guard|use-minute-clock|use-interval-now)\.ts$)|demo[\\/]|lib[\\/](?!(?:markdown|diff-format|qr-code|route-prefetch|settings-prefetch|clerk-loader|clipboard|pairing-origin|github-device-flow|message-time|truncate-middle|avatar-tint|random-id|brand-mark|report-failed-send|focus-ring)\.ts$)|(?:desktop-env|desktop-shell|phase|brand|stale-build-reload)\.ts$|pwa[\\/]thread-presence\.ts$|settings[\\/]settings-href\.ts$|resources[\\/]hrefs\.ts$|icons[\\/](?:ChiefExpand|ListLines|PlusSmall)\.tsx$|components[\\/]ui[\\/](?:button|dialog|dialog-shell|empty|ring-spinner|skeleton|tooltip)\.tsx$|components[\\/](?:empty-state|icon-tooltip|info-tip|machine-identity-context|route-frame|sheet|subtree-error-boundary)\.(?:ts|tsx)$|board[\\/](?:notify-pref|rel-time|retry-copy)\.ts$|coordinator[\\/]orchestration-inflight\.ts$)/;
const APP_SHELL_RE =
  /[\\/]apps[\\/]web[\\/](?:src[\\/](?:coordinator[\\/](?:chief-root|use-chief-surface|outbox|approval-card-model|question-drafts|question-state|question-origin|desktop-activity|coordinator-load|route-target)\.(?:ts|tsx)$|tray[\\/]tray-(?:sync|native|groups)\.ts$|settings[\\/]use-settings-overlay\.ts$|overlay[\\/](?:route-dialog|hotkeys|plain-editor|plain-text)\.(?:ts|tsx)$|keymap[\\/]keymap\.ts$|components[\\/](?:loading-frames|query-state|continuity-motion|menu-keys|segmented|side-panel|side-panel-width|file-type-icon|file-glyph)\.(?:ts|tsx)$|components[\\/]ui[\\/](?:dropdown-menu|tabs|scroll-area|popover|separator|badge|card|toaster)\.tsx$|board[\\/](?:artifact[\\/](?:artifact-host|artifact-route|artifact-toolbar|inline-artifact)|side-panel-store|side-panel-panes|side-panel-head|side-panel-tab-bar|work-panel|tasks-sections|made-list|made-files|made-groups|made-search|file-data|file-pane|thread-copy|message-jump|open-composer|project-archive|use-narrow|status-words|needs-you)\.(?:ts|tsx)$|api[\\/](?:computer-screen|workspace-file|usage-daily|coordinator-not-ready)\.ts$|lib[\\/](?:truncate-middle|random-id)\.ts$)|fixtures[\\/]chief\.ts$)/;
const SHARED_DEFERRED_RE = /[\\/]packages[\\/]shared[\\/]src[\\/]/;
const SIDEBAR_SHELL_RE =
  /[\\/]apps[\\/]web[\\/](?:src[\\/](?:board[\\/](?:app-sidebar|sidebar[^\\/]*|desktop-update|archive-toast|drawer-rows|narrow-drawer|use-tasks-view|web-deploy-refresh-button|attention-title|first-run-checklist-model|first-run-state|project-icon-map|project-icon-picker|mac-permissions-step|machine-screen-target)\.(?:ts|tsx)$|components[\\/]shell[\\/]|components[\\/]accounts[\\/](?:account-actions|account-switch-menu|account-usage|account-vendors|place-menu)\.(?:ts|tsx)$|components[\\/]chat[\\/]notice-line\.tsx$|components[\\/](?:settings-list|brand-marks|brand-glyph|copy-icon-button|form-layout|notice-banner|growth|mac-permission-rows|feedback-dialog|list-card|disclosure|shortcut-hint|model-select-core|key-hint|code-pill)\.(?:ts|tsx)$|components[\\/]ui[\\/](?:select|alert-dialog-shell|field|input|label|checkbox|switch|textarea|collapsible|radio-group|dialog-parts|marker)\.(?:ts|tsx)$|resources[\\/](?:host-change-dialog|lan-discovery|desktop-host-confirm|remote-host|thinking-level-select)\.(?:ts|tsx)$|coordinator[\\/](?:chief-status-mark|status-mark|question-pending)\.(?:ts|tsx)$|overlay[\\/](?:delete-confirm|search-state)\.(?:ts|tsx)$|api[\\/]runner-accounts\.ts$|icons[\\/]lobehub-(?:mono|brand-colors)\.ts$|lib[\\/](?:clipboard|avatar-tint|brand-mark|focus-ring)\.ts$)|fixtures[\\/](?:project-archive-edits|deletions)\.ts$)/;
const MACHINE_PICKERS_RE =
  /[\\/](?:node_modules[\\/]simple-icons[\\/]|apps[\\/]web[\\/]src[\\/]components[\\/](?:machine-label|filter-picker|date-picker)\.tsx$)/;
const SETTINGS_SHARED_RE =
  /[\\/]apps[\\/]web[\\/]src[\\/](?:pages[\\/]shell\.tsx$|settings[\\/]settings-nav\.tsx$|board[\\/]remote-update-toast\.tsx$|lib[\\/](?:route-prefetch|settings-prefetch|clerk-loader|pairing-origin)\.ts$|usage[\\/]usage-model\.ts$|settings[\\/]settings-redirect\.tsx$|components[\\/](?:toggle-switch|back-button|route-use-glyph|ink-spiral)\.tsx$)/;
const DIALOGS_SHARED_RE =
  /[\\/]apps[\\/]web[\\/]src[\\/](?:components[\\/]accounts[\\/]account-dialogs\.tsx$|components[\\/]sign-in-view\.tsx$|pages[\\/](?:github-connection-device-dialog|project-machine)\.(?:ts|tsx)$|lib[\\/]github-device-flow\.ts$|api[\\/]subscription-quota\.ts$|components[\\/]providers[\\/]found-providers\.ts$|i18n[\\/]oauth-reason\.ts$)/;
const QR_CODE_RE =
  /[\\/]apps[\\/]web[\\/]src[\\/](?:components[\\/]qr-code\.tsx$|lib[\\/]qr-code\.ts$)/;
const MARKDOWN_KIT_RE =
  /[\\/](?:node_modules[\\/](?:marked|marked-cjk-friendly|diff)[\\/]|apps[\\/]web[\\/]src[\\/](?:detail[\\/](?:chat-markdown|segments|artifact-attachment|attachment-chip|chat-image|docpane|word-diff|workspace-file-link)|lib[\\/](?:markdown|diff-format)|components[\\/]chat[\\/]diff-glance)\.(?:ts|tsx)$)/;
const PROVIDER_SHARED_RE =
  /[\\/]apps[\\/]web[\\/]src[\\/](?:components[\\/]providers[\\/]provider-panel\.tsx$|resources[\\/](?:provider-editors|routing-settings-page)\.tsx$)/;
const BOARD_SHARED_RE =
  /[\\/]apps[\\/]web[\\/](?:src[\\/](?:board[\\/](?:notify-banner|project-avatar|project-not-found|screen-control)\.(?:ts|tsx)$|coordinator[\\/](?:im-channel|memory-list|composer-surface)\.(?:ts|tsx)$|oar[\\/](?:session-link|api)\.ts$|runs[\\/](?:run-trace-api|trace-nav)\.ts$|pwa[\\/]push-device\.ts$|overlay[\\/]search-panel\.tsx$|api[\\/](?:conversation-model|attachments|use-computer-control|model-choices|drafts|compaction|host-permissions)\.ts$|hooks[\\/](?:use-scroll-region|use-unsaved-draft-guard|use-minute-clock|use-interval-now)\.ts$|lib[\\/](?:message-time|report-failed-send)\.ts$|components[\\/]chat[\\/](?!chat-chart\.tsx$|diff-glance\.tsx$|jump-to-latest\.tsx$|notice-line\.tsx$)|components[\\/](?:composer-attachment-tile|logo-loader|status-glyph)\.tsx$|components[\\/]ui[\\/]trace\.tsx$)|fixtures[\\/](?:resources|unread)\.ts$)/;
const BOARD_STREAM_RE =
  /[\\/]apps[\\/]web[\\/]src[\\/](?:oar[\\/](?:worker-conversation|stream-view|virtuoso-stream|stream-model)\.(?:ts|tsx)$|components[\\/]chat[\\/](?:chat-chart|jump-to-latest)\.tsx$|components[\\/]accounts[\\/]task-account\.tsx$)/;
const LAZY_OR_ROUTE_EXCLUDED_RE =
  /[\\/](?:packages[\\/]shared[\\/]src[\\/]records[\\/](?:provider-preset-data|skill-frontmatter)\.ts$|apps[\\/]web[\\/](?:design[\\/]gallery[\\/]|src[\\/](?:main\.tsx|App\.tsx|i18n[\\/]en\.ts|resources[\\/](?:add-provider-flow|create-provider-dialog|model-routing-page|skills-page|machines-page|mcp-servers-page|secrets-page)\.tsx|routes[\\/]|settings[\\/]settings-page\.tsx|pages[\\/](?:project-new-page|project-settings-page)\.tsx|detail[\\/](?:code-highlight\.ts|mermaid-block\.tsx)|board[\\/](?:desktop-live-view|browser-live-view)\.tsx|board[\\/]artifact[\\/]viewers[\\/]|coordinator[\\/]memory-panel\.tsx|oar[\\/](?:worker-conversation|stream-view|virtuoso-stream)\.tsx|resources[\\/]skill-detail-view\.tsx)))/;

const SHARED_ZOD_FILE_RE = /[\\/]packages[\\/]shared[\\/]src[\\/].*\.ts$/;
const COMMON_ZOD_IMPORTS = new Set(['recordId', 'epochMs']);
const PURE_OBJECT_HELPERS = new Set(['keys', 'values', 'entries', 'fromEntries']);
const PURE_MATH_HELPERS = new Set(['ceil', 'floor', 'round', 'max', 'min']);
const ZOD_COERCE_METHODS = new Set(['string', 'number', 'boolean', 'bigint', 'date']);
const ZOD_ISO_METHODS = new Set(['datetime', 'date', 'time', 'duration']);
const ZOD_STATIC_METHODS = new Set([
  'object',
  'strictObject',
  'looseObject',
  'string',
  'number',
  'int',
  'boolean',
  'array',
  'enum',
  'literal',
  'union',
  'discriminatedUnion',
  'record',
  'partialRecord',
  'tuple',
  'nullable',
  'optional',
  'nullish',
  'unknown',
  'any',
  'null',
  'undefined',
  'void',
  'never',
  'custom',
  'lazy',
  'intersection',
  'promise',
  'function',
  'instanceof',
  'map',
  'set',
  'date',
  'bigint',
  'symbol',
  'nativeEnum',
  'preprocess',
  'pipe',
  'email',
  'url',
  'uuid',
  'json',
  'stringbool',
]);
const ZOD_CHAIN_METHODS = new Set([
  'min',
  'max',
  'length',
  'regex',
  'trim',
  'toLowerCase',
  'toUpperCase',
  'startsWith',
  'endsWith',
  'includes',
  'nonempty',
  'positive',
  'nonnegative',
  'negative',
  'nonpositive',
  'multipleOf',
  'step',
  'safe',
  'gt',
  'gte',
  'lt',
  'lte',
  'int',
  'finite',
  'email',
  'url',
  'uuid',
  'datetime',
  'optional',
  'nullable',
  'nullish',
  'default',
  'prefault',
  'catch',
  'describe',
  'meta',
  'brand',
  'readonly',
  'strict',
  'passthrough',
  'loose',
  'catchall',
  'strip',
  'extend',
  'merge',
  'pick',
  'omit',
  'partial',
  'deepPartial',
  'required',
  'keyof',
  'refine',
  'superRefine',
  'check',
  'overwrite',
  'or',
  'and',
  'unwrap',
  'pipe',
  'transform',
  'array',
  'exclude',
  'extract',
  'nonoptional',
]);

interface EstreeNode {
  type: string;
  start?: number;
  end?: number;
  body?: readonly unknown[];
  source?: unknown;
  specifiers?: readonly unknown[];
  imported?: unknown;
  local?: unknown;
  declaration?: unknown;
  declarations?: readonly unknown[];
  kind?: string;
  id?: unknown;
  init?: unknown;
  name?: string;
  callee?: unknown;
  arguments?: readonly unknown[];
  object?: unknown;
  property?: unknown;
  computed?: boolean;
  optional?: boolean;
  elements?: readonly unknown[];
  properties?: readonly unknown[];
  key?: unknown;
  value?: unknown;
  argument?: unknown;
  operator?: string;
  test?: unknown;
  consequent?: unknown;
  alternate?: unknown;
  left?: unknown;
  right?: unknown;
  expressions?: readonly unknown[];
  expression?: unknown;
}

function isEstreeNode(value: unknown): value is EstreeNode {
  return (
    typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
  );
}

function unwrapParens(value: unknown): unknown {
  let current = value;
  while (isEstreeNode(current) && current.type === 'ParenthesizedExpression') {
    current = current.expression;
  }
  return current;
}

function isPureStaticHelperCallee(callee: unknown): boolean {
  const node = unwrapParens(callee);
  if (
    !isEstreeNode(node) ||
    node.type !== 'MemberExpression' ||
    node.computed === true ||
    node.optional === true ||
    !isEstreeNode(node.object) ||
    node.object.type !== 'Identifier' ||
    !isEstreeNode(node.property) ||
    node.property.type !== 'Identifier' ||
    node.property.name === undefined
  ) {
    return false;
  }
  if (node.object.name === 'Object') {
    return PURE_OBJECT_HELPERS.has(node.property.name);
  }
  if (node.object.name === 'Math') {
    return PURE_MATH_HELPERS.has(node.property.name);
  }
  return false;
}

function isSafeMetaArg(arg: unknown): boolean {
  const node = unwrapParens(arg);
  if (!isEstreeNode(node) || node.type !== 'ObjectExpression') return false;
  for (const prop of node.properties ?? []) {
    if (
      !isEstreeNode(prop) ||
      prop.type !== 'Property' ||
      prop.kind !== 'init' ||
      prop.computed === true ||
      !isEstreeNode(prop.key)
    ) {
      return false;
    }
    const keyName =
      prop.key.type === 'Identifier'
        ? prop.key.name
        : prop.key.type === 'Literal'
          ? String(prop.key.value)
          : undefined;
    if (keyName === undefined || keyName === 'id' || keyName === '__proto__') {
      return false;
    }
  }
  return true;
}

function isZodSchemaExpression(
  value: unknown,
  zodBindings: ReadonlySet<string>,
  knownSchemas: ReadonlySet<string>,
): boolean {
  const node = unwrapParens(value);
  if (!isEstreeNode(node)) return false;
  if (node.type === 'Identifier') {
    return node.name !== undefined && knownSchemas.has(node.name);
  }
  if (
    node.type === 'MemberExpression' &&
    node.computed !== true &&
    node.optional !== true &&
    isEstreeNode(node.property) &&
    node.property.type === 'Identifier' &&
    node.property.name !== undefined
  ) {
    if (node.property.name === 'element') {
      return isZodSchemaExpression(node.object, zodBindings, knownSchemas);
    }
    const parent = unwrapParens(node.object);
    if (
      isEstreeNode(parent) &&
      parent.type === 'MemberExpression' &&
      parent.computed !== true &&
      parent.optional !== true &&
      isEstreeNode(parent.property) &&
      parent.property.type === 'Identifier' &&
      parent.property.name === 'shape'
    ) {
      return isZodSchemaExpression(parent.object, zodBindings, knownSchemas);
    }
    return false;
  }
  if (node.type !== 'CallExpression' || node.optional === true) return false;
  const callee = unwrapParens(node.callee);
  if (
    !isEstreeNode(callee) ||
    callee.type !== 'MemberExpression' ||
    callee.computed === true ||
    callee.optional === true ||
    !isEstreeNode(callee.property) ||
    callee.property.type !== 'Identifier' ||
    callee.property.name === undefined
  ) {
    return false;
  }
  const method = callee.property.name;
  const receiver = unwrapParens(callee.object);
  if (isEstreeNode(receiver) && receiver.type === 'Identifier' && receiver.name !== undefined) {
    if (zodBindings.has(receiver.name)) {
      return ZOD_STATIC_METHODS.has(method);
    }
  }
  if (
    isEstreeNode(receiver) &&
    receiver.type === 'MemberExpression' &&
    receiver.computed !== true &&
    receiver.optional !== true &&
    isEstreeNode(receiver.property) &&
    receiver.property.type === 'Identifier'
  ) {
    const namespaceRoot = unwrapParens(receiver.object);
    if (
      isEstreeNode(namespaceRoot) &&
      namespaceRoot.type === 'Identifier' &&
      namespaceRoot.name !== undefined &&
      zodBindings.has(namespaceRoot.name)
    ) {
      if (receiver.property.name === 'coerce') return ZOD_COERCE_METHODS.has(method);
      if (receiver.property.name === 'iso') return ZOD_ISO_METHODS.has(method);
    }
  }
  if (ZOD_CHAIN_METHODS.has(method)) {
    if (
      method === 'meta' &&
      (node.arguments === undefined ||
        node.arguments.length !== 1 ||
        !isSafeMetaArg(node.arguments[0]))
    ) {
      return false;
    }
    return isZodSchemaExpression(receiver, zodBindings, knownSchemas);
  }
  return false;
}

function containsSchemaChainOrZod(
  value: unknown,
  zodBindings: ReadonlySet<string>,
  knownSchemas: ReadonlySet<string>,
): boolean {
  if (!isEstreeNode(value)) return false;
  if (value.type === 'ArrowFunctionExpression' || value.type === 'FunctionExpression') {
    return false;
  }
  if (value.type === 'Identifier') {
    return (
      value.name !== undefined && (zodBindings.has(value.name) || knownSchemas.has(value.name))
    );
  }
  if (value.type === 'MemberExpression') {
    return (
      containsSchemaChainOrZod(value.object, zodBindings, knownSchemas) ||
      (value.computed === true &&
        containsSchemaChainOrZod(value.property, zodBindings, knownSchemas))
    );
  }
  if (value.type === 'CallExpression') {
    return (
      containsSchemaChainOrZod(value.callee, zodBindings, knownSchemas) ||
      (value.arguments?.some((arg) => containsSchemaChainOrZod(arg, zodBindings, knownSchemas)) ??
        false)
    );
  }
  if (value.type === 'ObjectExpression') {
    return (
      value.properties?.some((prop) => containsSchemaChainOrZod(prop, zodBindings, knownSchemas)) ??
      false
    );
  }
  if (value.type === 'Property') {
    return (
      (value.computed === true && containsSchemaChainOrZod(value.key, zodBindings, knownSchemas)) ||
      containsSchemaChainOrZod(value.value, zodBindings, knownSchemas)
    );
  }
  if (value.type === 'ArrayExpression') {
    return (
      value.elements?.some((el) => containsSchemaChainOrZod(el, zodBindings, knownSchemas)) ?? false
    );
  }
  if (value.type === 'SpreadElement') {
    return containsSchemaChainOrZod(value.argument, zodBindings, knownSchemas);
  }
  if (value.type === 'ConditionalExpression') {
    return (
      containsSchemaChainOrZod(value.test, zodBindings, knownSchemas) ||
      containsSchemaChainOrZod(value.consequent, zodBindings, knownSchemas) ||
      containsSchemaChainOrZod(value.alternate, zodBindings, knownSchemas)
    );
  }
  if (value.type === 'LogicalExpression' || value.type === 'BinaryExpression') {
    return (
      containsSchemaChainOrZod(value.left, zodBindings, knownSchemas) ||
      containsSchemaChainOrZod(value.right, zodBindings, knownSchemas)
    );
  }
  if (value.type === 'ParenthesizedExpression') {
    return containsSchemaChainOrZod(value.expression, zodBindings, knownSchemas);
  }
  return false;
}

function isPureZodInit(
  value: unknown,
  zodBindings: ReadonlySet<string>,
  knownSchemas: ReadonlySet<string>,
): boolean {
  if (!isEstreeNode(value)) return false;
  switch (value.type) {
    case 'Literal':
    case 'Identifier':
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return true;
    case 'TemplateLiteral':
      return (
        value.expressions?.every((expr) => isPureZodInit(expr, zodBindings, knownSchemas)) ?? true
      );
    case 'ArrayExpression':
      return (
        value.elements?.every(
          (el) => el === null || isPureZodInit(el, zodBindings, knownSchemas),
        ) ?? true
      );
    case 'ObjectExpression':
      return (
        value.properties?.every((prop) => isPureZodInit(prop, zodBindings, knownSchemas)) ?? true
      );
    case 'Property':
      return (
        value.kind === 'init' &&
        (value.computed !== true || isPureZodInit(value.key, zodBindings, knownSchemas)) &&
        isPureZodInit(value.value, zodBindings, knownSchemas)
      );
    case 'SpreadElement':
      return isPureZodInit(value.argument, zodBindings, knownSchemas);
    case 'UnaryExpression':
      if (value.operator === 'delete') return false;
      return isPureZodInit(value.argument, zodBindings, knownSchemas);
    case 'MemberExpression':
      return (
        value.optional !== true &&
        isPureZodInit(value.object, zodBindings, knownSchemas) &&
        (value.computed !== true || isPureZodInit(value.property, zodBindings, knownSchemas))
      );
    case 'BinaryExpression':
    case 'LogicalExpression':
      return (
        isPureZodInit(value.left, zodBindings, knownSchemas) &&
        isPureZodInit(value.right, zodBindings, knownSchemas)
      );
    case 'ConditionalExpression':
      return (
        isPureZodInit(value.test, zodBindings, knownSchemas) &&
        isPureZodInit(value.consequent, zodBindings, knownSchemas) &&
        isPureZodInit(value.alternate, zodBindings, knownSchemas)
      );
    case 'ParenthesizedExpression':
      return isPureZodInit(value.expression, zodBindings, knownSchemas);
    case 'NewExpression':
      return (
        isEstreeNode(value.callee) &&
        value.callee.type === 'Identifier' &&
        value.callee.name === 'RegExp' &&
        (value.arguments?.every((arg) => isPureZodInit(arg, zodBindings, knownSchemas)) ?? true)
      );
    case 'CallExpression': {
      if (
        value.optional === true ||
        !(value.arguments?.every((arg) => isPureZodInit(arg, zodBindings, knownSchemas)) ?? true)
      ) {
        return false;
      }
      if (isZodSchemaExpression(value, zodBindings, knownSchemas)) {
        const callee = unwrapParens(value.callee);
        return (
          isEstreeNode(callee) &&
          callee.type === 'MemberExpression' &&
          isPureZodInit(callee.object, zodBindings, knownSchemas)
        );
      }
      return isPureStaticHelperCallee(value.callee);
    }
    default:
      return false;
  }
}

export function transformSharedZodSource(
  code: string,
  id: string,
  parse: (source: string) => unknown,
): { code: string; map: null } | null {
  const cleanId = id.split('?', 1)[0] ?? id;
  if (!SHARED_ZOD_FILE_RE.test(cleanId)) return null;
  if (!code.includes("from 'zod'") && !code.includes('from "zod"')) return null;
  const ast: unknown = parse(code);
  if (!isEstreeNode(ast) || !Array.isArray(ast.body)) return null;
  const zodBindings = new Set<string>();
  const knownSchemas = new Set<string>();
  const edits: Array<{ start: number; end: number }> = [];
  for (const stmt of ast.body) {
    if (!isEstreeNode(stmt)) continue;
    if (stmt.type === 'ImportDeclaration') {
      const sourceValue =
        isEstreeNode(stmt.source) && typeof stmt.source.value === 'string' ? stmt.source.value : '';
      const isZodSource = sourceValue === 'zod';
      const isCommonSource = /(?:^|\/)common(?:\.(?:js|ts))?$/.test(sourceValue);
      for (const spec of stmt.specifiers ?? []) {
        if (
          !isEstreeNode(spec) ||
          !isEstreeNode(spec.local) ||
          spec.local.type !== 'Identifier' ||
          spec.local.name === undefined
        ) {
          continue;
        }
        if (isZodSource) {
          if (
            spec.type === 'ImportDefaultSpecifier' ||
            spec.type === 'ImportNamespaceSpecifier' ||
            (spec.type === 'ImportSpecifier' &&
              isEstreeNode(spec.imported) &&
              spec.imported.type === 'Identifier' &&
              spec.imported.name === 'z')
          ) {
            zodBindings.add(spec.local.name);
          }
          continue;
        }
        const importedName =
          spec.type === 'ImportSpecifier' &&
          isEstreeNode(spec.imported) &&
          spec.imported.type === 'Identifier'
            ? spec.imported.name
            : spec.local.name;
        if (
          spec.local.name.endsWith('Schema') ||
          (isCommonSource && importedName !== undefined && COMMON_ZOD_IMPORTS.has(importedName))
        ) {
          knownSchemas.add(spec.local.name);
        }
      }
      continue;
    }
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
    if (!isEstreeNode(decl) || decl.type !== 'VariableDeclaration' || decl.kind !== 'const') {
      continue;
    }
    for (const declarator of decl.declarations ?? []) {
      if (
        !isEstreeNode(declarator) ||
        !isEstreeNode(declarator.id) ||
        declarator.id.type !== 'Identifier' ||
        declarator.id.name === undefined ||
        !isEstreeNode(declarator.init) ||
        declarator.init.start === undefined ||
        declarator.init.end === undefined
      ) {
        continue;
      }
      const unwrapped = unwrapParens(declarator.init);
      if (
        !isEstreeNode(unwrapped) ||
        unwrapped.type === 'ArrowFunctionExpression' ||
        unwrapped.type === 'FunctionExpression'
      ) {
        continue;
      }
      const isSchema = isZodSchemaExpression(unwrapped, zodBindings, knownSchemas);
      if (isSchema) knownSchemas.add(declarator.id.name);
      if (unwrapped.type === 'Identifier') continue;
      const isEligibleRoot =
        isSchema || unwrapped.type === 'ObjectExpression' || unwrapped.type === 'ArrayExpression';
      if (
        isEligibleRoot &&
        containsSchemaChainOrZod(unwrapped, zodBindings, knownSchemas) &&
        isPureZodInit(unwrapped, zodBindings, knownSchemas)
      ) {
        edits.push({ start: declarator.init.start, end: declarator.init.end });
      }
    }
  }
  if (edits.length === 0) return null;
  edits.sort((a, b) => b.start - a.start);
  let out = code;
  const pureTag = '/*' + '#__PURE__*/';
  for (const edit of edits) {
    const expr = out.slice(edit.start, edit.end);
    out = `${out.slice(0, edit.start)}${pureTag} (() => (${expr}))()${out.slice(edit.end)}`;
  }
  return { code: out, map: null };
}

export function pureSharedZodSchemas(): Plugin {
  return {
    name: 'pure-shared-zod-schemas',
    apply: 'build',
    transform(code, id) {
      return transformSharedZodSource(code, id, (source) => this.parse(source));
    },
  };
}

const WHITEBOARD_FONTS_URL = '/whiteboard-assets/fonts';
const WHITEBOARD_FONTS_SKIPPED = 'Xiaolai';

function whiteboardFonts(): Plugin {
  const fontsDir = fileURLToPath(
    new URL('./node_modules/@excalidraw/excalidraw/dist/prod/fonts', import.meta.url),
  );
  const shipped = (path: string) =>
    !path.slice(fontsDir.length).includes(`/${WHITEBOARD_FONTS_SKIPPED}`);
  return {
    name: 'whiteboard-fonts',
    configureServer(server) {
      server.middlewares.use(WHITEBOARD_FONTS_URL, (req, res, next) => {
        const file = normalize(
          join(fontsDir, decodeURIComponent((req.url ?? '').split('?')[0] ?? '')),
        );
        if (
          !file.startsWith(fontsDir) ||
          !shipped(file) ||
          !existsSync(file) ||
          !statSync(file).isFile()
        ) {
          next();
          return;
        }
        res.setHeader('content-type', 'font/woff2');
        createReadStream(file).pipe(res);
      });
    },
    writeBundle(options) {
      if (options.dir === undefined) return;
      cpSync(fontsDir, join(options.dir, WHITEBOARD_FONTS_URL), {
        recursive: true,
        filter: shipped,
      });
    },
  };
}

function previewApiReject(): Plugin {
  const PREFIXES = ['/api'];
  const isApiPath = (url: string) =>
    PREFIXES.some((p) => url === p || url.startsWith(`${p}/`) || url.startsWith(`${p}?`));
  return {
    name: 'preview-api-reject',
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!isApiPath(req.url ?? '')) {
          next();
          return;
        }
        res.statusCode = 404;
        res.setHeader('content-type', 'application/json');
        res.end('{"error":"not found"}');
      });
    },
  };
}

// On a slow link the desktop app's window kept the previous page's last frame for the whole load of the new host's page
// (12-12, changing hosts, measured on the Mac mini): WebKit paints a new page once it has something to show, and the
// boot screen had to wait for its own script, queued behind the app's preloads, and for the app's stylesheet in the
// head, which holds back every script and paint until it arrives. So the built page carries the boot screen's script
// inline, and the app's stylesheets go at the end of the body. The app's module script still runs only after they
// have loaded, as scripts wait for the document's pending stylesheets, so the app never paints unstyled.
function bootScreenFirst(): Plugin {
  const bootScript = '<script src="/boot-skeleton.js"></script>';
  return {
    name: 'boot-screen-first',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, { path }) {
        if (path !== '/index.html') return html;
        if (!html.includes(bootScript)) throw new Error(`index.html no longer loads ${bootScript}`);
        const source = readFileSync(
          fileURLToPath(new URL('public/boot-skeleton.js', import.meta.url)),
          'utf8',
        );
        const sheets = html.match(/[ \t]*<link rel="stylesheet"[^>]*>\n?/g) ?? [];
        const rest = sheets.reduce((out, sheet) => out.replace(sheet, ''), html);
        const moved = sheets.map((sheet) => `  ${sheet.trim()}\n`).join('');
        return rest
          .replace(
            bootScript,
            () => `<script>\n${source.replaceAll('</script', '<\\/script')}</script>`,
          )
          .replace('</body>', () => `${moved}  </body>`);
      },
    },
  };
}

function collectRoutePreloadHrefs(
  chunkByFile: ReadonlyMap<string, { fileName: string; imports: readonly string[] }>,
  entryPrefix: string,
  alreadyPreloaded: ReadonlySet<string>,
  base: string,
): string[] {
  let entryFile: string | undefined;
  for (const chunk of chunkByFile.values()) {
    const baseName = chunk.fileName.split('/').pop() ?? chunk.fileName;
    if (baseName.startsWith(entryPrefix)) {
      entryFile = chunk.fileName;
      break;
    }
  }
  if (entryFile === undefined) return [];
  const visited = new Set<string>();
  const queue = [entryFile];
  const hrefs: string[] = [];
  while (queue.length > 0) {
    const fileName = queue.shift();
    if (fileName === undefined || visited.has(fileName)) continue;
    visited.add(fileName);
    const chunk = chunkByFile.get(fileName);
    if (chunk === undefined) continue;
    for (const imp of chunk.imports) {
      if (!visited.has(imp)) queue.push(imp);
    }
    const baseName = chunk.fileName.split('/').pop() ?? chunk.fileName;
    if (LAZY_HEAVY_PRELOAD_RE.test(chunk.fileName) || ROUTE_META_EXCLUDED_RE.test(baseName)) {
      continue;
    }
    const href = `${base}${chunk.fileName}`;
    if (!alreadyPreloaded.has(href)) hrefs.push(href);
  }
  return hrefs.sort((a, b) => a.localeCompare(b));
}

function coreBootPreloads(): Plugin {
  let base = '/';
  return {
    name: 'core-boot-preloads',
    apply: 'build',
    configResolved(config) {
      base = config.base.endsWith('/') ? config.base : `${config.base}/`;
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, { path, bundle }) {
        if (path !== '/index.html' || bundle === undefined) return html;
        const chunkByFile = new Map<string, { fileName: string; imports: readonly string[] }>();
        const chunks: Array<{ fileName: string; imports: readonly string[] }> = [];
        for (const item of Object.values(bundle)) {
          if (item.type !== 'chunk') continue;
          chunkByFile.set(item.fileName, item);
          if (!LAZY_HEAVY_PRELOAD_RE.test(item.fileName)) {
            chunks.push(item);
          }
        }
        const alreadyPreloaded = new Set<string>();
        for (const match of html.matchAll(
          /<link\b[^>]*rel="modulepreload"[^>]*href="([^"]+)"[^>]*>/g,
        )) {
          if (match[1]) alreadyPreloaded.add(match[1]);
        }
        const hrefs: string[] = [];
        for (const prefix of CORE_BOOT_PRELOAD_PREFIXES) {
          const matched = chunks
            .filter((chunk) => {
              const file = chunk.fileName.split('/').pop() ?? chunk.fileName;
              return file.startsWith(prefix);
            })
            .sort((a, b) => a.fileName.localeCompare(b.fileName));
          for (const chunk of matched) {
            const href = `${base}${chunk.fileName}`;
            if (!html.includes(`href="${href}"`) && !alreadyPreloaded.has(href)) {
              alreadyPreloaded.add(href);
              hrefs.push(href);
            }
          }
        }
        const tags: HtmlTagDescriptor[] = hrefs.map((href) => ({
          tag: 'link',
          attrs: { rel: 'modulepreload', crossorigin: true, href },
          injectTo: 'head',
        }));
        const boardHrefs = collectRoutePreloadHrefs(
          chunkByFile,
          'board-page-',
          alreadyPreloaded,
          base,
        );
        if (boardHrefs.length > 0) {
          tags.push({
            tag: 'meta',
            attrs: { name: 'cairn-preload-board', content: boardHrefs.join(',') },
            injectTo: 'head',
          });
        }
        const settingsHrefs = collectRoutePreloadHrefs(
          chunkByFile,
          'settings-page-',
          alreadyPreloaded,
          base,
        );
        if (settingsHrefs.length > 0) {
          tags.push({
            tag: 'meta',
            attrs: { name: 'cairn-preload-settings', content: settingsHrefs.join(',') },
            injectTo: 'head',
          });
        }
        if (tags.length === 0) return html;
        return { html, tags };
      },
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    previewApiReject(),
    pureSharedZodSchemas(),
    bootScreenFirst(),
    coreBootPreloads(),
    whiteboardFonts(),
  ],
  build: {
    modulePreload: {
      resolveDependencies(_filename, deps, { hostType }) {
        if (hostType !== 'html') return deps;
        return deps.filter((dep) => !LAZY_HEAVY_PRELOAD_RE.test(dep));
      },
    },
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'preload-helper',
              priority: 100,
              test: /preload-helper/,
            },
            {
              name: 'react-vendor',
              priority: 95,
              test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
            },
            {
              name: 'router-query-vendor',
              priority: 90,
              test: /[\\/]node_modules[\\/](?:react-router|@tanstack)[\\/]/,
            },
            {
              name: 'base-ui-vendor',
              priority: 85,
              test: /[\\/]node_modules[\\/]@base-ui[\\/]/,
            },
            {
              name: 'ui-vendor',
              priority: 80,
              test: /[\\/]node_modules[\\/](?:cmdk|sonner|clsx|tailwind-merge|class-variance-authority|cn|@shadcn)[\\/]/,
            },
            {
              name: 'lucide-vendor',
              priority: 75,
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
            },
            {
              name: 'zod-vendor',
              priority: 70,
              test: /[\\/]node_modules[\\/]zod[\\/]/,
            },
            {
              name: 'xterm-vendor',
              priority: 65,
              test: /[\\/]node_modules[\\/]@xterm[\\/]/,
            },
            {
              name: 'pdf-vendor',
              priority: 65,
              test: /[\\/]node_modules[\\/]pdfjs-dist[\\/]/,
            },
            {
              name: 'docx-vendor',
              priority: 65,
              test: /[\\/]node_modules[\\/]docx-preview[\\/]/,
            },
            {
              name: 'novnc-vendor',
              priority: 65,
              test: /[\\/]node_modules[\\/]@novnc[\\/]/,
            },
            {
              name: 'acorn-parser',
              priority: 65,
              test: /[\\/]node_modules[\\/]acorn(?:-jsx)?[\\/]/,
            },
            {
              name: 'boot-core',
              priority: 60,
              test: BOOT_CORE_RE,
            },
            {
              name: 'app-core',
              priority: 45,
              minShareCount: 2,
              test(id) {
                return !LAZY_OR_ROUTE_EXCLUDED_RE.test(id) && APP_CORE_RE.test(id);
              },
            },
            {
              name: 'app-shell',
              priority: 35,
              minShareCount: 2,
              test(id) {
                return !LAZY_OR_ROUTE_EXCLUDED_RE.test(id) && APP_SHELL_RE.test(id);
              },
            },
            {
              name: 'sidebar-shell',
              priority: 32,
              minShareCount: 2,
              test(id) {
                return (
                  !LAZY_OR_ROUTE_EXCLUDED_RE.test(id) &&
                  (SIDEBAR_SHELL_RE.test(id) || SHARED_DEFERRED_RE.test(id))
                );
              },
            },
            {
              name: 'machine-pickers',
              priority: 31,
              test: MACHINE_PICKERS_RE,
            },
            {
              name: 'brand-icons',
              priority: 30,
              test: BRAND_ICONS_RE,
            },
            {
              name: 'settings-shared',
              priority: 28,
              minShareCount: 2,
              test(id) {
                return !LAZY_OR_ROUTE_EXCLUDED_RE.test(id) && SETTINGS_SHARED_RE.test(id);
              },
            },
            {
              name: 'dialogs-shared',
              priority: 27,
              minShareCount: 2,
              test(id) {
                return !LAZY_OR_ROUTE_EXCLUDED_RE.test(id) && DIALOGS_SHARED_RE.test(id);
              },
            },
            {
              name: 'qr-code',
              priority: 26,
              test: QR_CODE_RE,
            },
            {
              name: 'markdown-kit',
              priority: 25,
              minShareCount: 2,
              test: MARKDOWN_KIT_RE,
            },
            {
              name: 'provider-shared',
              priority: 24,
              minShareCount: 2,
              test: PROVIDER_SHARED_RE,
            },
            {
              name: 'board-shared',
              priority: 20,
              minShareCount: 2,
              test(id) {
                return !LAZY_OR_ROUTE_EXCLUDED_RE.test(id) && BOARD_SHARED_RE.test(id);
              },
            },
            {
              name: 'board-stream',
              priority: 18,
              minShareCount: 2,
              test: BOARD_STREAM_RE,
            },
          ],
        },
      },
      ...(mode === 'fixture' ? { input: { main: 'index.html', design: 'design.html' } } : {}),
    },
  },
  resolve: {
    alias: [
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
      { find: '@fixtures', replacement: fileURLToPath(new URL('./fixtures', import.meta.url)) },
      { find: /^cn$/, replacement: fileURLToPath(new URL('./src/lib/cn.ts', import.meta.url)) },
    ],
  },
  server: {
    port: devWebPort,
    strictPort: true,
    allowedHosts: true,
    watch: { ignored: insideClaudeDir },
    proxy: {
      '/api/computer-screen': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        ws: true,
        changeOrigin: false,
      },
      '/api/machine/computer-screen': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        ws: true,
        changeOrigin: false,
      },
      // Which runner is on the computer this page is open on: the server matches the page's address, so this one
      // request carries it (the rest keep the proxy's loopback address, which the server's own-computer auth reads).
      '^/api/teams/[^/]+/machines/here': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        changeOrigin: false,
        xfwd: true,
      },
      '/api/teams': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        ws: true,
        changeOrigin: false,
      },
      '/api': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        changeOrigin: false,
      },
      '/git': {
        target: `http://127.0.0.1:${process.env.CAIRN_DEV_SERVER_PORT ?? 8787}`,
        changeOrigin: true,
      },
    },
  },
  preview: {
    proxy: {},
  },
}));
