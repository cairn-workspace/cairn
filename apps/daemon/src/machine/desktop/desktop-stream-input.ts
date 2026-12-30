import { spawn } from 'node:child_process';
import { displayOf } from './desktop-stream-types.js';

export async function writeSystemClipboard(
  text: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly display?: string;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform === 'darwin') {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/pbcopy', [], {
        env: { ...env, LANG: env.LANG ?? 'en_US.UTF-8', LC_ALL: env.LC_ALL ?? 'en_US.UTF-8' },
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`pbcopy exited ${code ?? 'unknown'}`)),
      );
      child.stdin.end(text, 'utf8');
    });
    return;
  }
  if (platform === 'linux') {
    const display = displayOf(
      env,
      options.display !== undefined ? { display: options.display } : {},
    );
    const childEnv = display !== undefined ? { ...env, DISPLAY: display } : env;
    const candidates: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['xsel', ['-b', '-i']],
      ['xclip', ['-selection', 'clipboard', '-i']],
    ];
    for (const [cmd, args] of candidates) {
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(cmd, [...args], {
            env: childEnv,
            stdio: ['pipe', 'ignore', 'ignore'],
          });
          child.once('error', reject);
          child.once('exit', (code) =>
            code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code ?? 'unknown'}`)),
          );
          child.stdin.end(text, 'utf8');
        });
        return;
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
        if (code !== 'ENOENT') {
          console.warn('[desktop-stream-input] clipboard write helper failed', {
            cmd,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }
}
