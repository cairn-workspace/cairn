import { expect, test } from "nsh/test";
import { callUi, isUiValue, runScripts, type UiHost, valueOf } from "../src/lib/reply-ui/evaluate";
import { readReply } from "../src/lib/message-attachments";
import { readUiBlock, splitUi, type UiElement } from "../src/lib/reply-ui/parse";

const cells = () => {
  const values = new Map<string, unknown>();
  const asked: string[] = [];
  const host: UiHost = {
    state(name, initial) {
      if (!values.has(name)) values.set(name, initial());
      return [values.get(name), (next) => values.set(name, typeof next === "function" ? next(values.get(name)) : next)];
    },
    ask: (text) => asked.push(text),
  };
  return { host, values, asked };
};

const scriptOf = (code: string) => {
  const node = readUiBlock(`<script>${code}</script>`, 0).node;
  return node?.type === "script" ? node.ast : null;
};

const run = (code: string, expression: string) => {
  const scope = runScripts([scriptOf(code)!], cells().host);
  const node = readUiBlock(`<Text>{${expression}}</Text>`, 0).node as UiElement;
  const child = node.children[0]!;
  return child.type === "expr" ? valueOf(child.ast, scope) : undefined;
};

const shape = (node: UiElement | null): unknown =>
  node && [node.name, ...node.children.map((child) => (child.type === "element" ? shape(child) : child.type === "text" ? child.value.trim() : child.type))];

test("a reply without components stays as it is", () => {
  const plain = "# 标题\n\n用 `<Card>` 可以…\n\n```tsx\n<Card>\n</Card>\n```\n\n<details>x</details>";
  expect(splitUi(plain)).toEqual([{ text: plain }]);
});

test("a component block stands between the words around it", () => {
  const pieces = splitUi("前\n\n<Card>\n  <Title>一</Title>\n</Card>\n\n后");
  expect(pieces.map((piece) => ("text" in piece ? piece.text.trim() : piece.block.closed))).toEqual(["前", true, "后"]);
});

test("every cut of a growing block gives a whole tree, and never shows half a tag", () => {
  const source = `<Card title="a > b">\n  <Title>预算 {1 + 1}</Title>\n  <Slider value={n} onChange={(v) => setN(v)} />\n  <Text>1 < 2，it's</Text>\n</Card>`;
  const seen: string[] = [];
  for (let end = 1; end <= source.length; end += 1) {
    const { node } = readUiBlock(source.slice(0, end), 0);
    const now = JSON.stringify(node && node.type === "element" ? shape(node) : null);
    expect(/<\/|<S|onChange|\{/.test(now)).toBe(false);
    if (now !== seen.at(-1)) seen.push(now);
  }
  expect(seen[0]).toBe("null");
  expect(seen[1]).toBe('["Card"]');
  expect(seen.at(-1)).toBe(`["Card","",["Title","预算","expr"],"",["Slider"],"",["Text","1 < 2，it's"],""]`);
});

test("a control appears as soon as its own tag is written", () => {
  const { node, closed } = readUiBlock("<Card>\n<Slider value={n} />\n<Text>还在", 0);
  expect(closed).toBe(false);
  expect(shape(node as UiElement)).toEqual(["Card", "", ["Slider"], "", ["Text", "还在"]]);
});

test("the script reads as ordinary JavaScript", () => {
  const code = `
    const rows = [{ name: "面粉", grams: 225 }, { name: "水", grams: 135 }];
    const [n, setN] = useState(7);
    const scale = (g) => Math.round(g * n / 3);
    function total() { let sum = 0; for (const { grams } of rows) sum += scale(grams); return sum; }
    let label = "";
    for (let i = 0; i < 3; i++) { if (i === 1) continue; label += i; }
  `;
  expect(run(code, "total()")).toBe(840);
  expect(run(code, "rows.map((r) => `${r.name} ${scale(r.grams)}`).join('、')")).toBe("面粉 525、水 315");
  expect(run(code, "label")).toBe("02");
  expect(run(code, "rows[5]?.name ?? '无'")).toBe("无");
  expect(run("", "(1234567.5).toLocaleString()")).toBe("1,234,567.5");
  expect(run("", "(12.5).toLocaleString('zh', { style: 'currency', currency: 'CNY' })")).toBe("¥12.50");
});

test("components inside an expression carry the values around them", () => {
  const value = run("", "[1, 2].map((i) => <Text>{i}</Text>)") as unknown[];
  expect(value.map(isUiValue)).toEqual([true, true]);
  const second = value[1] as { ui: UiElement; scope: Parameters<typeof valueOf>[1] };
  const child = second.ui.children[0]!;
  expect(child.type === "expr" && valueOf(child.ast, second.scope)).toBe(2);
});

test("a press changes the state, and ask hands text to the composer", () => {
  const { host, values, asked } = cells();
  const scope = runScripts([scriptOf("const [n, setN] = useState(10); const add = () => setN((v) => v + 1); const more = () => ask('继续');")!], host);
  callUi(scope.vars.get("add"), scope);
  callUi(scope.vars.get("more"), scope);
  expect(values.get("n")).toBe(11);
  expect(asked).toEqual(["继续"]);
});

test("code of a reply reaches nothing outside itself", () => {
  for (const escape of [
    "fetch('https://a.test')",
    "globalThis",
    "process",
    "[].constructor.constructor('return 1')()",
    "[]['const' + 'ructor']",
    "({}).__proto__",
    "(() => 1).constructor",
    "'a'.repeat(1e9)",
    "Array(1e9)",
    "/(a+)+$/.test('aaaa')",
    "Object.getPrototypeOf",
  ]) expect(run("", escape)).toBe(undefined);
  expect(run("Math.max = () => 5", "Math.max(1, 2)")).toBe(2);
  expect(run("let x = 'a'; while (true) x += x;", "1")).toBe(1);
  expect(run("while (true) {}", "2")).toBe(2);
  expect(run("const f = () => f(); f();", "3")).toBe(3);
});

test("a growing reply says when the reader is waiting for something that does not show yet", () => {
  const source = "先看图：\n\n<script>\nconst [n, setN] = useState(3);\n</script>\n<Card>\n<Text>{n}</Text>\n</Card>\n\n完。";
  const waiting = (until: string) => readReply(source.slice(0, source.indexOf(until) + until.length)).waiting;
  expect(waiting("先看图：")).toBe(false);
  expect(waiting("<script>")).toBe(true);
  expect(waiting("useState(3)")).toBe(true);
  expect(waiting("</script>")).toBe(true);
  expect(waiting("<Card>")).toBe(true);
  expect(readReply(source.slice(0, source.indexOf("<Card>") + 6)).parts.some((part) => part.kind === "ui")).toBe(false);
  expect(waiting("{n}")).toBe(true);
  expect(waiting("</Card>")).toBe(false);
  expect(waiting("完。")).toBe(false);
});

test("a script is read as one however its tag is written", () => {
  const code = "const [n, setN] = useState(3);";
  const alone = readReply(`<SCRIPT>${code}</Script >\n<Card>\n<Text>{n}</Text>\n</Card>`);
  expect(alone.scripts.length).toBe(1);
  expect(alone.parts.map((part) => part.kind)).toEqual(["ui"]);
  const inside = readReply(`<Card>\n<SCRIPT>${code}</SCRIPT>\n<Text>{n}</Text>\n</Card>`);
  expect(inside.scripts.length).toBe(1);
});

test("unary operators coerce numbers, strings, booleans, null, and undefined without type escapes", () => {
  expect(run("", "-5")).toBe(-5);
  expect(run("", "-'42'")).toBe(-42);
  expect(run("", "+'3.5'")).toBe(3.5);
  expect(run("", "+true")).toBe(1);
  expect(run("", "+null")).toBe(0);
  expect(run("", "!0")).toBe(true);
  expect(run("", "!'ok'")).toBe(false);
  expect(run("", "~5")).toBe(-6);
  expect(run("", "~'5'")).toBe(-6);
  expect(run("", "typeof 42")).toBe("number");
  expect(run("", "typeof missingIdent")).toBe("undefined");
  expect(run("", "void 123")).toBe(undefined);
});
