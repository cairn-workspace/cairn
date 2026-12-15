import { describe, expect, it } from 'vitest';
import { desktopSetupState } from '../src/board/desktop-setup.js';
import {
  canShowBrowserView,
  defaultComputerView,
  resolveComputerView,
} from '../src/board/machines-panel.js';

describe('computer panel default and resolved view', () => {
  it('defaults this computer to browser and remote runners to desktop when desktop needs no setup', () => {
    expect(defaultComputerView({ desktopState: 'live', isHere: true })).toBe('browser');
    expect(defaultComputerView({ desktopState: 'connecting', isHere: true })).toBe('browser');
    expect(defaultComputerView({ desktopState: 'not-streamed', isHere: true })).toBe('browser');

    expect(defaultComputerView({ desktopState: 'live', isHere: false })).toBe('desktop');
    expect(defaultComputerView({ desktopState: 'connecting', isHere: false })).toBe('desktop');
    expect(defaultComputerView({ desktopState: 'not-streamed', isHere: false })).toBe('desktop');
  });

  it('keeps desktop setup states visible on desktop first', () => {
    expect(defaultComputerView({ desktopState: 'needs-permission', isHere: true })).toBe('desktop');
    expect(defaultComputerView({ desktopState: 'not-installed', isHere: true })).toBe('desktop');
    expect(defaultComputerView({ desktopState: 'needs-permission', isHere: false })).toBe(
      'desktop',
    );
    expect(
      desktopSetupState({
        ready: false,
        reason: 'screen-sharing-off',
        detail: 'macOS Screen Sharing (127.0.0.1:5900) unavailable',
      }),
    ).toBe('screen-sharing-off');
    expect(defaultComputerView({ desktopState: 'screen-sharing-off', isHere: true })).toBe(
      'desktop',
    );
  });

  it('shows the view switch on this online computer and on remote runners with an active browser', () => {
    expect(canShowBrowserView({ online: true, isHere: true, hasBrowser: false })).toBe(true);
    expect(canShowBrowserView({ online: true, isHere: true, hasBrowser: true })).toBe(true);
    expect(canShowBrowserView({ online: true, isHere: false, hasBrowser: true })).toBe(true);
    expect(canShowBrowserView({ online: true, isHere: false, hasBrowser: false })).toBe(false);
    expect(canShowBrowserView({ online: false, isHere: true, hasBrowser: false })).toBe(false);
    expect(canShowBrowserView({ online: false, isHere: false, hasBrowser: true })).toBe(false);
  });

  it('resolves per-machine preferences, browser deep links, and bidirectional switches', () => {
    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: true,
        hasBrowser: false,
        pickedView: undefined,
        browserAsked: false,
      }),
    ).toBe('browser');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: true,
        hasBrowser: false,
        pickedView: 'desktop',
        browserAsked: false,
      }),
    ).toBe('desktop');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: false,
        hasBrowser: true,
        pickedView: undefined,
        browserAsked: false,
      }),
    ).toBe('desktop');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: false,
        hasBrowser: true,
        pickedView: 'browser',
        browserAsked: false,
      }),
    ).toBe('browser');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: false,
        hasBrowser: true,
        pickedView: undefined,
        browserAsked: true,
      }),
    ).toBe('browser');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: false,
        hasBrowser: true,
        pickedView: 'desktop',
        browserAsked: true,
      }),
    ).toBe('desktop');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: false,
        hasBrowser: false,
        pickedView: 'browser',
        browserAsked: true,
      }),
    ).toBe('desktop');
  });
});
