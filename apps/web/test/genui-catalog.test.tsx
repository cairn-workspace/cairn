import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GenuiCapabilitiesProvider } from '../src/genui/capabilities-context.js';
import { GENUI_CATALOG, resolveIcon } from '../src/genui/catalog.js';
import { callValue, compileSurface, createSurface, surfaceScope, type UiElement } from '../src/genui/engine/index.js';
import { evalValue } from '../src/genui/engine/surface.js';
import { getGenuiSurfaceState, resetGenuiStateStoreForTest } from '../src/genui/state-store.js';
import { GenuiSurface } from '../src/genui/surface.js';
import { I18nProvider } from '../src/i18n/provider.js';

function renderMarkup(node: ReactElement): string {
  return renderToStaticMarkup(createElement(I18nProvider, { initialLocale: 'en', children: node }));
}

afterEach(() => {
  resetGenuiStateStoreForTest();
});

describe('resolveIcon', () => {
  it('resolves current kebab-case names directly', () => {
    expect(resolveIcon('circle-x')).toBeTruthy();
    expect(resolveIcon('check')).toBeTruthy();
  });

  it('falls back to rotated segments for dropped lucide aliases', () => {
    expect(resolveIcon('x-circle')).toBe(resolveIcon('circle-x'));
  });

  it('returns undefined for unknown names', () => {
    expect(resolveIcon('not-an-icon')).toBeUndefined();
    expect(resolveIcon('zzz')).toBeUndefined();
  });
});

describe('svg catalog family', () => {
  const render = (tag: string, props: Record<string, unknown>) =>
    GENUI_CATALOG[tag]?.(props) as ReactElement<Record<string, unknown>>;

  it('renders whitelisted geometry and camelizes kebab attributes', () => {
    const el = render('rect', {
      x: 3,
      width: '334',
      'stroke-width': 2,
      fill: 'currentColor',
    });
    expect(el.type).toBe('rect');
    expect(el.props).toMatchObject({
      x: 3,
      width: '334',
      strokeWidth: 2,
      fill: 'currentColor',
    });
  });

  it('drops every attribute outside the whitelist', () => {
    const el = render('svg', {
      viewBox: '0 0 10 10',
      href: 'javascript:alert(1)',
      style: { position: 'fixed' },
      class: 'injected',
      onClick: () => 1,
      'data-x': '1',
    });
    expect(Object.keys(el.props).sort()).toEqual(['children', 'className', 'fill', 'viewBox']);
  });

  it('keeps aria attributes in kebab case on the svg root', () => {
    const el = render('svg', { 'aria-label': 'diagram', role: 'img' });
    expect(el.props).toMatchObject({ 'aria-label': 'diagram', role: 'img' });
  });

  it('exposes svg text under the namespaced tag, never html/script escapes', () => {
    expect(render('svg:text', { x: 1, y: 2, children: 'label' }).type).toBe('text');
    for (const tag of ['image', 'foreignObject', 'use', 'script', 'animate', 'a']) {
      expect(GENUI_CATALOG[tag]).toBeUndefined();
    }
  });
});

describe('Mock', () => {
  const render = (props: Record<string, unknown>) =>
    GENUI_CATALOG.Mock?.(props) as ReactElement<Record<string, unknown>>;

  it('is registered alongside the namespaced layout tags', () => {
    for (const tag of ['Mock:Col', 'Mock:Row', 'Mock:Cell', 'Mock:Box', 'Mock:Lines']) {
      expect(GENUI_CATALOG[tag]).toBeTruthy();
    }
  });

  it('carries the layout props the renderer consumes', () => {
    const el = render({ w: 160, h: 132, children: 'x' });
    expect(el.props.w).toBe(160);
    expect(el.props.h).toBe(132);
    expect(el.props.children).toBe('x');
  });

  it('lays out a nested Col/Row tree into svg rects and clipped labels', () => {
    const tree = createElement(
      GENUI_CATALOG.Mock as never,
      { w: 100, h: 60 } as never,
      createElement(
        GENUI_CATALOG['Mock:Col'] as never,
        null,
        createElement(GENUI_CATALOG['Mock:Cell'] as never, { h: 16, tone: 'deep' } as never),
        createElement(
          GENUI_CATALOG['Mock:Row'] as never,
          null,
          createElement(GENUI_CATALOG['Mock:Cell'] as never, { w: 30, tone: 'band' } as never),
          createElement(
            GENUI_CATALOG['Mock:Box'] as never,
            { tone: 'faint', label: 'Main', sub: 'view' } as never
          )
        )
      )
    );
    const svg = renderMarkup(tree);
    expect((svg.match(/<rect/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(svg).toContain('>Main<');
    expect(svg).toContain('clip-path');
  });

  it('splits the free space by flex and honours fixed main-axis sizes', () => {
    const tree = createElement(
      GENUI_CATALOG.Mock as never,
      { w: 90, h: 40, pad: 0, gap: 0 } as never,
      createElement(
        GENUI_CATALOG['Mock:Row'] as never,
        { gap: 0 } as never,
        createElement(GENUI_CATALOG['Mock:Cell'] as never, { w: 30 } as never),
        createElement(GENUI_CATALOG['Mock:Cell'] as never, { flex: 1 } as never),
        createElement(GENUI_CATALOG['Mock:Cell'] as never, { flex: 2 } as never)
      )
    );
    const svg = renderMarkup(tree);
    const widths = [
      ...svg.matchAll(/<rect x="[\d.]+" y="[\d.]+" width="([\d.]+)"[^>]*fill-opacity/g),
    ].map((m) => Number.parseFloat(m[1] ?? '0'));
    expect(widths).toEqual([30, 19.5, 38.5]);
  });

  it('renders auto-sized multi-root Mock trees end-to-end through GenuiSurface', () => {
    const code = `<Mock>
  <Mock:Row>
    <Mock:Box tone="mid" label="Desktop" sub="Electron shell" />
    <Mock:Box tone="mid" label="CLI" sub="Local daemon" />
  </Mock:Row>
  <Mock:Box tone="band" label="Platform Contracts" />
  <Mock:Row>
    <Mock:Box tone="faint" label="SQLite" sub="Local WAL" hint="fts5" />
    <Mock:Lines />
  </Mock:Row>
</Mock>`;
    const html = renderMarkup(createElement(GenuiSurface, { code }));
    const viewBox = /viewBox="0 0 (\d+) (\d+)"/.exec(html);
    expect(viewBox?.[1]).toBe('480');
    expect(Number(viewBox?.[2])).toBeGreaterThan(132);
    for (const text of [
      'Desktop',
      'Electron shell',
      'CLI',
      'Platform Contracts',
      'SQLite',
      'Local WAL',
      'fts5',
    ]) {
      expect(html).toContain(`>${text}<`);
    }
  });

  it('normalizes all-fixed siblings proportionally and clamps overflowing fixed tracks', () => {
    const proportionalCode = `<Mock w={200} h={40} pad={0}>
  <Mock:Row pad={0} gap={0}>
    <Mock:Cell w={33} />
    <Mock:Cell w={33} />
    <Mock:Cell w={34} />
  </Mock:Row>
</Mock>`;
    const proportionalHtml = renderMarkup(
      createElement(GenuiSurface, { code: proportionalCode })
    );
    const proportionalWidths = [
      ...proportionalHtml.matchAll(
        /<rect x="[\d.]+" y="[\d.]+" width="([\d.]+)"[^>]*fill-opacity/g
      ),
    ].map((m) => Number.parseFloat(m[1] ?? '0'));
    expect(proportionalWidths).toEqual([66, 66, 68]);

    const overflowCode = `<Mock w={100} h={40} pad={0}>
  <Mock:Row pad={0} gap={0}>
    <Mock:Cell w={150} />
    <Mock:Cell w={150} />
  </Mock:Row>
</Mock>`;
    const overflowHtml = renderMarkup(createElement(GenuiSurface, { code: overflowCode }));
    const overflowWidths = [
      ...overflowHtml.matchAll(/<rect x="[\d.]+" y="[\d.]+" width="([\d.]+)"[^>]*fill-opacity/g),
    ].map((m) => Number.parseFloat(m[1] ?? '0'));
    expect(overflowWidths).toEqual([50, 50]);
  });
});

describe('GenuiSurface catalog and capabilities', () => {
  it('renders inline whitespace, boolean short-circuits, and mapped JSX elements', () => {
    const code = `{@state const [n, setN] = useState(3)}
{@state const [items, setItems] = useState(['api', 'web'])}
<Card>
  <Text>Reserved: {n} seats</Text>
  {false && <Badge>hidden</Badge>}
  {true && <Badge tone="success">shown</Badge>}
  <Row>{items.map((id) => <Badge key={id}>{id}</Badge>)}</Row>
</Card>`;
    const html = renderMarkup(createElement(GenuiSurface, { code }));
    expect(html).toContain('data-testid="genui-surface"');
    expect(html).toContain('Reserved: 3 seats');
    expect(html).toContain('>shown<');
    expect(html).toContain('>api<');
    expect(html).toContain('>web<');
    expect(html).not.toContain('>hidden<');
    expect(html).not.toContain('false');
    expect(html).not.toContain('role="alert"');
  });

  it('renders all 15 PascalCase catalog components without diagnostics', () => {
    const code = `{@state const [text, setText] = useState('hello')}
{@state const [checked, setChecked] = useState(true)}
{@state const [choice, setChoice] = useState('a')}
{@state const [val, setVal] = useState(40)}
<Card>
  <Column>
    <Heading level={2}>Controls</Heading>
    <Row>
      <Icon name="check" color="success" />
      <Text muted>Status</Text>
      <Spacer size={8} />
      <Badge tone="running">live</Badge>
    </Row>
    <Divider />
    <Input value={text} onValueChange={setText} placeholder="Type..." />
    <Row>
      <Checkbox checked={checked} onCheckedChange={setChecked} />
      <Switch checked={checked} onCheckedChange={setChecked} />
      <Select items={[{ value: 'a', label: 'Alpha' }, 'b']} value={choice} onValueChange={setChoice} placeholder="Pick" />
      <Slider value={val} onChange={setVal} min={0} max={100} />
    </Row>
    <Tabs items={[{ value: 'a', label: 'Plan A' }, { value: 'b', label: 'Plan B' }]} value={choice} onValueChange={setChoice}>
      <Text muted>Active tab: {choice}</Text>
    </Tabs>
    <Button variant="primary" size="small" onClick={() => cairn.sendPrompt('go')}>Send</Button>
  </Column>
</Card>`;
    const html = renderMarkup(
      createElement(
        GenuiCapabilitiesProvider,
        { sessionId: 's1', sendPrompt: vi.fn() },
        createElement(GenuiSurface, { code, surfaceId: 's1:0' })
      )
    );
    expect(html).toContain('Controls');
    expect(html).toContain('live');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('>40<');
    expect(html).toContain('Plan A');
    expect(html).toContain('Plan B');
    expect(html).toContain('Active tab: a');
    expect(html).not.toContain('role="alert"');
  });

  it('renders single-card Tabs + Mock comparison switcher cleanly', () => {
    const code = `{@state const [plan, setPlan] = useState('a')}
<Card>
  <Column gap={12}>
    <Tabs items={[{ value: 'a', label: '方案 A · 合并顶栏' }, { value: 'b', label: '方案 B · 任务条' }]} value={plan} onValueChange={setPlan} />
    {plan === 'a' ? (
      <Column gap={8}>
        <Text muted>Merged Header</Text>
        <Mock w={320} h={120}><Mock:Box w={300} h={40} /></Mock>
      </Column>
    ) : (
      <Column gap={8}>
        <Text muted>Task Strip</Text>
        <Mock w={320} h={120}><Mock:Box w={300} h={28} /></Mock>
      </Column>
    )}
  </Column>
</Card>`;
    const html = renderMarkup(createElement(GenuiSurface, { code, surfaceId: 'cmp:0' }));
    expect(html).toContain('方案 A · 合并顶栏');
    expect(html).toContain('方案 B · 任务条');
    expect(html).toContain('Merged Header');
    expect(html).not.toContain('Task Strip');
    expect(html).not.toContain('role="alert"');
  });

  it('sets data-genui-streaming when streaming and renders fallback silently on fatal error', () => {
    const streamingHtml = renderMarkup(
      createElement(GenuiSurface, { code: '<Card><Text>partial', streaming: true })
    );
    expect(streamingHtml).toContain('data-genui-streaming="true"');
    expect(streamingHtml).toContain('partial');

    const fatalHtml = renderMarkup(
      createElement(GenuiSurface, {
        code: '<Card><oops',
        fallback: createElement('pre', null, 'fallback-code'),
      })
    );
    expect(fatalHtml).toBe('<pre>fallback-code</pre>');
  });

  it('exposes cairn.sendPrompt and does not expose lody', () => {
    const sendPrompt = vi.fn();
    const surface = createSurface(
      'cap',
      compileSurface('<Button onClick={() => cairn.sendPrompt("hi")}>Go</Button>')
    );
    const scope = surfaceScope(surface, { cairn: { sendPrompt } });
    const btn = (surface.program.view as UiElement).children[0] as UiElement;
    const onClick = btn.props.find((p) => p.name === 'onClick')!.value;
    callValue(evalValue(onClick, scope), undefined, []);
    expect(sendPrompt).toHaveBeenCalledWith('hi');

    const lodySurface = createSurface(
      'lody-absent',
      compileSurface('<Button onClick={() => lody.sendPrompt("hi")}>Go</Button>')
    );
    const lodyBtn = (lodySurface.program.view as UiElement).children[0] as UiElement;
    const lodyOnClick = lodyBtn.props.find((p) => p.name === 'onClick')!.value;
    expect(() =>
      callValue(evalValue(lodyOnClick, surfaceScope(lodySurface, { cairn: { sendPrompt } })), undefined, [])
    ).toThrow();
  });
});

describe('genui state-store', () => {
  it('persists state to localStorage and hydrates before declare() across reloads', () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    });
    try {
      const s1 = getGenuiSurfaceState('sess-1', 'surf-1');
      s1.declare('count', 1);
      s1.set('count', 42);
      expect(storage.get('cairn:genui:state:v1')).toContain('"sess-1:surf-1":{"count":42}');

      // Simulate page reload by clearing in-memory map without clearing localStorage
      storage.set('cairn:genui:state:v1', JSON.stringify({ 'sess-1:surf-1': { count: 42 } }));
      // Re-stub without calling removeItem
      const savedRaw = storage.get('cairn:genui:state:v1')!;
      resetGenuiStateStoreForTest();
      storage.set('cairn:genui:state:v1', savedRaw);

      const s2 = getGenuiSurfaceState('sess-1', 'surf-1');
      s2.declare('count', 1);
      expect(s2.get('count')).toBe(42);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
