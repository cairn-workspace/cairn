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

export function createSystemTtsSynthesizer(
  engine: SystemTtsEngine | null = detectSystemTtsEngine(),
): SystemTtsSynthesizer | null {
  if (engine === null) return null;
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
        if (input.voice) args.push('-v', input.voice);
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
