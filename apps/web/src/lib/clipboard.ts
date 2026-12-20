function asyncClipboard(): Clipboard | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.clipboard;
}

function copyThroughCopyEvent(text: string): boolean {
  if (typeof document === 'undefined') return false;
  let filled = false;
  const fill = (event: ClipboardEvent) => {
    if (event.clipboardData === null) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    event.stopImmediatePropagation();
    filled = true;
  };
  document.addEventListener('copy', fill, true);
  const accepted = document.execCommand('copy');
  document.removeEventListener('copy', fill, true);
  return accepted && filled;
}

/**
 * The copy command only runs when the frame has something selected, and a plain
 * `execCommand('copy')` with an empty selection can refuse without ever firing the
 * copy event. This last rung hands the browser a real selection: an off-screen
 * textarea holding the text, removed again right after the command.
 */
function copyThroughSelection(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false;
  const host = document.body ?? document.documentElement;
  if (host === null || host === undefined) return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '-9999px';
  area.style.opacity = '0';
  const active = document.activeElement as { focus?: () => void } | null | undefined;
  host.appendChild(area);
  let accepted = false;
  try {
    area.select();
    accepted = document.execCommand('copy');
  } finally {
    host.removeChild(area);
    if (active !== null && active !== undefined && typeof active.focus === 'function')
      active.focus();
  }
  return accepted;
}

/**
 * Copying is one chain, not one API: the async clipboard when the origin has it, and
 * the two legacy commands whenever it is missing or this particular write is refused
 * (an unfocused window, a denied permission, a plain-http origin). A refused write
 * used to end the attempt, so a copy the legacy commands would have made was reported
 * as a failure.
 */
function copyThroughLegacyCommands(text: string): boolean {
  return copyThroughCopyEvent(text) || copyThroughSelection(text);
}

export function writeClipboard(text: string): Promise<boolean> {
  const clipboard = asyncClipboard();
  if (clipboard === undefined) return Promise.resolve(copyThroughLegacyCommands(text));
  return clipboard.writeText(text).then(
    () => true,
    () => copyThroughLegacyCommands(text),
  );
}

export async function readClipboard(): Promise<string> {
  const clipboard = asyncClipboard();
  if (clipboard === undefined || typeof clipboard.readText !== 'function') return '';
  try {
    return await clipboard.readText();
  } catch (err) {
    console.warn('[clipboard] readText failed', err);
    return '';
  }
}

export function copyTextWithFeedback(
  text: string,
  onCopied: () => void,
  onError: (error: unknown) => void,
): void {
  const clipboard = asyncClipboard();
  if (clipboard === undefined) {
    if (copyThroughLegacyCommands(text)) onCopied();
    else onError(null);
    return;
  }
  void clipboard.writeText(text).then(onCopied, (error: unknown) => {
    if (copyThroughLegacyCommands(text)) onCopied();
    else onError(error);
  });
}

export function copyPngWithFeedback(
  png: () => Promise<Blob>,
  onCopied: () => void,
  onError: (error: unknown) => void,
): void {
  const clipboard = asyncClipboard();
  if (clipboard === undefined || typeof ClipboardItem === 'undefined') {
    onError(null);
    return;
  }
  void clipboard.write([new ClipboardItem({ 'image/png': png() })]).then(onCopied, onError);
}
