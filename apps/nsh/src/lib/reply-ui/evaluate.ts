import type { AnyNode, Expression, Function as AstFunction, Pattern, Program, Statement } from "acorn";
import { normalizeLineRange, type OpenFileOptions, type ReplyToastTone } from "./host-actions";
import type { UiAttr, UiElement, UiNode } from "./parse";

export interface UiValue {
  ui: UiElement;
  scope: Scope;
}

export interface UiHost {
  state(name: string, initial: () => unknown): [unknown, (next: unknown) => void];
  ask(text: string): void;
  draft?(text: string): void;
  send?(text: string): void;
  copy?(text: string): void;
  openFile?(path: string, options?: OpenFileOptions): void;
  openTask?(todoId: string): void;
  download?(filename: string, content: string): void;
  toast?(message: string, tone?: ReplyToastTone): void;
  openPreview?(target: string): void;
}

const MAX_STEPS = 200_000;
const MAX_LENGTH = 100_000;
const HIDDEN = new Set(["constructor", "prototype", "__proto__", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__", "caller", "callee", "arguments"]);
const GROWS = new Set(["repeat", "padStart", "padEnd"]);

export class UiError extends Error {}

const reject = (message: string): never => {
  throw new UiError(message);
};

const bounded = <T>(value: T): T => {
  if ((typeof value === "string" || Array.isArray(value)) && value.length > MAX_LENGTH) reject("value too long");
  return value;
};

function groupedNumber(value: number, options: { minimumFractionDigits?: number; maximumFractionDigits?: number; style?: string; currency?: string } = {}): string {
  if (!Number.isFinite(value)) return String(value);
  const percent = options.style === "percent";
  const least = options.minimumFractionDigits ?? (options.style === "currency" ? 2 : 0);
  const most = Math.min(20, Math.max(least, options.maximumFractionDigits ?? (options.style === "currency" ? 2 : percent ? 0 : 3)));
  let [whole, part = ""] = Math.abs(percent ? value * 100 : value).toFixed(most).split(".") as [string, string?];
  while (part.length > least && part.endsWith("0")) part = part.slice(0, -1);
  whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const symbol = options.style === "currency" ? ({ CNY: "¥", JPY: "¥", USD: "$", EUR: "€", GBP: "£" }[options.currency ?? ""] ?? "") : "";
  return `${value < 0 ? "-" : ""}${symbol}${whole}${part ? `.${part}` : ""}${percent ? "%" : ""}`;
}

const pick = (from: object, names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, (from as Record<string, unknown>)[name]]));

const MATH = Object.freeze(Object.fromEntries(Object.getOwnPropertyNames(Math).map((name) => [name, Reflect.get(Math, name) as unknown])));
const JSON_GLOBAL = Object.freeze({ stringify: (value: unknown) => JSON.stringify(value), parse: (text: string) => JSON.parse(text) });

const makeArray = (...items: unknown[]) => {
  if (items.length !== 1 || typeof items[0] !== "number") return items;
  if (!Number.isInteger(items[0]) || items[0] < 0 || items[0] > MAX_LENGTH) reject("array too long");
  return new Array(items[0]).fill(undefined);
};
const arrayFrom = (source: unknown, map?: (item: unknown, index: number) => unknown) => {
  const length = (source as { length?: number } | null)?.length;
  if (typeof length === "number" && length > MAX_LENGTH) reject("array too long");
  return map ? Array.from(source as ArrayLike<unknown>, map) : Array.from(source as ArrayLike<unknown>);
};
const toNumber = (value: unknown) => Number(value);
const toText = (value: unknown) => String(value);
const toBoolean = (value: unknown) => Boolean(value);
const makeDate = () => new Date().toString();
const makeObject = (value: unknown) => value ?? {};

type AnyFunction = (...args: never[]) => unknown;

const STATICS = new Map<unknown, Readonly<Record<string, unknown>>>([
  [toNumber, pick(Number, ["isFinite", "isInteger", "isNaN", "parseFloat", "parseInt", "MAX_SAFE_INTEGER", "MIN_SAFE_INTEGER", "EPSILON"])],
  [toText, pick(String, ["fromCharCode"])],
  [makeArray, { from: arrayFrom, isArray: Array.isArray, of: (...items: unknown[]) => items }],
  [makeObject, pick(Object, ["keys", "values", "entries", "fromEntries"])],
  [makeDate, pick(Date, ["now", "UTC", "parse"])],
]);

const CONSTRUCTORS = new Map<unknown, (...args: unknown[]) => unknown>([
  [makeDate, (...args) => new Date(...(args as [number]))],
  [makeArray, makeArray],
  [Map, (entries) => new Map(entries as [unknown, unknown][])],
  [Set, (items) => new Set(items as unknown[])],
]);

const GLOBALS: Readonly<Record<string, unknown>> = {
  undefined,
  NaN: Number.NaN,
  Infinity: Number.POSITIVE_INFINITY,
  Math: MATH,
  JSON: JSON_GLOBAL,
  Number: toNumber,
  String: toText,
  Boolean: toBoolean,
  Array: makeArray,
  Object: makeObject,
  Date: makeDate,
  Map,
  Set,
  parseInt: Number.parseInt,
  parseFloat: Number.parseFloat,
  isNaN: Number.isNaN,
  isFinite: Number.isFinite,
};

export class Scope {
  readonly vars = new Map<string, unknown>();
  readonly fixed = new Set<string>();
  constructor(
    readonly run: Run,
    readonly parent: Scope | null = null,
  ) {}
  find(name: string): Scope | null {
    if (this.vars.has(name)) return this;
    return this.parent?.find(name) ?? null;
  }
}

class Run {
  steps = 0;
  depth = 0;
  constructor(readonly host: UiHost) {}
  step() {
    this.steps += 1;
    if (this.steps > MAX_STEPS) reject("too much work");
  }
}

type Flow = { kind: "return"; value: unknown } | { kind: "break" | "continue" } | null;

function readMember(object: unknown, key: unknown): unknown {
  if (object === null || object === undefined) return reject("read of nothing");
  const name = typeof key === "number" ? key : String(key);
  if (typeof name === "string" && HIDDEN.has(name)) return reject("not allowed");
  if (typeof object === "function") return STATICS.get(object)?.[name];
  return (object as Record<string | number, unknown>)[name];
}

function writeMember(object: unknown, key: unknown, value: unknown) {
  const plain = Array.isArray(object) || (typeof object === "object" && object !== null && Object.getPrototypeOf(object) === Object.prototype);
  if (!plain || Object.isFrozen(object)) return reject("not allowed");
  const name = typeof key === "number" ? key : String(key);
  if (typeof name === "string" && HIDDEN.has(name)) return reject("not allowed");
  if (Array.isArray(object) && (name === "length" || Number(name) > MAX_LENGTH)) return reject("not allowed");
  (object as Record<string | number, unknown>)[name] = value;
}

function callMethod(object: unknown, key: unknown, args: unknown[]): unknown {
  const name = String(key);
  if (typeof object === "number" && name === "toLocaleString") return groupedNumber(object, args[1] as object | undefined);
  if (GROWS.has(name) && Number(args[0]) > MAX_LENGTH) return reject("value too long");
  const method = readMember(object, key);
  if (typeof method !== "function") return reject(`${name} is not a function`);
  return bounded((method as (...args: unknown[]) => unknown).apply(object, args));
}

function bind(pattern: Pattern, value: unknown, scope: Scope, declare: boolean, fixed = false): void {
  switch (pattern.type) {
    case "Identifier": {
      if (declare) {
        scope.vars.set(pattern.name, value);
        if (fixed) scope.fixed.add(pattern.name);
        return;
      }
      const owner = scope.find(pattern.name);
      if (!owner || owner.fixed.has(pattern.name)) return reject(`${pattern.name} cannot be set`);
      owner.vars.set(pattern.name, value);
      return;
    }
    case "MemberExpression":
      writeMember(evaluate(pattern.object as Expression, scope), memberKey(pattern, scope), value);
      return;
    case "AssignmentPattern":
      bind(pattern.left, value === undefined ? evaluate(pattern.right, scope) : value, scope, declare, fixed);
      return;
    case "ArrayPattern": {
      const items = bounded(Array.from(value as Iterable<unknown>));
      pattern.elements.forEach((element, index) => {
        if (!element) return;
        if (element.type === "RestElement") bind(element.argument, items.slice(index), scope, declare, fixed);
        else bind(element, items[index], scope, declare, fixed);
      });
      return;
    }
    case "ObjectPattern": {
      const used = new Set<string>();
      for (const property of pattern.properties) {
        if (property.type === "RestElement") {
          const rest = Object.fromEntries(Object.entries(value as object).filter(([key]) => !used.has(key)));
          bind(property.argument, rest, scope, declare, fixed);
          continue;
        }
        const key = property.computed ? String(evaluate(property.key, scope)) : keyName(property.key);
        used.add(key);
        bind(property.value, readMember(value, key), scope, declare, fixed);
      }
      return;
    }
    default:
      reject("unsupported pattern");
  }
}

const keyName = (key: AnyNode): string =>
  key.type === "Identifier" ? key.name : key.type === "Literal" ? String(key.value) : reject("unsupported key");

const memberKey = (node: Extract<AnyNode, { type: "MemberExpression" }>, scope: Scope): unknown =>
  node.computed ? evaluate(node.property as Expression, scope) : keyName(node.property);

function closure(node: AstFunction, scope: Scope): (...args: unknown[]) => unknown {
  return (...args) => {
    const run = scope.run;
    run.step();
    if (run.depth > 100) return reject("too deep");
    run.depth += 1;
    try {
      const own = new Scope(run, scope);
      node.params.forEach((param, index) => {
        if (param.type === "RestElement") bind(param.argument, args.slice(index), own, true);
        else bind(param, args[index], own, true);
      });
      if (node.body.type !== "BlockStatement") return evaluate(node.body, own);
      const flow = execute(node.body.body, own);
      return flow?.kind === "return" ? flow.value : undefined;
    } finally {
      run.depth -= 1;
    }
  };
}

function binary(operator: string, a: any, b: any): unknown {
  switch (operator) {
    case "+": return bounded(a + b);
    case "-": return a - b;
    case "*": return a * b;
    case "/": return a / b;
    case "%": return a % b;
    case "**": return a ** b;
    case "===": return a === b;
    case "!==": return a !== b;
    case "==": return a == b;
    case "!=": return a != b;
    case "<": return a < b;
    case "<=": return a <= b;
    case ">": return a > b;
    case ">=": return a >= b;
    case "&": return a & b;
    case "|": return a | b;
    case "^": return a ^ b;
    case "<<": return a << b;
    case ">>": return a >> b;
    case ">>>": return a >>> b;
    case "in": return Object.hasOwn(b, String(a));
    default: return reject(`unsupported ${operator}`);
  }
}

function argumentsOf(nodes: readonly AnyNode[], scope: Scope): unknown[] {
  const values: unknown[] = [];
  for (const node of nodes) {
    if (node.type === "SpreadElement") values.push(...bounded(Array.from(evaluate(node.argument, scope) as Iterable<unknown>)));
    else values.push(evaluate(node as Expression, scope));
  }
  return bounded(values);
}

const SKIPPED = Symbol("skipped");

export function evaluate(node: Expression, scope: Scope): unknown {
  const value = evaluateChain(node, scope);
  return value === SKIPPED ? undefined : value;
}

function evaluateChain(node: AnyNode, scope: Scope): unknown {
  scope.run.step();
  switch (node.type) {
    case "Literal":
      return node.regex ? reject("no regular expressions") : node.value;
    case "TemplateLiteral":
      return bounded(node.quasis.map((quasi, index) => (quasi.value.cooked ?? "") + (index < node.expressions.length ? String(evaluate(node.expressions[index]!, scope)) : "")).join(""));
    case "Identifier": {
      const owner = scope.find(node.name);
      if (owner) return owner.vars.get(node.name);
      if (Object.hasOwn(GLOBALS, node.name)) return GLOBALS[node.name];
      return reject(`${node.name} is not defined`);
    }
    case "ParenthesizedExpression":
      return evaluate(node.expression, scope);
    case "ArrayExpression": {
      const items: unknown[] = [];
      for (const element of node.elements) {
        if (!element) items.push(undefined);
        else items.push(...argumentsOf([element], scope));
      }
      return bounded(items);
    }
    case "ObjectExpression": {
      const object: Record<string, unknown> = {};
      for (const property of node.properties) {
        if (property.type === "SpreadElement") {
          Object.assign(object, evaluate(property.argument, scope));
          continue;
        }
        if (property.kind !== "init") return reject("no accessors");
        writeMember(object, property.computed ? evaluate(property.key, scope) : keyName(property.key), evaluate(property.value, scope));
      }
      return object;
    }
    case "UnaryExpression": {
      if (node.operator === "typeof" && node.argument.type === "Identifier" && !scope.find(node.argument.name) && !Object.hasOwn(GLOBALS, node.argument.name)) return "undefined";
      const value = evaluate(node.argument, scope);
      switch (node.operator) {
        case "-": return -Number(value);
        case "+": return Number(value);
        case "!": return !value;
        case "~": return ~Number(value);
        case "typeof": return typeof value;
        case "void": return undefined;
        default: return reject(`unsupported ${node.operator}`);
      }
    }
    case "BinaryExpression":
      return binary(node.operator, evaluate(node.left as Expression, scope), evaluate(node.right, scope));
    case "LogicalExpression": {
      const left = evaluate(node.left, scope);
      if (node.operator === "&&") return left ? evaluate(node.right, scope) : left;
      if (node.operator === "||") return left ? left : evaluate(node.right, scope);
      return left ?? evaluate(node.right, scope);
    }
    case "ConditionalExpression":
      return evaluate(evaluate(node.test, scope) ? node.consequent : node.alternate, scope);
    case "SequenceExpression":
      return node.expressions.map((part) => evaluate(part, scope)).at(-1);
    case "AssignmentExpression": {
      if (node.operator === "=") {
        const value = evaluate(node.right, scope);
        bind(node.left, value, scope, false);
        return value;
      }
      const current = evaluate(node.left as Expression, scope);
      const operator = node.operator.slice(0, -1);
      const value =
        operator === "??" ? (current ?? evaluate(node.right, scope))
        : operator === "||" ? current || evaluate(node.right, scope)
        : operator === "&&" ? current && evaluate(node.right, scope)
        : binary(operator, current, evaluate(node.right, scope));
      bind(node.left, value, scope, false);
      return value;
    }
    case "UpdateExpression": {
      const before = Number(evaluate(node.argument, scope));
      const after = node.operator === "++" ? before + 1 : before - 1;
      bind(node.argument as Pattern, after, scope, false);
      return node.prefix ? after : before;
    }
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      if (node.async || node.generator) return reject("no async code");
      return closure(node, scope);
    case "ChainExpression":
      return evaluate(node.expression, scope);
    case "MemberExpression": {
      const object = evaluateChain(node.object, scope);
      if (object === SKIPPED || (node.optional && (object === null || object === undefined))) return SKIPPED;
      return readMember(object, memberKey(node, scope));
    }
    case "CallExpression": {
      if (node.callee.type === "MemberExpression") {
        const object = evaluateChain(node.callee.object, scope);
        if (object === SKIPPED || (node.callee.optional && (object === null || object === undefined))) return SKIPPED;
        const key = memberKey(node.callee, scope);
        if (node.optional && (readMember(object, key) ?? null) === null) return SKIPPED;
        return callMethod(object, key, argumentsOf(node.arguments, scope));
      }
      if (node.callee.type === "Identifier" && node.callee.name === "useState") return reject("useState belongs in a const");
      const callee = evaluateChain(node.callee, scope);
      if (callee === SKIPPED || (node.optional && (callee === null || callee === undefined))) return SKIPPED;
      if (typeof callee !== "function") return reject("not a function");
      return bounded((callee as (...args: unknown[]) => unknown)(...argumentsOf(node.arguments, scope)));
    }
    case "NewExpression": {
      const make = CONSTRUCTORS.get(evaluate(node.callee as Expression, scope));
      return make ? make(...argumentsOf(node.arguments, scope)) : reject("not a constructor");
    }
    default:
      if ((node.type as string) === "JSXElement" || (node.type as string) === "JSXFragment") return { ui: elementOf((node as Expression | JsxNode) as JsxNode), scope } satisfies UiValue;
      return reject(`unsupported ${node.type}`);
  }
}

function declare(node: Extract<AnyNode, { type: "VariableDeclaration" }>, scope: Scope) {
  for (const { id, init } of node.declarations) {
    const call = init?.type === "CallExpression" && init.callee.type === "Identifier" && init.callee.name === "useState" ? init : null;
    if (call && id.type === "ArrayPattern" && id.elements[0]?.type === "Identifier") {
      const first = call.arguments[0];
      bind(id, scope.run.host.state(id.elements[0].name, () => (first ? evaluate(first as Expression, scope) : undefined)), scope, true, true);
      continue;
    }
    bind(id, init ? evaluate(init, scope) : undefined, scope, true, node.kind === "const");
  }
}

function loop(scope: Scope, body: Statement): Flow | "stop" {
  scope.run.step();
  const flow = executeOne(body, scope);
  if (flow?.kind === "break") return "stop";
  return flow?.kind === "return" ? flow : null;
}

function executeOne(node: AnyNode, scope: Scope): Flow {
  scope.run.step();
  switch (node.type) {
    case "EmptyStatement":
    case "FunctionDeclaration":
      return null;
    case "ExpressionStatement":
      evaluate(node.expression, scope);
      return null;
    case "VariableDeclaration":
      declare(node, scope);
      return null;
    case "ReturnStatement":
      return { kind: "return", value: node.argument ? evaluate(node.argument, scope) : undefined };
    case "BlockStatement":
      return execute(node.body, new Scope(scope.run, scope));
    case "IfStatement":
      if (evaluate(node.test, scope)) return executeOne(node.consequent, scope);
      return node.alternate ? executeOne(node.alternate, scope) : null;
    case "BreakStatement":
      return { kind: "break" };
    case "ContinueStatement":
      return { kind: "continue" };
    case "WhileStatement":
      while (evaluate(node.test, scope)) {
        const flow = loop(scope, node.body);
        if (flow === "stop") break;
        if (flow) return flow;
      }
      return null;
    case "ForStatement": {
      let own = new Scope(scope.run, scope);
      if (node.init?.type === "VariableDeclaration") declare(node.init, own);
      else if (node.init) evaluate(node.init, own);
      while (!node.test || evaluate(node.test, own)) {
        const flow = loop(own, node.body);
        if (flow === "stop") break;
        if (flow) return flow;
        const next = new Scope(scope.run, scope);
        for (const [name, value] of own.vars) next.vars.set(name, value);
        own = next;
        if (node.update) evaluate(node.update, own);
      }
      return null;
    }
    case "ForOfStatement":
      for (const item of bounded(Array.from(evaluate(node.right, scope) as Iterable<unknown>))) {
        const own = new Scope(scope.run, scope);
        if (node.left.type === "VariableDeclaration") bind(node.left.declarations[0]!.id, item, own, true);
        else bind(node.left, item, own, false);
        const flow = loop(own, node.body);
        if (flow === "stop") break;
        if (flow) return flow;
      }
      return null;
    case "SwitchStatement": {
      const value = evaluate(node.discriminant, scope);
      const own = new Scope(scope.run, scope);
      const matched = node.cases.findIndex((one) => one.test && evaluate(one.test, own) === value);
      const first = matched >= 0 ? matched : node.cases.findIndex((one) => !one.test);
      if (first < 0) return null;
      const flow = execute(node.cases.slice(first).flatMap((one) => one.consequent), own);
      return flow?.kind === "break" ? null : flow;
    }
    default:
      return reject(`unsupported ${node.type}`);
  }
}

function execute(body: readonly AnyNode[], scope: Scope): Flow {
  for (const node of body) if (node.type === "FunctionDeclaration" && node.id) scope.vars.set(node.id.name, closure(node, scope));
  for (const node of body) {
    const flow = executeOne(node, scope);
    if (flow) return flow;
  }
  return null;
}

export function runScripts(scripts: readonly Program[], host: UiHost): Scope {
  const scope = new Scope(new Run(host));
  const draft = (text: unknown) => (host.draft ? host.draft(String(text)) : host.ask(String(text)));
  const cairn = Object.freeze({
    draft,
    send: (text: unknown) => host.send?.(String(text)),
    copy: (text: unknown) => host.copy?.(String(text)),
    openFile: (path: unknown, options?: unknown) =>
      host.openFile?.(String(path), normalizeLineRange(typeof options === "object" && options !== null ? (options as OpenFileOptions) : undefined)),
    openTask: (todoId: unknown) => host.openTask?.(String(todoId)),
    download: (filename: unknown, content: unknown) => host.download?.(String(filename), String(content)),
    toast: (message: unknown, tone?: unknown) =>
      host.toast?.(String(message), typeof tone === "string" ? (tone as ReplyToastTone) : undefined),
    openPreview: (target: unknown) => host.openPreview?.(String(target)),
  });
  scope.vars.set("ask", draft);
  scope.fixed.add("ask");
  scope.vars.set("cairn", cairn);
  scope.fixed.add("cairn");
  for (const script of scripts) {
    try {
      execute(script.body, scope);
    } catch (error) {
      if (!isExpected(error)) throw error;
    }
  }
  return scope;
}

const isExpected = (error: unknown) => error instanceof Error;

export function valueOf(node: Expression, scope: Scope): unknown {
  scope.run.steps = 0;
  try {
    return evaluate(node, scope);
  } catch (error) {
    if (!isExpected(error)) throw error;
    return undefined;
  }
}

export function callUi(handler: unknown, scope: Scope, ...args: unknown[]) {
  if (typeof handler !== "function") return;
  scope.run.steps = 0;
  try {
    (handler as AnyFunction)(...(args as never[]));
  } catch (error) {
    if (!isExpected(error)) throw error;
  }
}

interface JsxNode {
  type: string;
  name?: { name?: string; object?: unknown };
  value?: unknown;
  openingElement?: { name: { name: string }; attributes: JsxNode[] };
  children?: JsxNode[];
  expression?: Expression & { type: string };
  argument?: Expression;
}

const converted = new WeakMap<object, UiElement>();

function elementOf(node: JsxNode): UiElement {
  const known = converted.get(node);
  if (known) return known;
  const attrs = (node.openingElement?.attributes ?? []).flatMap((attr): UiAttr[] => {
    if (attr.type === "JSXSpreadAttribute") return [{ spread: attr.argument! }];
    const name = attr.name?.name ?? "";
    const value = attr.value as (JsxNode & { value?: string }) | null;
    if (value === null || value === undefined) return [{ name, value: true }];
    if (value.type === "JSXExpressionContainer") return [{ name, value: value.expression! }];
    return [{ name, value: String(value.value ?? "") }];
  });
  const children = (node.children ?? []).flatMap((child): UiNode[] => {
    if (child.type === "JSXText") return [{ type: "text", value: String(child.value ?? "") }];
    if (child.type === "JSXExpressionContainer") return (child.expression!.type as string) === "JSXEmptyExpression" ? [] : [{ type: "expr", ast: child.expression! }];
    if (child.type === "JSXElement" || child.type === "JSXFragment") return [elementOf(child)];
    return [];
  });
  const element: UiElement = { type: "element", name: node.openingElement?.name.name ?? "Fragment", attrs, children };
  converted.set(node, element);
  return element;
}

export const isUiValue = (value: unknown): value is UiValue => typeof value === "object" && value !== null && "ui" in value && "scope" in value;
