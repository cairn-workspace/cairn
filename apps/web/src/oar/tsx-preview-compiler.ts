import { Parser } from 'acorn';
import jsx from 'acorn-jsx';
import { withPreviewCsp } from '../board/design/srcdoc.js';

const JsxParser = Parser.extend(jsx());

export type TsxCompileResult = { ok: true; html: string } | { ok: false; error: string };

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

const EXTERNAL_IMPORT_RE = /(?:import|export)\s+[^'"]*from\s+['"]((?:https?:)?\/\/[^'"]+)['"]/i;
const EXTERNAL_DYNAMIC_IMPORT_RE = /import\s*\(\s*['"]((?:https?:)?\/\/[^'"]+)['"]\s*\)/i;

/**
 * Strip common TypeScript-only syntax so acorn-jsx can parse TSX components into
 * standard JS + JSX AST without pulling in a multi-megabyte compiler bundle.
 */
export function stripTypeScriptSyntax(source: string): string {
  let code = source;
  // Remove `import type ...;` lines and `import React ...;` (runtime provides h/Fragment/hooks)
  code = code.replace(/^\s*import\s+type\s+[^;]+;?\s*$/gm, '');
  code = code.replace(
    /^\s*import\s+[^;]*?\s+from\s+['"](?:react|react-dom|react\/jsx-runtime)['"];?\s*$/gm,
    '',
  );
  // Remove standalone `interface Foo { ... }` and `type Foo = ...;` declarations
  code = code.replace(
    /^\s*(?:export\s+)?interface\s+[A-Za-z_$][\w$]*(?:<[^>]*>)?\s*(?:extends\s+[^{]+)?\{[^}]*\}\s*$/gm,
    '',
  );
  code = code.replace(
    /^\s*(?:export\s+)?type\s+[A-Za-z_$][\w$]*(?:<[^>]*>)?\s*=\s*[^;]+;\s*$/gm,
    '',
  );
  // Strip `as SomeType` and `satisfies SomeType` assertions
  code = code.replace(
    /\s+(?:as|satisfies)\s+(?:const|[A-Za-z_$][\w$.]*(?:<[^>;,)]*>)?(?:\[\])?)/g,
    '',
  );
  // Strip generic type arguments on common React hooks: `useState<number>(0)` -> `useState(0)`
  code = code.replace(/\b(useState|useRef|useMemo|useCallback)<([^>()]+)>\s*\(/g, '$1(');
  // Strip parameter type annotations inside function signatures: `(a: string, b?: number)` and `({ a }: Props)`
  code = code.replace(
    /(\([^(]*?\))(?:\s*:\s*[A-Za-z_$][\w$.<>[\]\s|&?]*?)?(?=\s*(?:=>|\{))/g,
    (_match, params: string) => {
      const cleaned = params
        .replace(
          /(\{[^}]*\}|\[[^\]]*\])\s*:\s*(?:readonly\s+)?[A-Za-z_$][\w$.<>[\]|&? ]*(?=[,)=])/g,
          '$1',
        )
        .replace(
          /([A-Za-z_$][\w$]*)\??\s*:\s*(?:readonly\s+)?[A-Za-z_$][\w$.<>[\]|&? ]*(?=[,)=])/g,
          '$1',
        );
      return cleaned;
    },
  );
  // Strip variable declaration type annotations: `const x: string = ...`
  code = code.replace(
    /\b(const|let|var)\s+([A-Za-z_$][\w$]*)\s*:\s*(?:readonly\s+)?[A-Za-z_$][\w$.<>[\]|&? ]*(?=\s*=)/g,
    '$1 $2',
  );
  return code;
}

function escapeStr(value: string): string {
  return JSON.stringify(value);
}

function jsxNameToCode(name: AstNode): string {
  if (name.type === 'JSXIdentifier') {
    const id = String(name.name);
    return /^[a-z]/.test(id) ? escapeStr(id) : id;
  }
  if (name.type === 'JSXMemberExpression') {
    const obj = jsxNameToCode(name.object as AstNode);
    const prop = String((name.property as AstNode).name);
    return `${obj}.${prop}`;
  }
  if (name.type === 'JSXNamespacedName') {
    const ns = String((name.namespace as AstNode).name);
    const id = String((name.name as AstNode).name);
    return escapeStr(`${ns}:${id}`);
  }
  return escapeStr('div');
}

function transformJsxInSource(code: string): string {
  const ast = JsxParser.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'module',
  }) as unknown as AstNode;

  const renderNode = (node: AstNode): string => {
    if (node.type === 'JSXElement') {
      const opening = node.openingElement as AstNode;
      const tag = jsxNameToCode(opening.name as AstNode);
      const attrs = (opening.attributes as AstNode[]) ?? [];
      const propParts: string[] = [];
      for (const attr of attrs) {
        if (attr.type === 'JSXSpreadAttribute') {
          propParts.push(`...(${renderSubtree(attr.argument as AstNode)})`);
        } else if (attr.type === 'JSXAttribute') {
          const attrName =
            (attr.name as AstNode).type === 'JSXNamespacedName'
              ? `${String(((attr.name as AstNode).namespace as AstNode).name)}:${String(((attr.name as AstNode).name as AstNode).name)}`
              : String((attr.name as AstNode).name);
          const val = attr.value as AstNode | null;
          if (val === null) {
            propParts.push(`${escapeStr(attrName)}: true`);
          } else if (val.type === 'Literal') {
            propParts.push(`${escapeStr(attrName)}: ${escapeStr(String(val.value ?? ''))}`);
          } else if (val.type === 'JSXExpressionContainer') {
            propParts.push(`${escapeStr(attrName)}: (${renderSubtree(val.expression as AstNode)})`);
          } else {
            propParts.push(`${escapeStr(attrName)}: ${renderNode(val)}`);
          }
        }
      }
      const propsCode = propParts.length === 0 ? 'null' : `{${propParts.join(', ')}}`;
      const childrenCode = renderChildren((node.children as AstNode[]) ?? []);
      return childrenCode.length === 0
        ? `h(${tag}, ${propsCode})`
        : `h(${tag}, ${propsCode}, ${childrenCode.join(', ')})`;
    }

    if (node.type === 'JSXFragment') {
      const childrenCode = renderChildren((node.children as AstNode[]) ?? []);
      return childrenCode.length === 0
        ? 'h(Fragment, null)'
        : `h(Fragment, null, ${childrenCode.join(', ')})`;
    }

    return renderSubtree(node);
  };

  const renderChildren = (children: AstNode[]): string[] => {
    const out: string[] = [];
    for (const child of children) {
      if (child.type === 'JSXText') {
        const raw = String(child.value ?? '');
        const normalized = raw.replace(/\r\n/g, '\n');
        if (normalized.trim() === '' && normalized.includes('\n')) continue;
        if (normalized === '') continue;
        out.push(escapeStr(normalized));
      } else if (child.type === 'JSXExpressionContainer') {
        const expr = child.expression as AstNode;
        if (expr.type === 'JSXEmptyExpression') continue;
        out.push(`(${renderSubtree(expr)})`);
      } else if (child.type === 'JSXSpreadChild') {
        out.push(`...(${renderSubtree(child.expression as AstNode)})`);
      } else if (child.type === 'JSXElement' || child.type === 'JSXFragment') {
        out.push(renderNode(child));
      }
    }
    return out;
  };

  const renderSubtree = (root: AstNode): string => {
    const replacements: Array<{ start: number; end: number; text: string }> = [];
    const visit = (node: unknown): void => {
      if (node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      const rec = node as AstNode;
      if (rec.type === 'JSXElement' || rec.type === 'JSXFragment') {
        replacements.push({ start: rec.start, end: rec.end, text: renderNode(rec) });
        return;
      }
      for (const [key, val] of Object.entries(rec)) {
        if (key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
        visit(val);
      }
    };
    visit(root);
    if (replacements.length === 0) return code.slice(root.start, root.end);
    replacements.sort((a, b) => a.start - b.start);
    let out = '';
    let cursor = root.start;
    for (const rep of replacements) {
      if (rep.start < cursor) continue;
      out += code.slice(cursor, rep.start) + rep.text;
      cursor = rep.end;
    }
    out += code.slice(cursor, root.end);
    return out;
  };

  let transformed = renderSubtree(ast);
  // Rewrite `export default function Name` / `export default` into `__defaultExport = ...`
  transformed = transformed.replace(
    /\bexport\s+default\s+function\s+([A-Za-z_$][\w$]*)/,
    'function $1',
  );
  const namedDefaultMatch = /\bexport\s+default\s+function\s+([A-Za-z_$][\w$]*)/.exec(code);
  if (namedDefaultMatch !== null) {
    transformed += `\nvar __defaultExport = ${namedDefaultMatch[1]};`;
  } else if (/\bexport\s+default\b/.test(transformed)) {
    transformed = transformed.replace(/\bexport\s+default\b/, 'var __defaultExport =');
  }
  transformed = transformed.replace(/\bexport\s+(?=(?:const|let|var|function|class)\b)/g, '');
  return transformed;
}

const MICRO_RUNTIME = `(function(){
  var Fragment = Symbol('Fragment');
  var currentHooks = null;
  var hookIndex = 0;
  var rootComponent = null;
  var rootContainer = null;
  var rootState = [];

  function h(type, props) {
    var children = [];
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (Array.isArray(child)) {
        for (var j = 0; j < child.length; j++) children.push(child[j]);
      } else {
        children.push(child);
      }
    }
    return { type: type, props: props || {}, children: children };
  }

  function useState(initial) {
    var idx = hookIndex++;
    if (currentHooks.length <= idx) {
      currentHooks.push(typeof initial === 'function' ? initial() : initial);
    }
    var setState = function(next) {
      var prev = currentHooks[idx];
      currentHooks[idx] = typeof next === 'function' ? next(prev) : next;
      rerender();
    };
    return [currentHooks[idx], setState];
  }

  function useMemo(factory) { return factory(); }
  function useCallback(fn) { return fn; }
  function useRef(initial) {
    var idx = hookIndex++;
    if (currentHooks.length <= idx) currentHooks.push({ current: initial });
    return currentHooks[idx];
  }
  function useEffect(fn) {
    try { setTimeout(function() { try { fn(); } catch (_) {} }, 0); } catch (_) {}
  }

  function toDom(vnode) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') {
      return document.createTextNode('');
    }
    if (typeof vnode === 'string' || typeof vnode === 'number') {
      return document.createTextNode(String(vnode));
    }
    if (vnode.type === Fragment) {
      var frag = document.createDocumentFragment();
      for (var i = 0; i < vnode.children.length; i++) frag.appendChild(toDom(vnode.children[i]));
      return frag;
    }
    if (typeof vnode.type === 'function') {
      var props = Object.assign({}, vnode.props, { children: vnode.children });
      return toDom(vnode.type(props));
    }
    var el = document.createElement(String(vnode.type));
    var p = vnode.props || {};
    for (var k in p) {
      if (!Object.prototype.hasOwnProperty.call(p, k)) continue;
      var v = p[k];
      if (k === 'children' || k === 'key' || v === undefined || v === null || v === false) continue;
      if (k === 'className') el.setAttribute('class', String(v));
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.indexOf('on') === 0 && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) {
        el.setAttribute(k, '');
      } else {
        el.setAttribute(k, String(v));
      }
    }
    for (var c = 0; c < vnode.children.length; c++) el.appendChild(toDom(vnode.children[c]));
    return el;
  }

  function rerender() {
    if (!rootContainer || !rootComponent) return;
    currentHooks = rootState;
    hookIndex = 0;
    var tree = typeof rootComponent === 'function' ? rootComponent({}) : rootComponent;
    rootContainer.innerHTML = '';
    rootContainer.appendChild(toDom(tree));
  }

  window.__CAIRN_PREVIEW__ = {
    h: h,
    Fragment: Fragment,
    useState: useState,
    useMemo: useMemo,
    useCallback: useCallback,
    useRef: useRef,
    useEffect: useEffect,
    mount: function(comp) {
      rootComponent = comp;
      rootContainer = document.getElementById('root');
      rerender();
    }
  };
})();`;

/**
 * Compile a TSX/JSX deliverable component into a self-contained HTML document
 * safe for rendering inside `<iframe sandbox="allow-scripts allow-forms allow-downloads">`
 * with `withPreviewCsp` (zero external network fetches).
 */
export function compileTsxToPreviewHtml(source: string): TsxCompileResult {
  const trimmed = source.trim();
  if (trimmed === '') {
    return { ok: false, error: 'TSX source is empty' };
  }
  const extMatch = EXTERNAL_IMPORT_RE.exec(trimmed) ?? EXTERNAL_DYNAMIC_IMPORT_RE.exec(trimmed);
  if (extMatch !== null) {
    return { ok: false, error: `External import blocked: ${extMatch[1]}` };
  }

  try {
    const stripped = stripTypeScriptSyntax(trimmed);
    const compiled = transformJsxInSource(stripped).replace(/<\/script/gi, '<\\/script');
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; padding: 16px; font-family: system-ui, -apple-system, sans-serif; color: #1f2328; background: #ffffff; }
</style>
</head>
<body>
<div id="root"></div>
<script>${MICRO_RUNTIME}</script>
<script>
(function(){
  var R = window.__CAIRN_PREVIEW__;
  var h = R.h, Fragment = R.Fragment, useState = R.useState, useMemo = R.useMemo, useCallback = R.useCallback, useRef = R.useRef, useEffect = R.useEffect;
  var React = { createElement: h, Fragment: Fragment, useState: useState, useMemo: useMemo, useCallback: useCallback, useRef: useRef, useEffect: useEffect };
  try {
    ${compiled}
    if (typeof __defaultExport !== 'undefined') {
      R.mount(__defaultExport);
    } else if (typeof App !== 'undefined') {
      R.mount(App);
    }
  } catch (err) {
    var root = document.getElementById('root');
    if (root) {
      root.textContent = 'Preview runtime error: ' + (err && err.message ? err.message : String(err));
    }
  }
})();
</script>
</body>
</html>`;
    return { ok: true, html: withPreviewCsp(html) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
