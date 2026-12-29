import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../../apps/nsh/src');
const FILE_COMPONENTS = new Set([
  'features/conversation/MessageAttachments.tsx',
  'features/conversation/WorkTrace.tsx',
]);
const OPENS_FILE = /\bopen(?:Artifact|Attachment)\s*\(/;

const drawsOwnFile = (path, source) => !FILE_COMPONENTS.has(path) && OPENS_FILE.test(source);

test('files are shown only by the components of MessageAttachments', () => {
  const own = readdirSync(SRC, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.tsx'))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => drawsOwnFile(relative(SRC, path), readFileSync(path, 'utf8')))
    .map((path) => relative(SRC, path));
  assert.deepEqual(
    own,
    [],
    'Show a file with ReplyFile, PageCard or OutputCard from MessageAttachments.tsx',
  );
});

test('a component that opens a file on its own is refused', () => {
  assert.equal(
    drawsOwnFile(
      'features/conversation/ConversationMessageParts.tsx',
      'onPress={() => void openArtifact(art())}',
    ),
    true,
  );
});
