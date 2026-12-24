#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function normalizeNotes(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
}

export function assertReleaseNotesMatch({ manifestNotes, releaseBody, tag = 'unknown' }) {
  const normalizedManifest = normalizeNotes(manifestNotes);
  if (!normalizedManifest) {
    throw new Error(`Published latest.json for ${tag} has empty or missing notes`);
  }
  const normalizedRelease = normalizeNotes(releaseBody);
  if (!normalizedRelease) {
    throw new Error(`GitHub Release body for ${tag} is empty or missing`);
  }
  if (normalizedManifest !== normalizedRelease) {
    throw new Error(
      `Published latest.json notes mismatch GitHub Release body for ${tag} (manifest=${normalizedManifest.length} chars, release=${normalizedRelease.length} chars)`,
    );
  }
  return {
    ok: true,
    tag,
    notesLength: normalizedManifest.length,
  };
}

function parseArgs(argv) {
  const args = {
    repo: process.env.GITHUB_REPOSITORY || 'cairn-workspace/cairn',
    tag: '',
    manifest: '',
    bodyFile: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const val = argv[i + 1];
    if (val === undefined) continue;
    if (key === '--repo') args.repo = val;
    else if (key === '--tag') args.tag = val;
    else if (key === '--manifest') args.manifest = val;
    else if (key === '--body-file') args.bodyFile = val;
    else continue;
    i++;
  }
  if (!args.tag && !args.manifest) {
    throw new Error(
      'Usage: verify-release-notes-smoke.mjs --repo <owner/repo> --tag <release-tag> [--manifest <latest.json>] [--body-file <notes.md>]',
    );
  }
  return args;
}

function readPublishedManifest(args) {
  if (args.manifest) {
    return JSON.parse(readFileSync(args.manifest, 'utf8'));
  }
  const raw = execFileSync(
    'gh',
    [
      'release',
      'download',
      args.tag,
      '--repo',
      args.repo,
      '--pattern',
      'latest.json',
      '--output',
      '-',
    ],
    { encoding: 'utf8' },
  );
  return JSON.parse(raw);
}

function readReleaseBody(args) {
  if (args.bodyFile) {
    return readFileSync(args.bodyFile, 'utf8');
  }
  return execFileSync(
    'gh',
    ['release', 'view', args.tag, '--repo', args.repo, '--json', 'body', '--jq', '.body'],
    { encoding: 'utf8' },
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const manifest = readPublishedManifest(args);
  const releaseBody = readReleaseBody(args);
  const result = assertReleaseNotesMatch({
    manifestNotes: manifest?.notes,
    releaseBody,
    tag: args.tag || args.manifest,
  });
  console.log(JSON.stringify(result));
}
