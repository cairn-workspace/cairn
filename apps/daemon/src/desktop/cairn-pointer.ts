import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CAIRN_POINTER_THEME_BASE64, CAIRN_POINTER_THEME_ID } from './cairn-pointer-theme.js';

const INSTALL_TIMEOUT_MS = 10_000;
const THEME_TOOL = 'set_agent_cursor_theme';
const LOOK: ReadonlyArray<readonly [tool: string, settings: Record<string, unknown>]> = [
  [
    'set_agent_cursor_motion',
    {
      effects: { ripple: 'on', squish: 'on' },
      timing: 'fixed',
      glide_duration_ms: 240,
      dwell_after_click_ms: 0,
    },
  ],
  ['set_agent_cursor_badge', { show_session_label: false }],
];

interface PointerDriver {
  readonly binary: string;
  readonly env: NodeJS.ProcessEnv;
  readonly hasTool: (name: string) => boolean;
  readonly call: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}

async function installTheme(driver: PointerDriver): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'cairn-pointer-'));
  try {
    const path = join(dir, `${CAIRN_POINTER_THEME_ID}.cua-theme`);
    await writeFile(path, Buffer.from(CAIRN_POINTER_THEME_BASE64, 'base64'));
    await promisify(execFile)(driver.binary, ['cursor-theme', 'install', path], {
      env: driver.env,
      timeout: INSTALL_TIMEOUT_MS,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export class CairnPointer {
  private installed: Promise<boolean> | null = null;
  private readonly dressed = new Map<string, Promise<void>>();

  constructor(private readonly driver: PointerDriver) {}

  dress(session: string): Promise<void> {
    if (!this.driver.hasTool(THEME_TOOL)) return Promise.resolve();
    let ready = this.dressed.get(session);
    if (ready === undefined) {
      ready = this.apply(session);
      this.dressed.set(session, ready);
    }
    return ready;
  }

  ended(session: string): void {
    this.dressed.delete(session);
  }

  private async apply(session: string): Promise<void> {
    this.installed ??= installTheme(this.driver).then(
      () => true,
      () => false,
    );
    if (!(await this.installed)) return;
    await this.driver
      .call(THEME_TOOL, { session, theme_id: CAIRN_POINTER_THEME_ID })
      .catch(() => {});
    for (const [tool, settings] of LOOK)
      if (this.driver.hasTool(tool))
        await this.driver.call(tool, { session, ...settings }).catch(() => {});
  }
}
