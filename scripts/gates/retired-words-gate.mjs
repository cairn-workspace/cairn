#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RETIRED_WORDS = [{ word: '执行机', use: '电脑 (the background program is Runner)' }];

const TEXT_FILE = /\.(?:[cm]?[jt]sx?|mdx?|astro|jsonl?|rs|html)$/;

const READ_BY_USERS = [
  'apps/nsh',
  'apps/server/src',
  'apps/daemon/src',
  'packages/shared/src',
  'site',
  'README.zh.md',
];

export function findRetiredWords(file, text) {
  return text
    .split('\n')
    .flatMap((line, index) =>
      RETIRED_WORDS.filter(({ word }) => line.includes(word)).map(
        ({ word, use }) => `${file}:${index + 1} says ${word}; write ${use}`,
      ),
    );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const files = execFileSync('git', ['ls-files', '-z', '--', ...READ_BY_USERS], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  })
    .split('\0')
    .filter((file) => file && existsSync(file) && TEXT_FILE.test(file));
  const found = files.flatMap((file) => findRetiredWords(file, readFileSync(file, 'utf8')));
  for (const line of found) console.error(line);
  if (found.length > 0) process.exit(1);
  console.log('retired-words-gate: ok');
}
