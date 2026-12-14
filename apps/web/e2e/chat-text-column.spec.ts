import { expect, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock.js';
import { evidenceShot } from './evidence';
import { mirrorGlyphMismatches } from './mirror-glyphs';

const LONG_DIGITS = `12${'3'.repeat(88)}`;

const ASK = [
  '帮我看看这两个问题：',
  '',
  '1. 我想知道支持 thinking 的模型和不支持的模型有什么区别？比如 haiku5.5 和 dsv4.1，以及 haiku5.5 是否更适合作为 cairn 的 coordinator？以及不支持 thinking 的模型有哪些？',
  '2. 这个查本地记录的命令为什么被拒绝？',
].join('\n');

const ANSWER = [
  '两个问题分开说：',
  '',
  '1. 支持 thinking 的模型会先在内部推理一轮再作答，回答慢一些，但多步任务更稳；haiku5.5 和 dsv4.1 都支持，haiku5.5 便宜又快，适合做日常分派的 Coordinator。',
  `2. 命令被拒绝，是因为它要读本机的运行记录文件，这一轮没有本机读权限：${LONG_DIGITS}`,
  '3. 我接着去查这一轮的运行记录。',
].join('\n');

const DRAFT = [
  '1. 测试一段很长的列表项，用来看换行以后第二行是不是和第一行的正文对齐，而不是跑到序号底下去，再多写一点让它一定换行',
  `2. ${LONG_DIGITS}`,
  '   - 嵌套的子项也要挂在自己的正文下面，再多写一些字让它在窄屏和宽屏都一定会换行，继续再写一点点，不管用哪种字体都要比输入框宽，所以这里再补上一整句话把它撑开',
  '- 无序项也一样',
].join('\n');

async function openConversation(page: Page, scheme: 'light' | 'dark', width: number) {
  await page.emulateMedia({ colorScheme: scheme });
  await page.setViewportSize({ width, height: 1000 });
  await mockLive(page, {
    threads: [{ ...THREAD, activeRun: { phase: 'chief' }, turnRunning: true, turnQueue: null }],
    messages: [
      { id: 'u-1', role: 'user', content: '马上要压缩了', createdAt: Date.now() - 60_000 },
      { id: 'u-2', role: 'user', content: '是吗？', createdAt: Date.now() - 59_000 },
      {
        id: 'a-1',
        role: 'assistant',
        content: '好。我先看一下本机的运行记录，再回答模型那两个问题。',
        createdAt: Date.now() - 50_000,
      },
      { id: 'u-3', role: 'user', content: ASK, createdAt: Date.now() - 40_000 },
      { id: 'a-2', role: 'assistant', content: ANSWER, createdAt: Date.now() - 30_000 },
      {
        id: 'c-run',
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: { id: 'c-run', name: 'todo_write', arguments: {}, startedAt: Date.now() - 20_000 },
        },
        createdAt: Date.now() - 20_000,
      },
    ],
    todos: [],
  });
  await page.goto('/app');
  const home = page.getByTestId('home-c');
  await expect(home.getByTestId('chief-stream')).toContainText('我接着去查这一轮的运行记录');
  await expect(home.getByTestId('typing-dots')).toBeVisible();
  await expect(home.getByTestId('chief-composer-stop')).toHaveCount(0);
  const composer = home.getByTestId('chief-composer-input');
  await composer.fill(DRAFT);
  await expect(home.getByTestId('mention-highlight').locator('[data-list-marker]')).toHaveCount(4);
  return home;
}

function lineLefts(rects: { left: number; top: number; width: number }[]): number[] {
  const lines = new Map<number, number>();
  for (const rect of rects) {
    if (rect.width <= 0) continue;
    const key = Math.round(rect.top);
    lines.set(key, Math.min(lines.get(key) ?? Number.POSITIVE_INFINITY, rect.left));
  }
  return [...lines.entries()].sort((a, b) => a[0] - b[0]).map(([, left]) => left);
}

for (const scheme of ['light', 'dark'] as const) {
  for (const width of [1440, 390]) {
    test(`C56: bubble text, typing bubble and composer text share one 16px line and lists hang (${scheme}, ${width}px)`, async ({
      page,
    }) => {
      const home = await openConversation(page, scheme, width);
      await home.getByTestId('typing-dots').scrollIntoViewIfNeeded();
      await evidenceShot(page, `chat-polish-${width}-${scheme}.png`);
      await home.getByTestId('chief-composer-input').evaluate((el) => {
        el.scrollTop = 0;
      });
      await evidenceShot(page, `chat-polish-${width}-${scheme}-draft-top.png`);
      await home.getByTestId('chief-composer-input').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect
        .poll(() =>
          home.evaluate((root) => {
            const ta = root.querySelector('[data-testid="chief-composer-input"]');
            const mirror = root.querySelector('[data-testid="mention-highlight"]');
            if (ta === null || mirror === null) return false;
            const atBottom = Math.abs(ta.scrollHeight - ta.clientHeight - ta.scrollTop) <= 1;
            return atBottom && ta.scrollTop === mirror.scrollTop;
          }),
        )
        .toBe(true);
      if (scheme !== 'light' || width !== 1440) return;

      const geo = await home.evaluate((root) => {
        const rect = (el: Element) => el.getBoundingClientRect();
        const rangeRects = (node: Node, start?: number, end?: number) => {
          const range = document.createRange();
          if (start === undefined) range.selectNodeContents(node);
          else {
            range.setStart(node, start);
            range.setEnd(node, end ?? start);
          }
          return [...range.getClientRects()].map((r) => ({ left: r.left, top: r.top, width: r.width }));
        };
        const replies = [...root.querySelectorAll('[data-slot="message-bubble"][data-side="coordinator"]')];
        const oneLine = replies.find((el) => (el.textContent ?? '').startsWith('好。'));
        const listReply = replies.find((el) => (el.textContent ?? '').includes('两个问题分开说'));
        const owners = [...root.querySelectorAll('[data-slot="message-bubble"][data-side="owner"]')];
        const tailed = owners.find((el) => el.hasAttribute('data-tail'));
        const typing = root.querySelector('[data-testid="typing-dots"]');
        const dot = typing?.querySelector('[data-testid="logo-loader"]');
        const intro = listReply?.querySelector('.chat-para');
        const list = listReply?.querySelector('ol');
        const longItem = list?.querySelectorAll(':scope > li')[1];
        const textarea = root.querySelector<HTMLElement>('[data-testid="chief-composer-input"]');
        const field = textarea?.closest('.chief-composer');
        const mirror = root.querySelector('[data-testid="mention-highlight"]');
        const marker = mirror?.querySelector<HTMLElement>('[data-list-marker="ordered"]');
        const itemText = marker?.nextElementSibling?.firstChild;
        const send = root.querySelector('[data-testid="chief-composer-send"]');
        const plus = root.querySelector('[data-testid="composer-plus"]');
        const nestedMarker = mirror?.querySelector<HTMLElement>('[data-list-marker="bullet"]');
        const nestedText = nestedMarker?.nextElementSibling?.firstChild;
        const sendGlyph = send?.querySelector('svg');
        const draftEnd = mirror?.lastElementChild?.firstChild;
        if (
          !nestedMarker || !nestedText || !plus ||
          !send || !sendGlyph || !draftEnd ||
          !oneLine || !listReply || !tailed || !typing || !dot || !intro || !list || !longItem ||
          !textarea || !field || !mirror || !marker || !itemText
        )
          return null;
        const spaces = /^ */.exec(itemText.textContent ?? '')?.[0].length ?? 0;
        const firstChar = rangeRects(itemText, spaces, spaces + 1)[0];
        const draftLine = (itemText.textContent ?? '').split('\n')[0] ?? '';
        const draftRects = rangeRects(itemText, 0, draftLine.length);
        const range = document.createRange();
        range.selectNodeContents(draftEnd);
        const lastLine = [...range.getClientRects()].filter((r) => r.width > 0).sort((a, b) => b.top - a.top)[0];
        const center = (el: Element) => rect(el).top + rect(el).height / 2;
        const nestedLine = (nestedText.textContent ?? '').split('\n')[0] ?? '';
        const nestedSpaces = /^ */.exec(nestedLine)?.[0].length ?? 0;
        return {
          nestedRects: rangeRects(nestedText, nestedSpaces, nestedLine.length),
          nestedMarkerRight: rect(nestedMarker).right,
          sendInk: getComputedStyle(send).color,
          sendFill: getComputedStyle(send).backgroundColor,
          sendBox: [rect(send).width, rect(send).height],
          sendGlyph: rect(sendGlyph).width,
          sendCenter: center(send),
          lastLineCenter: lastLine === undefined ? 0 : lastLine.top + lastLine.height / 2,
          replyText: (rangeRects(intro)[0]?.left ?? 0) - rect(listReply).left,
          typingText: rect(dot).left - rect(typing).left,
          composerPlus: rect(plus).left - rect(field).left,
          composerText: (rangeRects(marker)[0]?.left ?? 0) - rect(plus).right,
          oneLineHeight: rect(oneLine).height,
          typingHeight: rect(typing).height,
          typingGap: rect(typing).top - rect(listReply).bottom,
          bubbleLine: getComputedStyle(listReply).lineHeight,
          composerLine: getComputedStyle(textarea).lineHeight,
          listIndent: getComputedStyle(list).paddingInlineStart,
          bubbleItemRects: rangeRects(longItem),
          markerFill: getComputedStyle(marker).backgroundColor,
          markerRight: rect(marker).right,
          draftTextLeft: firstChar?.left ?? 0,
          draftRects,
          tailTip: rect(tailed).right + 6,
          composerRight: rect(field).right,
          tailCorner: { x: rect(tailed).right - 6, y: rect(tailed).bottom - 1.5 },
          bubbleInside: { x: rect(tailed).left + 4, y: rect(tailed).top + rect(tailed).height / 2 },
          page: { x: rect(tailed).right + 20, y: rect(tailed).bottom - 1.5 },
        };
      });
      expect(geo, 'C56: every probed element renders').not.toBeNull();
      if (geo === null) return;
      const bubbleItemLines = lineLefts(geo.bubbleItemRects);
      const draftLines = lineLefts(geo.draftRects);

      expect(Math.round(geo.replyText), 'C56: reply bubble text starts 16px inside the bubble').toBe(16);
      expect(Math.round(geo.typingText), 'C56: the typing dots start on the same 16px line').toBe(16);
      // Rex's L2 composer (6399f3200) leads with the + control inside the field; the text follows it.
      expect(Math.round(geo.composerPlus), 'C56: the composer + sits 14px inside the field').toBe(14);
      expect(Math.round(geo.composerText), 'C56: composer text starts 10px after the +').toBe(10);
      expect(Math.round(geo.typingHeight), 'C56: the typing bubble is the size of a one-line reply').toBe(
        Math.round(geo.oneLineHeight),
      );
      expect(Math.round(geo.typingGap), 'C56: the typing bubble joins the reply above at 2px').toBe(2);
      expect(geo.bubbleLine, 'C54: bubble text runs on a 22px line').toBe('22px');
      expect(geo.composerLine, 'C54: composer text runs on the same 22px line').toBe('22px');
      expect(geo.listIndent, 'C56: a bubble list indents 20px').toBe('20px');
      expect(bubbleItemLines.length, 'C56: the long bubble item wraps').toBeGreaterThan(1);
      for (const left of bubbleItemLines)
        expect(Math.abs(left - (bubbleItemLines[0] ?? 0)), 'C56: a wrapped bubble item hangs under its text').toBeLessThanOrEqual(1);
      expect(geo.markerFill, 'C56: a composer list number has no chip').toBe('rgba(0, 0, 0, 0)');
      const nestedLines = lineLefts(geo.nestedRects);
      const hangColumn = nestedLines[0] ?? 0;
      expect(draftLines.length, 'C56: the long composer item wraps').toBeGreaterThan(1);
      expect(nestedLines.length, 'C56: the long nested composer item wraps').toBeGreaterThan(1);
      expect(hangColumn, 'C56: the hang column clears the widest marker').toBeGreaterThanOrEqual(geo.draftTextLeft);
      for (const left of [...draftLines.slice(1), ...nestedLines.slice(1)]) {
        expect(left, 'C56: nothing sits under the composer list number').toBeGreaterThan(geo.markerRight);
        expect(left, 'C56: nothing sits under a nested list marker').toBeGreaterThan(geo.nestedMarkerRight);
        expect(Math.abs(left - hangColumn), 'C56: wrapped composer items hang on one column past every marker').toBeLessThanOrEqual(1);
      }
      expect(await mirrorGlyphMismatches(home.getByTestId('chief-composer-input')), 'C56: every mirror glyph sits on its caret').toEqual([]);
      // conversation.md: send is a quiet ink-2 glyph with nothing to send and the accent once there is a draft (S6, Rex).
      expect(geo.sendFill, 'C56: send takes the accent fill while there is a draft').not.toBe('rgba(0, 0, 0, 0)');
      expect(geo.sendInk, 'C56: send glyph is the on-accent ink while there is a draft').toBe('rgb(255, 255, 255)');
      expect(geo.sendBox, 'C56: send sits in one 28px box with no reserved stop slot').toEqual([28, 28]);
      expect(geo.sendGlyph, 'C56: the send glyph is 18px').toBe(18);
      expect(Math.abs(geo.sendCenter - geo.lastLineCenter), 'C56: send centres on the last line of text').toBeLessThanOrEqual(1.5);
      expect(Math.abs(geo.tailTip - geo.composerRight), 'C56: the tail tip ends on the column edge').toBeLessThanOrEqual(1);

      const shot = await page.screenshot();
      const colors = await page.evaluate(
        async ({ png, points }) => {
          const image = new Image();
          image.src = `data:image/png;base64,${png}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          const ctx = canvas.getContext('2d');
          if (ctx === null) return null;
          ctx.drawImage(image, 0, 0);
          const scale = image.width / window.innerWidth;
          return points.map((p) => [...ctx.getImageData(Math.floor(p.x * scale), Math.floor(p.y * scale), 1, 1).data]);
        },
        { png: shot.toString('base64'), points: [geo.tailCorner, geo.bubbleInside, geo.page] },
      );
      expect(colors).not.toBeNull();
      const [corner, fill, ground] = colors ?? [];
      const distance = (a: number[] | undefined, b: number[] | undefined) =>
        Math.hypot(...[0, 1, 2].map((i) => (a?.[i] ?? 0) - (b?.[i] ?? 0)));
      expect(distance(corner, ground), 'C56: the bubble keeps its round bottom-right corner beside the tail').toBeLessThan(
        distance(corner, fill),
      );
    });
  }
}
