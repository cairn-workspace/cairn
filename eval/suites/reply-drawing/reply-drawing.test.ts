import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { withHtmlGateBrowser } from '../../checks/html-gate/verify-html.js';
import { DRAWING_CASES, type DrawingCase } from './cases.js';
import { type DrawingGrade, gradeReply } from './grade.js';
import { promptOf, turnOf } from './model.js';
import { type DrawingTrial, summarize, toDrawingResults } from './runner.js';

const { chromium } = createRequire(`${process.cwd()}/package.json`)(
  '@playwright/test',
) as typeof import('@playwright/test');
const browserHere = existsSync(process.env.CAIRN_EVAL_CHROMIUM ?? chromium.executablePath());

const wanted: DrawingCase = {
  id: 'wanted',
  split: 'dev',
  expect: 'drawing',
  asked: false,
  prompt: 'x',
  facts: [/205/],
};
const inReply = (html: string) => `Frankfurt.\n\n\`\`\`widget Title\n${html}\n\`\`\`\n`;
const SOUND =
  '<div class="k-head"><div class="k-title">Frankfurt is at 205 ms</div><div class="k-sub">p95, July to December</div></div><button onclick="this.textContent=\'Turned\'">Turn</button>';

describe('reply drawing eval', () => {
  it('has cases that must draw unasked, cases that ask, and cases that must stay text', () => {
    const count = (expect: string, asked: boolean) =>
      DRAWING_CASES.filter((c) => c.expect === expect && c.asked === asked).length;
    expect(count('drawing', false)).toBeGreaterThanOrEqual(5);
    expect(count('drawing', true)).toBeGreaterThanOrEqual(2);
    expect(count('text', false)).toBeGreaterThanOrEqual(5);
    expect(new Set(DRAWING_CASES.map((c) => c.id)).size).toBe(DRAWING_CASES.length);
    expect(DRAWING_CASES.filter((c) => c.split === 'dev')).toHaveLength(10);
    expect(DRAWING_CASES.filter((c) => c.split === 'holdout')).toHaveLength(6);
  });

  it('reads tool calls and plain replies from a model turn', () => {
    expect(turnOf('<tool_call>{"name":"a","arguments":{"b":1}}</tool_call>').tool_calls).toEqual([
      { name: 'a', arguments: { b: 1 } },
    ]);
    expect(turnOf(' hello ')).toEqual({ content: 'hello', tool_calls: [] });
    expect(
      promptOf({
        messages: [
          { role: 'system', content: 'S' },
          { role: 'user', content: [{ type: 'text', text: 'U' }] },
        ],
      }).conversation,
    ).toBe('[user] U');
  });

  it('counts a turn that failed as not measured, never as a right or wrong choice', () => {
    const base = { repeat: 1, seconds: 1, tools: [], reply: '' };
    const trials: DrawingTrial[] = [
      { ...base, id: 'tcp-handshake', drew: true, choice: 'right', faults: [] },
      { ...base, id: 'two-day-trip', drew: false, choice: 'missed', faults: [] },
      { ...base, id: 'hello', problem: 'bridge_error' },
    ];
    expect(summarize('m', 'p', trials)).toMatchObject({
      drewWhenWanted: '1/2',
      textWhenWanted: '0/0',
      soundDrawings: '1/1',
      notMeasured: 1,
    });
    const normalized = toDrawingResults(summarize('m', 'p', trials));
    expect(normalized.results).toEqual([
      expect.objectContaining({
        caseId: 'tcp-handshake#1',
        split: 'holdout',
        passed: true,
        infraError: false,
      }),
      expect.objectContaining({
        caseId: 'two-day-trip#1',
        split: 'dev',
        passed: false,
        infraError: false,
        reasons: ['choice:missed'],
      }),
      expect.objectContaining({
        caseId: 'hello#1',
        split: 'dev',
        passed: false,
        infraError: true,
        reasons: ['bridge_error'],
      }),
    ]);
  });

  it.skipIf(!browserHere)(
    'passes a sound drawing and names what is wrong with each broken one',
    async () => {
      await withHtmlGateBrowser(process.cwd(), async (browser) => {
        const grade = (reply: string, testCase: DrawingCase = wanted): Promise<DrawingGrade> =>
          gradeReply(testCase, reply, browser);
        expect(await grade(inReply(SOUND))).toEqual({ drew: true, choice: 'right', faults: [] });
        const tab =
          '<p>One</p><p>more words</p><button onclick="this.previousElementSibling.textContent=\'205\'">Next</button>';
        expect((await grade(inReply(tab))).faults).toEqual([]);
        const narrow =
          '<svg viewBox="0 0 200 40" width="100%"><text x="0" y="20" style="font-size:14px">205</text></svg>';
        expect((await grade(inReply(`<p>Title</p>${narrow}`))).faults).toEqual([]);
        const later = `<p>205</p><div></div><script>document.querySelector('div').innerHTML='${narrow}'</script>`;
        expect((await grade(inReply(later))).faults).toEqual([]);
        expect((await grade('Frankfurt, 205')).choice).toBe('missed');
        expect((await grade(inReply(SOUND), { ...wanted, expect: 'text' })).choice).toBe(
          'needless',
        );
        const component =
          '<script>\nconst [n, setN] = useState(205);\n</script>\n<Card title="205">\n  <Slider value={n} onChange={setN} />\n</Card>\n';
        expect(await grade(component)).toEqual({ drew: true, choice: 'right', faults: [] });
        expect(
          (await grade(component.replace('<script>\n', '').replace('</script>\n', ''))).faults,
        ).toContain('script-source-shown');
        const broken: ReadonlyArray<readonly [string, string]> = [
          ['', 'blank'],
          [`${SOUND}<script>nothing()</script>`, 'script-error'],
          [`${SOUND}<img src="https://example.com/a.png">`, 'network'],
          [`${SOUND}<div style="width:900px">wide</div>`, 'too-wide'],
          [`${SOUND}<p style="color:#ececec">faint</p>`, 'low-contrast'],
          ['<p>205</p><p>more</p><button>Nothing</button>', 'dead-control'],
          [
            `${SOUND}<svg viewBox="0 0 200 40"><text x="0" y="30" style="font-size:30px">big</text></svg>`,
            'text-size',
          ],
          ['<p>204</p><p>more words here</p>', 'fact-missing'],
        ];
        for (const [html, fault] of broken) {
          const { faults } = await grade(inReply(html));
          expect(
            faults.some((found) => found.startsWith(fault)),
            `${fault}: ${faults}`,
          ).toBe(true);
        }
        expect((await grade('```ui\n<Card/>\n```\n205')).faults).toContain('ui-source-shown');
      });
    },
  );
});
