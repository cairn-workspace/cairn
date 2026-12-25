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

const LEGACY_SHEET = `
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
button:focus-visible,input:focus-visible,select:focus-visible,[tabindex]:focus-visible{outline:2px solid color-mix(in srgb,var(--accent) 70%,var(--fg));outline-offset:2px}
input:not([type]),input[type=text],input[type=number],input[type=search],select{font:13px var(--font);color:var(--fg);height:34px;padding:0 12px;border:1px solid var(--line);border-radius:12px;background:transparent}
input[type=range]{-webkit-appearance:none;appearance:none;width:100%;height:22px;margin:0;background:transparent;cursor:pointer}
input[type=range]::-webkit-slider-runnable-track{height:6px;border-radius:3px;background:linear-gradient(to right,var(--c,var(--fg)) var(--at,50%),color-mix(in srgb,var(--fg) 12%,transparent) var(--at,50%))}
input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:20px;height:20px;margin-top:-7px;border-radius:50%;background:#fff;box-shadow:0 0 0 .5px rgba(0,0,0,.12),0 2px 6px rgba(0,0,0,.22)}
`;

const KIT_SHEET = `
.head{display:flex;flex-direction:column;gap:2px}
.title{font-size:17px;line-height:1.35;font-weight:600;letter-spacing:-.01em;text-wrap:balance;color:var(--fg)}
.sub{font-size:12.5px;line-height:1.45;color:var(--muted)}
.footnote,.foot{font-size:11.5px;line-height:1.45;color:var(--muted);margin-top:8px}
.hi{color:var(--c,var(--accent))}
.seg{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:10px;background:color-mix(in srgb,var(--fg) 7%,transparent);max-width:100%;flex-wrap:wrap}
.seg button{height:26px;padding:0 11px;border-radius:7px;background:transparent;color:var(--muted);font-size:12.5px;font-weight:500}
.seg button:hover{background:color-mix(in srgb,var(--fg) 6%,transparent);color:var(--fg)}
.seg button.on,.seg button[aria-selected=true],.seg button[aria-pressed=true]{background:var(--ground);color:var(--fg);box-shadow:0 1px 2px rgba(0,0,0,.12)}
:root[data-dark="1"] .seg button.on,:root[data-dark="1"] .seg button[aria-selected=true],:root[data-dark="1"] .seg button[aria-pressed=true]{background:color-mix(in srgb,var(--fg) 15%,var(--ground));box-shadow:none}
.rows{display:flex;flex-direction:column;font-variant-numeric:tabular-nums}
.rows .r{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:6px 14px;padding:9px 0;border-top:1px solid var(--line)}
.rows .r:first-child{border-top:0;padding-top:2px}
.rows .k{font-size:13.5px;color:var(--fg);min-width:0}
.rows .meta{display:block;font-size:12px;color:var(--muted);margin-top:1px}
.rows .v{font-size:13.5px;font-weight:600;color:var(--fg);text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.rows .r.hi .k,.rows .r.hi .v{color:var(--c,var(--accent))}
.figures{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(130px,100%),1fr));gap:10px 14px;font-variant-numeric:tabular-nums}
.fig{display:flex;flex-direction:column;gap:2px;padding:10px 12px;border-radius:12px;background:var(--tile);min-width:0}
.fig.hi{background:color-mix(in srgb,var(--c,var(--accent)) 11%,var(--tile))}
.fig-label{font-size:12px;line-height:1.35;color:var(--muted)}
.fig-val{font-size:22px;line-height:1.18;font-weight:600;letter-spacing:-.02em;color:var(--fg);font-variant-numeric:tabular-nums}
.fig.hi .fig-val{color:var(--c,var(--accent))}
.fig-delta{font-size:12px;line-height:1.35;color:var(--muted)}
.chips{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.chip{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 10px;border-radius:999px;background:color-mix(in srgb,var(--fg) 7%,transparent);color:var(--fg);font-size:12px;font-weight:500;white-space:nowrap}
.chip.hi,.chip.on{background:color-mix(in srgb,var(--c,var(--accent)) 15%,transparent);color:var(--c,var(--accent))}
.ico{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none;vertical-align:-2px;color:currentColor}
.ico svg{width:14px;height:14px;display:block}
.chart{display:flex;flex-direction:column;gap:8px;outline:none;border-radius:10px}
.chart-readout{display:flex;align-items:baseline;justify-content:space-between;gap:12px;min-height:22px;font-size:12.5px;font-variant-numeric:tabular-nums}
.chart-readout-k{color:var(--muted);font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chart-readout-v{color:var(--fg);font-weight:600;white-space:nowrap}
.chart-readout-v.hi{color:var(--c,var(--accent))}
.chart-stage{position:relative;width:100%}
.chart-stage svg{width:100%;height:auto;display:block;overflow:visible}
.chart-hit{cursor:pointer}
@media(max-width:440px){
body{font-size:13.5px}
.title{font-size:16px}
.fig-val{font-size:20px}
.figures{grid-template-columns:repeat(auto-fit,minmax(min(110px,100%),1fr));gap:8px}
.rows .r{gap:4px 10px;padding:8px 0}
.split{flex-wrap:wrap;gap:8px}
}
@media(prefers-reduced-motion:no-preference){
@keyframes rise{from{opacity:0;transform:translateY(6px)}}
body>*,.rise>*{animation:rise .42s cubic-bezier(.2,.8,.2,1) backwards}
.rise>:nth-child(2){animation-delay:.05s}.rise>:nth-child(3){animation-delay:.1s}.rise>:nth-child(4){animation-delay:.15s}.rise>:nth-child(n+5){animation-delay:.2s}
}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;

const KIT_SCRIPT_HEAD = `<script>(function(){
var ICONS={
  up:'<path d="M8 12.5V3.5M4 7.5L8 3.5l4 4"/>',
  down:'<path d="M8 3.5v9M4 8.5l4 4 4-4"/>',
  right:'<path d="M3.5 8h9M8.5 4l4 4-4 4"/>',
  check:'<path d="M3 8.5l3.2 3.2L13 4.8"/>',
  x:'<path d="M4 4l8 8M12 4l-8 8"/>',
  alert:'<path d="M8 2.5L14 13H2L8 2.5zM8 6.5v3M8 11.2h.01"/>',
  info:'<circle cx="8" cy="8" r="5.5"/><path d="M8 7.2v3.6M8 5.2h.01"/>',
  clock:'<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.2 1.3"/>',
  spark:'<path d="M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z"/>',
  dot:'<circle cx="8" cy="8" r="3.5" fill="currentColor" stroke="none"/>',
  search:'<circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2L13.5 13.5"/>',
  lock:'<rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7"/>',
  link:'<path d="M6.5 9.5l3-3M5 11a2.5 2.5 0 0 1 0-3.5l1.5-1.5a2.5 2.5 0 0 1 3.5 0M11 5a2.5 2.5 0 0 1 0 3.5L9.5 10a2.5 2.5 0 0 1-3.5 0"/>',
  star:'<path d="M8 2.3l1.7 3.5 3.8.5-2.8 2.7.7 3.8L8 11l-3.4 1.8.7-3.8-2.8-2.7 3.8-.5z"/>',
  bolt:'<path d="M9 2L4 8.8h4L7 14l5-6.8H8z"/>',
  chart:'<path d="M3 13V8M8 13V4M13 13V6"/>'
};
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function fmtVal(v,unit){var n=Number(v);var s=Number.isFinite(n)?(Math.abs(n)>=1000?n.toLocaleString():String(n)):String(v);return unit?(s+' '+unit):s}
function fillRange(i){var a=+i.min||0,b=i.max===''?100:+i.max;i.style.setProperty('--at',((i.value-a)/(b-a||1)*100)+'%')}
function initIcons(root){
  root.querySelectorAll('[data-ico]').forEach(function(el){
    var body=ICONS[el.getAttribute('data-ico')||''];
    if(!body)return;
    el.classList.add('ico');
    el.setAttribute('aria-hidden','true');
    el.innerHTML='<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'+body+'</svg>';
  });
}
function initSegs(root){
  root.querySelectorAll('.seg').forEach(function(seg){
    var btns=Array.prototype.slice.call(seg.querySelectorAll('button'));
    if(!btns.length)return;
    seg.setAttribute('role','tablist');
    function select(idx,focus){
      idx=(idx+btns.length)%btns.length;
      btns.forEach(function(b,i){
        var on=i===idx;
        b.classList.toggle('on',on);
        b.setAttribute('role','tab');
        b.setAttribute('aria-selected',String(on));
        b.setAttribute('tabindex',on?'0':'-1');
        var target=b.getAttribute('data-panel')||b.getAttribute('aria-controls');
        if(target){
          var panel=document.getElementById(target)||document.querySelector('[data-panel-id="'+target+'"]');
          if(panel)panel.hidden=!on;
        }
      });
      if(focus)btns[idx].focus();
      seg.dispatchEvent(new CustomEvent('change',{detail:{index:idx,value:btns[idx].getAttribute('data-value')||btns[idx].textContent}}));
    }
    var initial=btns.findIndex(function(b){return b.classList.contains('on')||b.getAttribute('aria-selected')==='true'||b.getAttribute('aria-pressed')==='true'});
    select(initial>=0?initial:0,false);
    btns.forEach(function(b,i){
      b.addEventListener('click',function(){select(i,false)});
      b.addEventListener('keydown',function(e){
        if(e.key==='ArrowRight'){e.preventDefault();select(i+1,true)}
        else if(e.key==='ArrowLeft'){e.preventDefault();select(i-1,true)}
        else if(e.key==='Home'){e.preventDefault();select(0,true)}
        else if(e.key==='End'){e.preventDefault();select(btns.length-1,true)}
      });
    });
  });
}
`;

const KIT_SCRIPT_TAIL = `
function renderChart(el,kind,cfg){
  var data=Array.isArray(cfg.data)?cfg.data:[];
  if(!data.length)return;
  var unit=cfg.unit||'';
  var fmt=typeof cfg.format==='function'?cfg.format:function(d){return fmtVal(d.value,unit)};
  var hiIdx=data.findIndex(function(d){return Boolean(d.hi)});
  var active=hiIdx>=0?hiIdx:data.length-1;
  var W=640,H=Number(cfg.height)||170,padL=10,padR=10,padT=14,padB=28;
  var plotW=W-padL-padR,plotH=H-padT-padB;
  var vals=data.map(function(d){return Number(d.value)||0});
  var maxV=Math.max.apply(null,vals.concat([0]));
  var minV=kind==='line'?Math.min.apply(null,vals.concat([maxV])):0;
  if(maxV===minV){maxV=minV+1}
  el.classList.add('chart');
  el.setAttribute('tabindex','0');
  el.setAttribute('role','group');
  if(!el.getAttribute('aria-label'))el.setAttribute('aria-label',kind==='line'?'Interactive line chart':'Interactive bar chart');
  el.innerHTML='<div class="chart-readout"><span class="chart-readout-k"></span><span class="chart-readout-v"></span></div><div class="chart-stage"></div>';
  var rk=el.querySelector('.chart-readout-k');
  var rv=el.querySelector('.chart-readout-v');
  var stage=el.querySelector('.chart-stage');
  function draw(){
    var cur=data[active];
    rk.textContent=cur.label+(cur.note?' · '+cur.note:'');
    rv.textContent=fmt(cur);
    rv.classList.toggle('hi',Boolean(cur.hi));
    var parts=['<svg viewBox="0 0 '+W+' '+H+'">'];
    parts.push('<line x1="'+padL+'" y1="'+(padT+plotH)+'" x2="'+(W-padR)+'" y2="'+(padT+plotH)+'" stroke="var(--line)" stroke-width="1"/>');
    var step=data.length>1?plotW/(kind==='line'?data.length-1:data.length):plotW;
    if(kind==='bar'){
      var bw=Math.max(10,Math.min(48,step*0.62));
      data.forEach(function(d,i){
        var v=Number(d.value)||0;
        var h=Math.max(2,((v-minV)/(maxV-minV))*plotH);
        var x=padL+i*step+(step-bw)/2;
        var y=padT+plotH-h;
        var isAct=i===active;
        var fill=d.hi||isAct?'var(--c,var(--accent))':'color-mix(in srgb,var(--fg) 26%,transparent)';
        var op=isAct?'1':(d.hi?'0.92':'0.82');
        parts.push('<g class="chart-hit" data-i="'+i+'">');
        parts.push('<rect x="'+(padL+i*step)+'" y="'+padT+'" width="'+step+'" height="'+(plotH+padB)+'" fill="transparent"/>');
        parts.push('<rect x="'+x.toFixed(1)+'" y="'+y.toFixed(1)+'" width="'+bw.toFixed(1)+'" height="'+h.toFixed(1)+'" rx="4" fill="'+fill+'" opacity="'+op+'"/>');
        if(isAct)parts.push('<rect x="'+(x-2).toFixed(1)+'" y="'+(y-2).toFixed(1)+'" width="'+(bw+4).toFixed(1)+'" height="'+(h+4).toFixed(1)+'" rx="6" fill="none" stroke="var(--c,var(--accent))" stroke-width="1.5" opacity="0.5"/>');
        if(data.length<=10||i===0||i===data.length-1||isAct){
          parts.push('<text x="'+(x+bw/2).toFixed(1)+'" y="'+(H-8)+'" text-anchor="middle" fill="'+(isAct?'var(--fg)':'var(--muted)')+'" font-weight="'+(isAct?'600':'400')+'">'+esc(d.label)+'</text>');
        }
        parts.push('</g>');
      });
    }else{
      var pts=data.map(function(d,i){
        var v=Number(d.value)||0;
        var x=data.length===1?padL+plotW/2:padL+i*step;
        var y=padT+plotH-((v-minV)/(maxV-minV))*plotH;
        return{x:x,y:y,d:d,i:i};
      });
      var dPath=pts.map(function(p,i){return(i===0?'M':'L')+p.x.toFixed(1)+' '+p.y.toFixed(1)}).join(' ');
      parts.push('<path d="'+dPath+'" fill="none" stroke="color-mix(in srgb,var(--fg) 45%,transparent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>');
      var ap=pts[active];
      parts.push('<line x1="'+ap.x.toFixed(1)+'" y1="'+padT+'" x2="'+ap.x.toFixed(1)+'" y2="'+(padT+plotH)+'" stroke="var(--line)" stroke-dasharray="3 3"/>');
      pts.forEach(function(p){
        var isAct=p.i===active;
        var col=p.d.hi||isAct?'var(--c,var(--accent))':'var(--fg)';
        var r=isAct?5:p.d.hi?4.2:2.8;
        var hitW=data.length>1?step:plotW;
        parts.push('<g class="chart-hit" data-i="'+p.i+'">');
        parts.push('<rect x="'+(p.x-hitW/2).toFixed(1)+'" y="'+padT+'" width="'+hitW.toFixed(1)+'" height="'+(plotH+padB)+'" fill="transparent"/>');
        parts.push('<circle cx="'+p.x.toFixed(1)+'" cy="'+p.y.toFixed(1)+'" r="'+r+'" fill="'+col+'" stroke="var(--ground)" stroke-width="1.5"/>');
        if(data.length<=8||p.i===0||p.i===data.length-1||isAct){
          parts.push('<text x="'+p.x.toFixed(1)+'" y="'+(H-8)+'" text-anchor="middle" fill="'+(isAct?'var(--fg)':'var(--muted)')+'" font-weight="'+(isAct?'600':'400')+'">'+esc(p.d.label)+'</text>');
        }
        parts.push('</g>');
      });
    }
    parts.push('</svg>');
    stage.innerHTML=parts.join('');
    stage.querySelectorAll('.chart-hit').forEach(function(g){
      var idx=Number(g.getAttribute('data-i'));
      g.addEventListener('pointerenter',function(){if(active!==idx){active=idx;draw()}});
      g.addEventListener('click',function(){active=idx;draw()});
    });
  }
  el.addEventListener('keydown',function(e){
    if(e.key==='ArrowRight'){e.preventDefault();active=(active+1)%data.length;draw()}
    else if(e.key==='ArrowLeft'){e.preventDefault();active=(active-1+data.length)%data.length;draw()}
    else if(e.key==='Home'){e.preventDefault();active=0;draw()}
    else if(e.key==='End'){e.preventDefault();active=data.length-1;draw()}
  });
  draw();
}
function initCharts(root){
  root.querySelectorAll('[data-chart]').forEach(function(el){
    var kind=el.getAttribute('data-chart');
    if(kind!=='bar'&&kind!=='line')return;
    var raw=el.getAttribute('data-data');
    if(!raw)return;
    try{
      var data=JSON.parse(raw);
      renderChart(el,kind,{data:data,unit:el.getAttribute('data-unit')||'',height:Number(el.getAttribute('data-height'))||170});
    }catch(e){}
  });
}
window.Widget={
  bar:function(el,cfg){renderChart(el,'bar',cfg)},
  line:function(el,cfg){renderChart(el,'line',cfg)},
  icons:ICONS
};
document.querySelectorAll('input[type=range]').forEach(function(i){fillRange(i);i.addEventListener('input',function(){fillRange(i)})});
initIcons(document);
initSegs(document);
initCharts(document);
})()</script>`;

export function widgetDocument(
  source: string,
  colors: WidgetColors,
  dark: boolean,
  opened = false,
): string {
  const vars = [
    ["scheme", dark ? "dark" : "light"],
    ["ground", colors.ground],
    ["fg", colors.foreground],
    ["muted", colors.muted],
    ["tile", colors.tile],
    ["line", colors.line],
    ["accent", colors.accent],
    ["accent-fg", colors.accentForeground],
    [
      "font",
      "-apple-system,BlinkMacSystemFont,'Segoe UI Variable','Segoe UI','PingFang SC','Microsoft YaHei UI',sans-serif",
    ],
    ["mono", "ui-monospace,'SF Mono',Menlo,Consolas,monospace"],
    ...colors.series.map((color, i) => [`c${i + 1}`, color]),
  ]
    .map(([name, value]) => `--${name}:${value}`)
    .join(";");
  const layout = opened
    ? "body{max-width:760px;margin:0 auto;padding:28px;overflow:visible}"
    : "";
  const rootAttr = dark ? ' data-dark="1"' : "";
  return `<!doctype html><html${rootAttr}><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{${vars}}${LEGACY_SHEET}${KIT_SHEET}${layout}</style><body>${source}${KIT_SCRIPT_HEAD}${KIT_SCRIPT_TAIL}</body></html>`;
}
