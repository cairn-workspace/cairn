import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@base-ui/react/dialog', () => {
  const passthrough = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: {
      Root: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
        open ? <div data-mock-dialog-open="true">{children}</div> : null,
      Portal: passthrough,
      Backdrop: passthrough,
      Popup: passthrough,
      Title: passthrough,
      Description: passthrough,
      Close: passthrough,
      Trigger: passthrough,
    },
  };
});

vi.mock('@base-ui/react/alert-dialog', () => {
  const passthrough = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    AlertDialog: {
      Root: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
        open ? <div data-mock-alert-open="true">{children}</div> : null,
      Portal: passthrough,
      Backdrop: passthrough,
      Popup: passthrough,
      Title: passthrough,
      Description: passthrough,
      Close: passthrough,
    },
  };
});

import { AlertDialogShell } from '../src/components/ui/alert-dialog-shell.js';
import { DialogShell } from '../src/components/ui/dialog-shell.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { EmbeddedShell } from '../src/pages/embedded-shell.js';

describe('portaled dialogs respect EmbeddedShell active state (#5593)', () => {
  it('hides DialogShell (standard and bare) when its enclosing EmbeddedShell is inactive', () => {
    const render = (active: boolean, bare = false) =>
      renderToStaticMarkup(
        <I18nProvider initialLocale="zh">
          <EmbeddedShell.Provider value={{ titleMetaSlot: null, active }}>
            <DialogShell title="添加密钥或环境变量" open bare={bare} onClose={() => {}}>
              <div>secret-form</div>
            </DialogShell>
          </EmbeddedShell.Provider>
        </I18nProvider>,
      );

    expect(render(true, false)).toContain('data-mock-dialog-open="true"');
    expect(render(false, false)).not.toContain('data-mock-dialog-open="true"');
    expect(render(true, true)).toContain('data-mock-dialog-open="true"');
    expect(render(false, true)).not.toContain('data-mock-dialog-open="true"');
  });

  it('hides AlertDialogShell when its enclosing EmbeddedShell is inactive', () => {
    const render = (active: boolean) =>
      renderToStaticMarkup(
        <I18nProvider initialLocale="zh">
          <EmbeddedShell.Provider value={{ titleMetaSlot: null, active }}>
            <AlertDialogShell
              title="删除密钥？"
              ariaLabel="删除密钥"
              open
              onClose={() => {}}
              footer={<button type="button">确认</button>}
            >
              <div>alert-body</div>
            </AlertDialogShell>
          </EmbeddedShell.Provider>
        </I18nProvider>,
      );

    expect(render(true)).toContain('data-mock-alert-open="true"');
    expect(render(false)).not.toContain('data-mock-alert-open="true"');
  });
});
