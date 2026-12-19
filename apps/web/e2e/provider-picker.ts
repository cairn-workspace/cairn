import type { Locator, Page } from '@playwright/test';

export type PickerDirectory = 'subscription' | 'api-key' | 'ollama';

export async function enterDirectory(scope: Locator | Page, directory: PickerDirectory) {
  await scope.getByTestId(`first-run-dir-${directory}`).click();
}
