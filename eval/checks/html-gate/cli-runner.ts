import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO_ROOT } from '../../cli/index.js';
import { runHtmlVerificationSuite } from './verify-html.js';

async function run() {
  const args = process.argv.slice(2);
  let filePath: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--file' && args[i + 1]) {
      filePath = args[i + 1];
      i += 1;
    }
  }
  const html = filePath ? readFileSync(resolve(filePath), 'utf8') : undefined;
  const result = await runHtmlVerificationSuite({
    ...(filePath !== undefined ? { filePath } : {}),
    ...(html !== undefined ? { html } : {}),
    repoRoot: REPO_ROOT,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
