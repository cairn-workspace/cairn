import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SynthesizedAudioChunk } from './cloud-tts.js';

export type SystemTtsEngine = 'macos-say' | 'windows-sapi' | 'espeak-ng' | 'espeak';

export interface SystemTtsSynthesizeInput {
  readonly text: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly signal?: AbortSignal;
}

export type SystemTtsSynthesizer = (
  input: SystemTtsSynthesizeInput,
) => Promise<SynthesizedAudioChunk>;

function defaultProbeCommand(cmd: string): boolean {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(checker, [cmd], { stdio: 'ignore', timeout: 1_000 });
    return true;
  } catch {
    return false;
  }
}

export function detectSystemTtsEngine(
  platform: NodeJS.Platform = process.platform,
  probeCommand: (cmd: string) => boolean = defaultProbeCommand,
): SystemTtsEngine | null {
  if (platform === 'darwin') return probeCommand('say') ? 'macos-say' : null;
  if (platform === 'win32') return probeCommand('powershell') ? 'windows-sapi' : null;
  if (platform === 'linux') {
    if (probeCommand('espeak-ng')) return 'espeak-ng';
    if (probeCommand('espeak')) return 'espeak';
  }
  return null;
}

function runExecFileBuffer(
  cmd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 15_000, signal },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
  });
}

const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const PREFERRED_MACOS_CJK_VOICES = ['Tingting', 'Meijia', 'Sinji'] as const;
const MACOS_VOICE_LINE_RE = /^(.+?)\s+([a-z]{2,3}_[A-Za-z]{2,4})\s+#/;

let cachedMacosVoicesOutput: string | null = null;

function defaultListMacosVoices(): string {
  if (cachedMacosVoicesOutput !== null) return cachedMacosVoicesOutput;
  try {
    cachedMacosVoicesOutput = execFileSync('say', ['-v', '?'], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    cachedMacosVoicesOutput = '';
  }
  return cachedMacosVoicesOutput;
}

export function selectMacosVoiceForText(
  text: string,
  installedVoicesOutput: string,
): string | undefined {
  if (!CJK_RE.test(text) || !installedVoicesOutput.trim()) return undefined;
  const installed: Array<{ name: string; locale: string }> = [];
  for (const rawLine of installedVoicesOutput.split(/\r?\n/)) {
    const match = MACOS_VOICE_LINE_RE.exec(rawLine.trim());
    if (match?.[1] && match[2]) {
      installed.push({ name: match[1].trim(), locale: match[2] });
    }
  }
  for (const preferred of PREFERRED_MACOS_CJK_VOICES) {
    const hit = installed.find(
      (v) => v.name.toLowerCase() === preferred.toLowerCase() && v.locale.startsWith('zh_'),
    );
    if (hit) return hit.name;
  }
  for (const locale of ['zh_CN', 'zh_TW', 'zh_HK']) {
    const hit = installed.find((v) => v.locale === locale);
    if (hit) return hit.name;
  }
  return undefined;
}

export interface CreateSystemTtsOptions {
  readonly listVoices?: () => string;
}

export function createSystemTtsSynthesizer(
  engine: SystemTtsEngine | null = detectSystemTtsEngine(),
  options?: CreateSystemTtsOptions,
): SystemTtsSynthesizer | null {
  if (engine === null) return null;
  const listVoices = options?.listVoices ?? defaultListMacosVoices;
  return async (input: SystemTtsSynthesizeInput): Promise<SynthesizedAudioChunk> => {
    if (engine === 'espeak-ng' || engine === 'espeak') {
      const args: string[] = ['--stdout'];
      if (input.voice) args.push('-v', input.voice);
      if (input.speed !== undefined) {
        args.push('-s', String(Math.max(80, Math.min(350, Math.round(175 * input.speed)))));
      }
      args.push(input.text);
      const audio = await runExecFileBuffer(engine, args, input.signal);
      return { audio, mimeType: 'audio/wav', modelId: engine };
    }
    const outPath = join(tmpdir(), `cairn-tts-${randomUUID()}.wav`);
    try {
      if (engine === 'macos-say') {
        const args: string[] = ['-o', outPath, '--file-format=WAVE', '--data-format=LEI16@22050'];
        const chosenVoice = input.voice ?? selectMacosVoiceForText(input.text, listVoices());
        if (chosenVoice) args.push('-v', chosenVoice);
        if (input.speed !== undefined) {
          args.push('-r', String(Math.max(90, Math.min(360, Math.round(180 * input.speed)))));
        }
        args.push(input.text);
        await runExecFileBuffer('say', args, input.signal);
      } else {
        const rate =
          input.speed !== undefined
            ? Math.max(-10, Math.min(10, Math.round((input.speed - 1) * 5)))
            : 0;
        const script = [
          'Add-Type -AssemblyName System.Speech;',
          '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
          `$s.Rate = ${rate};`,
          '$s.SetOutputToWaveFile($env:CAIRN_TTS_OUT);',
          '$s.Speak($env:CAIRN_TTS_TEXT);',
          '$s.Dispose();',
        ].join(' ');
        await new Promise<void>((resolve, reject) => {
          execFile(
            'powershell',
            ['-NoProfile', '-NonInteractive', '-Command', script],
            {
              timeout: 15_000,
              signal: input.signal,
              env: { ...process.env, CAIRN_TTS_OUT: outPath, CAIRN_TTS_TEXT: input.text },
            },
            (err) => (err ? reject(err) : resolve()),
          );
        });
      }
      return { audio: readFileSync(outPath), mimeType: 'audio/wav', modelId: engine };
    } finally {
      rmSync(outPath, { force: true });
    }
  };
}
