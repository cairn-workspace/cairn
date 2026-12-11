/**
 * Renders a committed ```genui fence as a live surface. The surface's state
 * survives remounts and page reloads under `(sessionId, surfaceId)` (or the
 * fence's code): virtualized rows that scroll away and back keep the user's
 * in-progress input, matching the host-owned state the runtime promises.
 */
import { Fragment, type ReactNode, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import { useI18n } from '../i18n/provider.js';
import { useGenuiCapabilities } from './capabilities-context.js';
import { GENUI_CATALOG } from './catalog.js';
import {
  callValue,
  compileSurface,
  compileSurfacePartial,
  createSurface,
  diagnosticOf,
  evaluate,
  type GenuiDiagnostic,
  isEvaluatedElement,
  isInterpretedFunction,
  type Surface,
  type SurfaceProgram,
  surfaceScope,
  type UiNode,
  type UiValue,
} from './engine/index.js';
import { getGenuiSurfaceState } from './state-store.js';

function GenuiErrorView({ diagnostics }: { diagnostics: GenuiDiagnostic[] }) {
  const { t } = useI18n();
  return (
    <div
      className="rounded-(--radius-control) bg-destructive/10 p-2.5 text-xs leading-relaxed text-destructive"
      role="alert"
    >
      <div>{t('该模块无法渲染。')}</div>
      {diagnostics.map((diagnostic, index) => (
        <div key={index}>
          {diagnostic.phase}: {diagnostic.message}
        </div>
      ))}
    </div>
  );
}

interface RenderContext {
  scope: Record<string, unknown>;
  diagnostics: GenuiDiagnostic[];
  /** Event-time failures: the render that produced this callback has settled. */
  report: (diagnostic: GenuiDiagnostic) => void;
}

function evalUiValue(value: UiValue, ctx: RenderContext): unknown {
  if (value.kind === 'literal') return value.value;
  try {
    return evaluate(value.node, ctx.scope);
  } catch (error) {
    ctx.diagnostics.push({
      phase: 'eval',
      message: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function wrapPropValue(value: unknown, ctx: RenderContext): unknown {
  if (!isInterpretedFunction(value)) return value;
  return (...args: unknown[]) => {
    try {
      return callValue(value, undefined, args);
    } catch (error) {
      ctx.report({
        phase: 'eval',
        message: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  };
}

function containsEvaluatedElement(value: unknown): boolean {
  if (isEvaluatedElement(value)) return true;
  if (Array.isArray(value)) return value.some(containsEvaluatedElement);
  return false;
}

function stringifyTextPart(value: unknown): string {
  if (value === undefined || value === null || typeof value === 'boolean') return '';
  if (Array.isArray(value)) return value.map(stringifyTextPart).join('');
  return String(value);
}

function dynamicChildKey(value: unknown, fallback: number): string | number {
  if (isEvaluatedElement(value)) {
    const k = value.props.key;
    if (typeof k === 'string' || typeof k === 'number') return k;
  }
  return fallback;
}

function renderCatalogTag(
  tag: string,
  rawProps: Record<string, unknown>,
  children: ReactNode[],
  ctx: RenderContext,
  key: number | string,
): ReactNode {
  if (tag === '#fragment') return children;
  const renderer = GENUI_CATALOG[tag];
  if (!renderer) {
    ctx.diagnostics.push({ phase: 'catalog', message: `unknown component '${tag}'` });
    return (
      <span key={key} className="text-muted-foreground italic">
        {`<${tag}>`}
        {children}
      </span>
    );
  }
  const props: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawProps)) {
    if (k === 'key') continue;
    props[k] = wrapPropValue(v, ctx);
  }
  return renderer({ ...props, children });
}

function renderDynamicValue(value: unknown, ctx: RenderContext, key: number | string): ReactNode {
  if (value === undefined || value === null || typeof value === 'boolean') return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const itemKey = dynamicChildKey(item, index);
      return <Fragment key={itemKey}>{renderDynamicValue(item, ctx, itemKey)}</Fragment>;
    });
  }
  if (isEvaluatedElement(value)) {
    const children = value.children.map((child, index) => {
      const childKey = dynamicChildKey(child, index);
      return <Fragment key={childKey}>{renderDynamicValue(child, ctx, childKey)}</Fragment>;
    });
    return renderCatalogTag(value.tag, value.props, children, ctx, key);
  }
  return String(value);
}

function renderUiNode(node: UiNode, ctx: RenderContext, key: number | string): ReactNode {
  if (node.kind === 'text') {
    const evaluated = node.parts.map((part) =>
      typeof part === 'string' ? part : evalUiValue(part, ctx),
    );
    if (!evaluated.some(containsEvaluatedElement)) {
      return evaluated.map(stringifyTextPart).join('');
    }
    return evaluated.map((part, index) => {
      const partKey = dynamicChildKey(part, index);
      return <Fragment key={partKey}>{renderDynamicValue(part, ctx, partKey)}</Fragment>;
    });
  }
  const props: Record<string, unknown> = {};
  for (const prop of node.props) {
    const value = evalUiValue(prop.value, ctx);
    if (prop.spread) {
      if (typeof value === 'object' && value !== null) Object.assign(props, value);
      continue;
    }
    props[prop.name] = value;
  }
  const children = node.children.map((child, index) => (
    <Fragment key={index}>{renderUiNode(child, ctx, index)}</Fragment>
  ));
  return renderCatalogTag(node.tag, props, children, ctx, key);
}

function safeCompile(code: string, streaming: boolean): SurfaceProgram {
  if (streaming) return compileSurfacePartial(code);
  try {
    return compileSurface(code);
  } catch (error) {
    return {
      declarations: [],
      view: { kind: 'text', parts: [] },
      diagnostics: [diagnosticOf(error, 'directives')],
    };
  }
}

export interface GenuiSurfaceProps {
  /** The fence body. */
  code: string;
  /** Stable identity for host-owned state, e.g. `${messageId}:${offset}`. */
  surfaceId?: string;
  /** Host capabilities exposed under the `cairn` namespace. */
  capabilities?: Record<string, unknown>;
  /**
   * The fence is still being written: tolerate a truncated tail and mount
   * elements as their open tags commit instead of waiting for the fence.
   */
  streaming?: boolean;
  /**
   * Rendered instead of the diagnostics panel when the surface cannot mount,
   * e.g. the fenced code block it came from. When set, diagnostics never
   * reach the reader: they describe the author's mistake, not content.
   */
  fallback?: ReactNode;
}

export function GenuiSurface({
  code,
  surfaceId,
  capabilities,
  streaming,
  fallback,
}: GenuiSurfaceProps) {
  const hostCapabilities = useGenuiCapabilities();
  const key = surfaceId ?? `code:${code}`;
  const program = useMemo(() => safeCompile(code, Boolean(streaming)), [code, streaming]);
  const surface: Surface = useMemo(
    () =>
      createSurface(key, program, {
        state: getGenuiSurfaceState(hostCapabilities.sessionId, key),
      }),
    [hostCapabilities.sessionId, key, program],
  );
  useSyncExternalStore(
    surface.state.subscribe.bind(surface.state),
    () => surface.state.version,
    () => surface.state.version,
  );
  const eventDiagnostics = useRef<GenuiDiagnostic[]>([]);
  const [, reportEvent] = useReducer((n: number) => n + 1, 0);
  const lastKey = useRef(key);
  if (lastKey.current !== key) {
    lastKey.current = key;
    eventDiagnostics.current = [];
  }
  const cairnScope: Record<string, unknown> = {
    ...(hostCapabilities.sendPrompt ? { sendPrompt: hostCapabilities.sendPrompt } : {}),
    ...capabilities,
  };
  const scope = surfaceScope(surface, { cairn: cairnScope });
  const ctx: RenderContext = {
    scope,
    diagnostics: [],
    report: (diagnostic) => {
      eventDiagnostics.current.push(diagnostic);
      reportEvent();
    },
  };
  const body = renderUiNode(surface.program.view, ctx, 0);
  const diagnostics = [...surface.diagnostics, ...ctx.diagnostics, ...eventDiagnostics.current];
  const empty =
    (surface.program.view.kind === 'text' && (surface.program.view.parts?.length ?? 0) === 0) ||
    (surface.program.view.kind === 'element' && surface.program.view.children.length === 0);
  const fatal = empty && !streaming;
  if (fatal && fallback !== undefined) {
    return <>{fallback}</>;
  }
  return (
    <div
      data-testid="genui-surface"
      data-genui-streaming={streaming ? 'true' : undefined}
      className="my-2 flex flex-col gap-2"
    >
      {fatal ? <GenuiErrorView diagnostics={diagnostics} /> : body}
      {!fatal && fallback === undefined && diagnostics.length > 0 ? (
        <GenuiErrorView diagnostics={diagnostics.slice(0, 3)} />
      ) : null}
    </div>
  );
}
