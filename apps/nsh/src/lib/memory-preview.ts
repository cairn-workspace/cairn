const plain = (line: string) =>
  line
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .trim();

export function memoryPreview(text: string, title: string): string {
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, "");
  const lines = body.split("\n").map(plain).filter(Boolean);
  const first = lines.find((line) => line !== title.trim()) ?? "";
  return first.startsWith(title.trim()) ? first.slice(title.trim().length).replace(/^[\s。，,.:：;；—-]+/, "") : first;
}
