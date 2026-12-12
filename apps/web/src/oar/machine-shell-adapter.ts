import type { OarTerminalAdapterLoader } from './inspector-shell-panel.js';

function token(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value === '' ? undefined : value;
}

export interface MachineShellAdapterOptions {
  /** Optional sink receiving user terminal keystrokes (including CJK IME and Ctrl+C `\x03`). */
  onData?: (data: string) => void;
  /** Optional callback invoked when Cmd+K clears the terminal buffer. */
  onClear?: () => void;
}

/**
 * An `@xterm/xterm` terminal renderer for one machine surface. Every machine
 * gets its own Terminal + FitAddon instance and disposes it when its drawer
 * collapses or its tab unmounts. Supports CJK IME composition, Ctrl+C
 * (`\x03` interrupt when nothing is selected, clipboard copy when selected),
 * and Cmd+K buffer clear.
 */
export function createMachineShellAdapter(
  banner: string,
  options: MachineShellAdapterOptions = {},
): OarTerminalAdapterLoader {
  return async () => {
    const [{ Terminal }, { FitAddon }] = await Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
      import('@xterm/xterm/css/xterm.css'),
    ]);

    let terminal: InstanceType<typeof Terminal> | undefined;
    let fitAddon: InstanceType<typeof FitAddon> | undefined;
    let resizeObserver: ResizeObserver | undefined;
    let dataDisposable: { dispose: () => void } | undefined;

    return {
      mount(container) {
        const foreground = token('--foreground');
        const background = token('--card');
        const cursor = token('--accent');
        const theme =
          foreground !== undefined && background !== undefined
            ? { foreground, background, ...(cursor === undefined ? {} : { cursor }) }
            : undefined;
        const fontFamily = token('--font-mono');
        terminal = new Terminal({
          cols: 80,
          rows: 12,
          fontSize: 13,
          convertEol: true,
          ...(fontFamily === undefined ? {} : { fontFamily }),
          ...(theme === undefined ? {} : { theme }),
        });
        fitAddon = new FitAddon();
        terminal.loadAddon(fitAddon);
        terminal.attachCustomKeyEventHandler((event) => {
          if (event.type !== 'keydown') return true;
          // Cmd+K clears the terminal scrollback and viewport without bubbling to the global palette.
          if (event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'k') {
            event.preventDefault();
            event.stopPropagation();
            terminal?.clear();
            options.onClear?.();
            return false;
          }
          // Ctrl+C copies when a selection exists; otherwise let xterm emit \x03 (SIGINT).
          if (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'c') {
            if (terminal?.hasSelection() === true) {
              return false;
            }
            return true;
          }
          return true;
        });
        if (options.onData !== undefined) {
          const sink = options.onData;
          dataDisposable = terminal.onData((data) => sink(data));
        }
        terminal.open(container);
        fitAddon.fit();
        terminal.writeln(banner);

        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => {
            fitAddon?.fit();
          });
          resizeObserver.observe(container);
        }
      },
      dispose() {
        dataDisposable?.dispose();
        dataDisposable = undefined;
        resizeObserver?.disconnect();
        resizeObserver = undefined;
        fitAddon?.dispose();
        fitAddon = undefined;
        terminal?.dispose();
        terminal = undefined;
      },
    };
  };
}
