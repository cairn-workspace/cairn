import { widgetKitFor } from "./widget-kit";

export interface WidgetColors {
  ground: string;
  foreground: string;
  muted: string;
  tile: string;
  line: string;
  accent: string;
  accentForeground: string;
  series: readonly string[];
}

const SHEET = `
*,*::before,*::after{box-sizing:border-box}
html{color-scheme:var(--scheme);-webkit-text-size-adjust:100%}
body{margin:0;padding:2px 0;background:var(--ground);color:var(--fg);font:14px/1.6 var(--font);-webkit-font-smoothing:antialiased;overflow:hidden;text-wrap:pretty;display:flow-root}
h1,h2,h3,h4,p,ul,ol,figure,blockquote,dl,dd,pre{margin:0}
h1{font-size:22px;line-height:1.3;font-weight:600;letter-spacing:-.012em;text-wrap:balance}
h2{font-size:17px;line-height:1.4;font-weight:600;letter-spacing:-.006em;text-wrap:balance}
h3,h4{font-size:14px;line-height:1.5;font-weight:600}
p+p,p+ul,ul+p{margin-top:8px}
ul,ol{padding-left:1.25em}
li+li{margin-top:4px}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
strong,b{font-weight:600}
small,.label{font-size:12px;line-height:1.5;color:var(--muted)}
code,pre,kbd{font-family:var(--mono);font-size:.92em}
hr{border:0;height:1px;margin:16px 0;background:var(--line)}
img,svg,canvas,video{display:block;max-width:100%}
svg{overflow:visible}svg text{fill:currentColor;font-family:var(--font);font-size:12px}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th{padding:6px 12px 6px 0;font-size:12px;font-weight:500;text-align:left;color:var(--muted)}
td{padding:9px 12px 9px 0;border-top:1px solid var(--line)}
.stack{display:flex;flex-direction:column;gap:var(--gap,16px)}
.row{display:flex;align-items:center;gap:var(--gap,12px);flex-wrap:wrap}
.split{display:flex;align-items:center;justify-content:space-between;gap:var(--gap,16px)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(var(--min,150px),1fr));gap:var(--gap,10px)}
.grow{flex:1;min-width:0}
.tile{padding:14px 16px;border-radius:14px;background:var(--tile)}
.muted{color:var(--muted)}
.num{font-size:28px;line-height:1.15;font-weight:600;letter-spacing:-.022em;font-variant-numeric:tabular-nums}
.num.big{font-size:44px;line-height:1.05;letter-spacing:-.032em}
.tag{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 9px;border-radius:11px;background:color-mix(in srgb,var(--c,var(--fg)) 13%,transparent);color:var(--c,var(--fg));font-size:12px;font-weight:500;white-space:nowrap}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--c,var(--fg));flex:none}
.bar{height:6px;border-radius:3px;background:color-mix(in srgb,var(--fg) 9%,transparent);overflow:hidden}
.bar>*{display:block;height:100%;border-radius:3px;background:var(--c,var(--fg));transition:width .4s cubic-bezier(.2,.8,.2,1)}
button{font:500 13px/1 var(--font);color:var(--fg);height:30px;padding:0 14px;border:0;border-radius:15px;background:color-mix(in srgb,var(--fg) 8%,transparent);cursor:pointer;transition:background .15s}
button:hover{background:color-mix(in srgb,var(--fg) 13%,transparent)}
button.on,button[aria-pressed=true]{background:var(--accent);color:var(--accent-fg)}
button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid color-mix(in srgb,var(--fg) 45%,transparent);outline-offset:2px}
input:not([type]),input[type=text],input[type=number],input[type=search],select{font:13px var(--font);color:var(--fg);height:34px;padding:0 12px;border:1px solid var(--line);border-radius:12px;background:transparent}
input[type=range]{-webkit-appearance:none;appearance:none;width:100%;height:22px;margin:0;background:transparent;cursor:pointer}
input[type=range]::-webkit-slider-runnable-track{height:6px;border-radius:3px;background:linear-gradient(to right,var(--c,var(--fg)) var(--at,50%),color-mix(in srgb,var(--fg) 12%,transparent) var(--at,50%))}
input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:20px;height:20px;margin-top:-7px;border-radius:50%;background:#fff;box-shadow:0 0 0 .5px rgba(0,0,0,.12),0 2px 6px rgba(0,0,0,.22)}
@media(prefers-reduced-motion:no-preference){
@keyframes rise{from{opacity:0;transform:translateY(6px)}}
body>*,.rise>*{animation:rise .42s cubic-bezier(.2,.8,.2,1) backwards}
.rise>:nth-child(2){animation-delay:.05s}.rise>:nth-child(3){animation-delay:.1s}.rise>:nth-child(4){animation-delay:.15s}.rise>:nth-child(n+5){animation-delay:.2s}
}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;

const SLIDERS = `<script>(function(){function fill(i){var a=+i.min||0,b=i.max===''?100:+i.max;i.style.setProperty('--at',((i.value-a)/(b-a||1)*100)+'%')}
document.querySelectorAll('input[type=range]').forEach(function(i){fill(i);i.addEventListener('input',function(){fill(i)})})})()</script>`;

const LETTERING = `<script>(function(){function fit(svg){var width=svg.viewBox.baseVal&&svg.viewBox.baseVal.width,largest=0;if(!width)return;svg.querySelectorAll('text').forEach(function(text){largest=Math.max(largest,parseFloat(getComputedStyle(text).fontSize))});if(!largest)return;svg.style.maxWidth='min(100%,'+Math.round(width*Math.max(1,16/largest))+'px)';svg.style.marginInline='auto'}
function all(){document.querySelectorAll('svg[viewBox]').forEach(fit)}all();new MutationObserver(all).observe(document.body,{childList:true,subtree:true})})()</script>`;

const STREAM_VISIBLE_ELEMENT = /<(?:svg|img|canvas|hr|input|table|div|p|span|h[1-6]|ul|ol|li|button)\b/i;

function isTagNameBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === ">" || ch === "/" || /\s/.test(ch);
}

function findTagOpen(lower: string, tag: string, fromIndex: number): number {
  const prefix = `<${tag}`;
  let idx = lower.indexOf(prefix, fromIndex);
  while (idx !== -1) {
    if (isTagNameBoundary(lower[idx + prefix.length])) return idx;
    idx = lower.indexOf(prefix, idx + prefix.length);
  }
  return -1;
}

function findTagCloseEnd(lower: string, tag: string, fromIndex: number): number {
  const prefix = `</${tag}`;
  let idx = lower.indexOf(prefix, fromIndex);
  while (idx !== -1) {
    if (isTagNameBoundary(lower[idx + prefix.length])) {
      const gt = lower.indexOf(">", idx + prefix.length);
      return gt === -1 ? lower.length : gt + 1;
    }
    idx = lower.indexOf(prefix, idx + prefix.length);
  }
  return -1;
}

function stripTagBlocks(input: string, tag: string, dropUnclosed: boolean): string {
  let current = input;
  for (;;) {
    const lower = current.toLowerCase();
    let out = "";
    let cursor = 0;
    let changed = false;
    while (cursor < current.length) {
      const open = findTagOpen(lower, tag, cursor);
      if (open === -1) break;
      const closeEnd = findTagCloseEnd(lower, tag, open + tag.length + 1);
      if (closeEnd === -1) {
        if (!dropUnclosed) break;
        out += current.slice(cursor, open);
        cursor = current.length;
        changed = true;
        break;
      }
      out += current.slice(cursor, open);
      cursor = closeEnd;
      changed = true;
    }
    if (!changed) return current;
    out += current.slice(cursor);
    current = out;
  }
}

function stripUnclosedTag(input: string, tag: string): string {
  const lower = input.toLowerCase();
  let cursor = 0;
  while (cursor < input.length) {
    const open = findTagOpen(lower, tag, cursor);
    if (open === -1) return input;
    const closeEnd = findTagCloseEnd(lower, tag, open + tag.length + 1);
    if (closeEnd === -1) return input.slice(0, open);
    cursor = closeEnd;
  }
  return input;
}

function stripUnclosedComment(input: string): string {
  let cursor = 0;
  while (cursor < input.length) {
    const open = input.indexOf("<!--", cursor);
    if (open === -1) return input;
    const close = input.indexOf("-->", open + 4);
    if (close === -1) return input.slice(0, open);
    cursor = close + 3;
  }
  return input;
}

function stripTrailingPartialTag(input: string): string {
  const lastOpen = input.lastIndexOf("<");
  if (lastOpen !== -1 && input.indexOf(">", lastOpen) === -1) {
    return input.slice(0, lastOpen);
  }
  return input;
}

function hasVisibleText(input: string): boolean {
  let depth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "<") {
      depth += 1;
    } else if (ch === ">") {
      if (depth > 0) depth -= 1;
    } else if (depth === 0 && !/\s/.test(ch)) {
      return true;
    }
  }
  return false;
}

export function streamingWidgetHtml(rawHtml: string): string | null {
  const cleaned = stripTrailingPartialTag(
    stripUnclosedTag(stripUnclosedComment(stripTagBlocks(rawHtml, "script", true)), "style"),
  ).trim();
  if (!cleaned) return null;
  const visible = stripTagBlocks(cleaned, "style", false).trim();
  if (!visible) return null;
  if (STREAM_VISIBLE_ELEMENT.test(visible)) return cleaned;
  return hasVisibleText(visible) ? cleaned : null;
}

export function widgetDocument(source: string, colors: WidgetColors, dark: boolean, opened = false): string {
  const vars = [
    ["scheme", dark ? "dark" : "light"],
    ["ground", colors.ground],
    ["fg", colors.foreground],
    ["muted", colors.muted],
    ["tile", colors.tile],
    ["line", colors.line],
    ["accent", colors.accent],
    ["accent-fg", colors.accentForeground],
    ["font", "-apple-system,BlinkMacSystemFont,'Segoe UI Variable','Segoe UI','PingFang SC','Microsoft YaHei UI',sans-serif"],
    ["mono", "ui-monospace,'SF Mono',Menlo,Consolas,monospace"],
    ...colors.series.map((color, i) => [`c${i + 1}`, color]),
  ]
    .map(([name, value]) => `--${name}:${value}`)
    .join(";");
  const kit = widgetKitFor(source);
  const layout = opened ? "body{max-width:760px;margin:0 auto;padding:28px;overflow:visible}" : "";
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{${vars}}${SHEET}${kit.style}${layout}</style><body>${kit.before}${source}${SLIDERS}${LETTERING}</body>`;
}
