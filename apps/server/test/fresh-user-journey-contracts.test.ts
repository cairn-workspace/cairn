import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function readJourney(name: string): string {
  return readFileSync(resolve(REPO_ROOT, 'scripts/journeys', name), 'utf8');
}

describe('fresh-user packaged browser journey contracts (s164)', () => {
  it('does not pass removed hosted repoKind when creating fresh projects', () => {
    expect(readJourney('providers-and-routing.mjs')).not.toContain("repoKind: 'hosted'");
    expect(readJourney('projects-and-settings.mjs')).not.toContain("repoKind: 'hosted'");
  });

  it('finds the conversation model on the composer pill, not in the Advanced drawer tab', () => {
    for (const file of ['coordinator-chat.mjs', 'conversation-model.mjs']) {
      const src = readJourney(file);
      expect(src).not.toContain('drawer-tab-advanced');
      expect(src).toContain("window.getByTestId('composer-model-pill')");
    }
  });

  it('saves ProjectInstructionsField via the explicit confirm save button', () => {
    const src = readJourney('projects-and-settings.mjs');
    expect(src).not.toContain('instructionsInput.blur()');
    expect(src).toContain("window.getByTestId('project-instructions-save').click()");
  });
});
