const CHINESE = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;

export function phrase(parts: TemplateStringsArray, ...names: readonly (string | number)[]): string {
  return parts.reduce((text, part, i) => {
    const name = String(names[i - 1]);
    const before = text.endsWith(" ") && CHINESE.test(name.slice(0, 1)) ? text.slice(0, -1) : text;
    const after = part.startsWith(" ") && CHINESE.test(name.slice(-1)) ? part.slice(1) : part;
    return before + name + after;
  });
}

export function fillName(text: string, name: string, value: string): string {
  return text.replace(new RegExp(` ?\\{${name}\\} ?`, "g"), (slot) => {
    const before = slot.startsWith(" ") && !CHINESE.test(value.slice(0, 1)) ? " " : "";
    const after = slot.endsWith(" ") && !CHINESE.test(value.slice(-1)) ? " " : "";
    return before + value + after;
  });
}
