export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(messageText).join('\n');
  if (content === null || typeof content !== 'object') return '';
  const block = content as Record<string, unknown>;
  if (block.type === 'text' && typeof block.text === 'string') return block.text;
  if (block.kind === 'modelCall') return '';
  if (block.kind === 'toolcall' && block.call !== null && typeof block.call === 'object') {
    const call = block.call as Record<string, unknown>;
    return `[toolcall: ${typeof call.name === 'string' ? call.name : 'unknown'}${call.isError === true ? ' (error)' : ''}; payload omitted]`;
  }
  if (typeof block.type === 'string' && /tool/i.test(block.type)) {
    return `[${block.type}: ${typeof block.name === 'string' ? block.name : 'payload omitted'}]`;
  }
  return '[structured payload omitted]';
}
