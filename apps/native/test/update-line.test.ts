import { describe, expect, it } from 'vitest';
import { copyFor, updateLine } from '../src/shell/copy';

describe('the About update line', () => {
  const copy = copyFor('en');
  it('says nothing while idle', () => {
    expect(updateLine({ status: 'idle' }, copy)).toBe('');
  });
  it('turns a failed check into a sentence a user understands', () => {
    expect(updateLine({ status: 'error', message: 'HTTP 404' }, copy)).toBe(
      'Couldn’t check for updates. Try again later.',
    );
  });
  it('names the version that is ready', () => {
    expect(updateLine({ status: 'ready', version: '0.2.0' }, copy)).toBe('Restart to Update 0.2.0');
  });
});
