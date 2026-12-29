import { basename } from 'node:path';
import {
  count,
  type OutsideUsageScan,
  parsed,
  piSessionDirs,
  recentFiles,
  record,
  scanAppendableFile,
  text,
} from './outside-usage-files.js';
import type { OutsideUsageCache } from './parse-cache.js';

const finiteMs = (value: unknown): number => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string' && value.trim() !== '') return Date.parse(value) || 0;
  return 0;
};

/**
 * Pi CLI session JSONL files under ~/.pi/agent/sessions are append-only trees: header
 * line carries session id and cwd, assistant messages carry message.usage with
 * disjoint input/output/cacheRead/cacheWrite (reasoning is a subset of output),
 * and non-message usage/compaction entries carry top-level usage for real model
 * calls. Dedupe keys include sessionId so short entry ids cannot cross sessions.
 */
export async function scanPiOutsideUsage(
  scan: OutsideUsageScan,
  cache: OutsideUsageCache,
  fail: (error: unknown) => void,
): Promise<void> {
  const files = (
    await Promise.all(
      piSessionDirs(scan.userHome).map((dir) => recentFiles(dir, '.jsonl', scan.since)),
    )
  ).flat();
  for (const file of files) {
    try {
      const fallbackSession = basename(file).replace(/\.jsonl$/, '');
      await scanAppendableFile('pi', file, cache, () => {
        let sessionId = fallbackSession;
        let folder = '';
        return {
          line: (raw: string) => {
            if (!raw.includes('"session"') && !raw.includes('"usage"')) return;
            const row = parsed(raw);
            if (row === null) return;
            if (row.type === 'session') {
              const sid = text(row.id);
              if (sid !== '') sessionId = sid;
              if (text(row.cwd) !== '') folder = text(row.cwd);
              return;
            }
            const isMessage = row.type === 'message';
            if (!isMessage && row.type !== 'usage' && row.type !== 'compaction') return;
            const msg = isMessage ? record(row.message) : row;
            const u = record(msg.usage);
            if (
              u.input === undefined &&
              u.output === undefined &&
              u.cacheRead === undefined &&
              u.cacheWrite === undefined
            )
              return;
            const input = count(u.input);
            const output = count(u.output);
            const cacheRead = count(u.cacheRead);
            const cacheWrite = count(u.cacheWrite);
            if (input + output + cacheRead + cacheWrite === 0) return;
            const at = finiteMs(row.timestamp) || finiteMs(msg.timestamp);
            if (at <= 0) return;
            const entryId = text(row.id);
            const dedupeKey =
              entryId !== ''
                ? `${sessionId}:${entryId}`
                : `${sessionId}:${at}:${input}:${output}:${cacheRead}:${cacheWrite}`;
            const thinking = count(u.reasoning);
            const cost = Number(record(u.cost).total);
            cache.putRecord({
              tool: 'pi',
              dedupeKey,
              file,
              at,
              model: text(msg.model) || 'pi',
              folder: folder || text(row.cwd),
              provider: text(msg.provider) || 'pi',
              sessionId,
              input,
              output,
              cacheRead,
              cacheWrite,
              ...(thinking > 0 ? { thinking } : {}),
              ...(Number.isFinite(cost) && cost > 0 ? { costUsd: cost } : {}),
            });
          },
          finish: () => ({ mode: '', lastTotal: 0 }),
        };
      });
    } catch (error) {
      fail(error);
    }
  }
}
