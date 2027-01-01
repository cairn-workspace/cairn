import { scenes } from './pen.mjs';

export function productPictures(lang, { compact = true } = {}) {
  return ['light', 'dark']
    .map((theme) => {
      const src = `/img/window-${lang}-${theme}`;
      const narrow = compact
        ? `<source media="(max-width:740px)" srcset="${src}-narrow.webp">`
        : '';
      return `<picture class="for-${theme}">${narrow}<img src="${src}.webp" alt="" decoding="async"></picture>`;
    })
    .join('');
}

export function renderProduct(zh) {
  const lang = zh ? 'zh' : 'en';
  return `<figcaption>
  <span>${zh ? '总管演示 · 四件事，一次交代' : 'Demo · Four requests in one conversation'}</span>
  <div class="player-tools">
  <button type="button" id="play-demo"><svg class="i" aria-hidden="true" viewBox="0 0 16 16"><use href="#ui-play"/></svg><span>${zh ? '播放演示' : 'Play demo'}</span></button>
  <button id="enlarge" type="button" hidden aria-label="${zh ? '放大演示' : 'Expand demo'}" data-exit="${zh ? '退出全屏' : 'Exit full screen'}">
    <svg class="i" aria-hidden="true" viewBox="0 0 16 16"><use href="#ui-maximize"/></svg>
    <svg class="i" aria-hidden="true" viewBox="0 0 16 16"><use href="#ui-minimize"/></svg>
  </button>
  </div></figcaption><div class="product-window" aria-hidden="true">${productPictures(lang)}<iframe data-src="/scene/?lang=${lang}" title="Cairn" tabindex="-1"></iframe></div>`;
}

export function renderPartials(zh = false) {
  const say = (en, cn) => zh ? cn : en;
  const examples = {
    parallel: [
      say('Redesign the website and bring offline search to the app.', '把官网改个版，给客户端加上离线搜索。'),
      say('Claude Code · Website preview<br>Codex · Offline search changes', 'Claude Code · 官网预览<br>Codex · 离线搜索改动'),
      say('See assignments', '查看分工'),
    ],
    routine: [
      say('Monday · 08:00<br>Draft a weekly project update.', '每周一 · 08:00<br>汇总各项目上周的进展。'),
      say('Homepage ready for review.<br>Offline search passed testing.', '官网新首页等你预览。<br>离线搜索已通过测试。'),
      say('Read the draft', '查看周报草稿'),
    ],
    machines: [
      say('Office Mac · Building the app<br>Home PC · Sorting feedback', '办公室 Mac · 构建客户端<br>家中 PC · 整理用户反馈'),
      say('The build is ready. Share it with the test group?', '客户端已构建完成。要把这个版本发给内测组吗？'),
      say('See the phone request', '查看手机上的请求'),
    ],
  };
  return Object.fromEntries(Object.entries(scenes()).map(([name,drawing])=>{
    const [initial,result,action]=examples[name];
    return [name, `<div class="scene">${drawing}
      <div class="example">
        <div id="example-${name}" aria-live="polite">
          <div data-view="ask">${initial}</div>
          <div data-view="result" hidden>${result}</div>
        </div>
        <button type="button" aria-controls="example-${name}" aria-expanded="false">
          <span>${action} →</span><span hidden>← ${say('Back to example','返回示例')}</span>
        </button>
      </div>
    </div>`];
  }));
}
