#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const VERSION = 'v0.10.0';
const ARCHIVE = 'nsh-linux-x86_64.tar.gz';
const SHA256 = 'e3cf02629ba3efc781f76a60a29b7a85d89c5fba700dc868f346136f987e7f01';

const { values } = parseArgs({ options: { dest: { type: 'string' } } });
if (!values.dest) throw new Error('usage: install-nsh.mjs --dest <dir>');
if (process.platform !== 'linux' || process.arch !== 'x64') {
  throw new Error(
    `install-nsh.mjs pins the Linux x64 build, not ${process.platform} ${process.arch}`,
  );
}

const url = `https://github.com/longbridge/nsh/releases/download/${VERSION}/${ARCHIVE}`;
const response = await fetch(url);
if (!response.ok) throw new Error(`${url} answered ${response.status}`);
const archive = Buffer.from(await response.arrayBuffer());
const digest = createHash('sha256').update(archive).digest('hex');
if (digest !== SHA256) throw new Error(`${ARCHIVE} has sha256 ${digest}, expected ${SHA256}`);

const dest = resolve(values.dest);
mkdirSync(dest, { recursive: true });
const file = join(dest, ARCHIVE);
writeFileSync(file, archive);
execFileSync('tar', ['-xzf', file, '-C', dest], { stdio: ['ignore', 'inherit', 'inherit'] });
process.stdout.write(`${join(dest, 'nsh', 'bin')}\n`);
