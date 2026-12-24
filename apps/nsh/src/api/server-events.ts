function parseSseBlock(block: string): { event: string; data: unknown } | null {
  let event = "message";
  const lines: string[] = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trimEnd();
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) lines.push(line.slice(5).trim());
  }
  if (lines.length === 0) return null;
  try {
    return { event, data: JSON.parse(lines.join("\n")) as unknown };
  } catch {
    return null;
  }
}

export async function readServerEvents(
  res: Response,
  onEvent: (event: string, data: unknown) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let splitAt = buffer.indexOf("\n\n");
      while (splitAt !== -1) {
        const parsed = parseSseBlock(buffer.slice(0, splitAt));
        buffer = buffer.slice(splitAt + 2);
        if (parsed) onEvent(parsed.event, parsed.data);
        splitAt = buffer.indexOf("\n\n");
      }
    }
  } catch {
  } finally {
    await reader.cancel().catch(() => {});
  }
}
