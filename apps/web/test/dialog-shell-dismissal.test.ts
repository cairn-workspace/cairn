import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const compact = (path: URL) => readFileSync(path, 'utf8').replace(/\s+/g, '');

const shell = compact(new URL('../src/components/ui/dialog-shell.tsx', import.meta.url));
const spec = compact(new URL('../e2e/search-palette-dismiss.spec.ts', import.meta.url));

describe('viewport dialog dismissal', () => {
  it('owns an outside click and an Escape for the popup it renders', () => {
    expect(shell).toContain('useViewportDismissal(shellId,viewportRoot&&canDismiss&&open,onClose)');
    expect(shell).toContain("document.addEventListener('click',dismissOutside)");
    expect(shell).toContain("document.addEventListener('keydown',dismissEscape)");
    expect(shell).toContain("if(event.key!=='Escape'||!ownsTopLayer())return;");
    expect(shell).toContain('event.preventDefault();event.stopPropagation();');
    expect(shell).toContain('if(!ownsTopLayer()||!outsideOwnLayer(event))return;');
  });

  it('dismisses only the dialog that sits on top of the layer stack', () => {
    expect(shell).toContain('constownsTopLayer=()=>{');
    expect(shell).toContain('layers[layers.length-1]===ownLayer()');
    expect(shell).toContain('nodeinstanceofElement&&node.matches(FLOATING_LAYER_SEL)');
  });

  it('reads where a click landed from the event path, so a control that removes itself still counts as inside', () => {
    expect(shell).toContain('constpath=event.composedPath();');
    expect(shell).toContain('if(path.includes(layer))returnfalse;');
    expect(shell).not.toContain('layer.contains(target)');
  });

  it('locks the reported palette cases in e2e', () => {
    for (const title of [
      'oneclickoutsidethepaletteclosesit',
      'adismissalclickonthedialoglayeroutsidethepanelclosesit',
      'oneEscapeclosesthepalettewhilethefieldholdstext',
      'oneEscapeclosesthepalettewhilethefieldiscomposing',
      'oneEscapeclosestheemptypalette',
    ]) {
      expect(spec).toContain(title);
    }
  });
});
