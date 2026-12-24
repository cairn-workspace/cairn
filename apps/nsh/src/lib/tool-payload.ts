const MCP_ENVELOPE_KEYS = new Set(["content", "isError", "structuredContent", "_meta"]);
const MAX_FORMAT_BYTES = 100_000;
const MAX_UNWRAP_DEPTH = 2;

function asRecord(x: unknown): Record<string, unknown> {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
}

const isDiffBlock = (x: unknown) => asRecord(asRecord(x).value ?? x).type === "diff";

export function displayRaw(x: unknown): string {
  if (x == null) return "";
  if (typeof x === "string") return x;
  if (Array.isArray(x) && x.some(isDiffBlock)) return displayRaw(x.filter((v) => !isDiffBlock(v)));
  if (Array.isArray(x) && !x.length) return "";
  if (Array.isArray(x) && x.every((v) => typeof asRecord(v).text === "string"))
    return x.map((v) => String(asRecord(v).text)).join("\n");
  return JSON.stringify(x, null, 2) ?? "";
}

function unwrapMcpTextEnvelope(text: string): string {
  let current = text;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth += 1) {
    const trimmed = current.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}") || trimmed.length > MAX_FORMAT_BYTES) break;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      break;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) break;
    const rec = parsed as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 0 || keys.some((k) => !MCP_ENVELOPE_KEYS.has(k))) break;
    const content = rec.content;
    if (!Array.isArray(content) || content.length === 0) break;
    const texts: string[] = [];
    let allText = true;
    for (const block of content) {
      const b = asRecord(block);
      const inner = b.content && typeof b.content === "object" ? asRecord(b.content) : b;
      if (inner.type === "text" && typeof inner.text === "string") texts.push(inner.text);
      else {
        allText = false;
        break;
      }
    }
    if (!allText) break;
    current = texts.join("\n");
  }
  return current;
}

function prettyJsonIfStructured(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_FORMAT_BYTES) return text;
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return text;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object") return JSON.stringify(parsed, null, 2);
  } catch {
    return text;
  }
  return text;
}

export function formatToolOutput(raw: unknown, opts?: { preserveRawText?: boolean }): string {
  const text = displayRaw(raw);
  if (opts?.preserveRawText || text.length === 0) return text;
  return prettyJsonIfStructured(unwrapMcpTextEnvelope(text));
}
