import { GLYPHS } from "../ui/glyph-registry";

const STYLE = `
:root{--quiet:color-mix(in srgb,var(--fg) 28%,var(--ground));--soft:color-mix(in srgb,var(--fg) 6%,var(--ground));--hair:color-mix(in srgb,var(--fg) 10%,transparent);--good:light-dark(#2b7d4f,#5cc083);--bad:light-dark(#bf4a45,#e07d77)}
body{font-size:13px;line-height:20px}
.k-title{font-size:14px;line-height:20px;font-weight:500;text-wrap:balance}
.k-sub{margin-top:2px;font-size:12px;line-height:18px;color:var(--muted)}
.k-head{margin-bottom:14px}
.k-section{margin:18px 0 8px;font-size:13px;line-height:20px;font-weight:500}
.k-foot{margin-top:12px;font-size:11px;line-height:16px;color:var(--muted)}
.k-good{color:var(--good)}.k-bad{color:var(--bad)}
.k-num{font-variant-numeric:tabular-nums}
.k-icon{display:inline-block;width:16px;height:16px;flex:none;fill:none;vertical-align:-3px}
.k-stage{display:flex;align-items:center;justify-content:center;min-height:76px;padding:16px;border-radius:12px;background:var(--soft);overflow:hidden}
button.on,button[aria-pressed=true]{background:var(--soft);color:var(--fg)}
.k-seg{position:relative;display:inline-flex;max-width:100%;gap:2px;padding:2px;border-radius:9px;background:var(--soft);isolation:isolate;overflow-x:auto;scrollbar-width:none}
.k-seg button{flex:none;height:26px;padding:0 11px;border-radius:7px;background:none;color:var(--muted);font-size:12px}
.k-seg button:hover,.k-seg button[aria-selected=true]{background:none;color:var(--fg)}
.k-seg i{position:absolute;z-index:-1;top:2px;left:0;height:26px;border-radius:7px;background:light-dark(#fff,color-mix(in srgb,var(--fg) 16%,var(--ground)));box-shadow:0 0 0 .5px var(--hair),0 1px 2px rgba(0,0,0,.08);transition:transform .22s cubic-bezier(.2,.8,.2,1),width .22s cubic-bezier(.2,.8,.2,1)}
.k-rows{display:flex;flex-direction:column}
.k-row{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:12px;width:100%;padding:9px 10px;border-bottom:1px solid var(--hair);font-size:13px;line-height:20px}
.k-row:last-child{border-bottom:0}
div.k-row{padding-left:0;padding-right:0}
button.k-row{height:auto;border-radius:0;background:none;text-align:left;cursor:pointer}
button.k-row:hover{background:color-mix(in srgb,var(--fg) 3%,transparent)}
button.k-row[aria-selected=true]{background:var(--soft)}
button.k-row:focus-visible{outline:2px solid var(--quiet);outline-offset:-2px}
.k-row>.k-n{width:14px;flex:none;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.k-row>.k-main{flex:1;min-width:0}
.k-main>b{display:block;font-weight:500}.k-main>small{display:block;font-size:12px;line-height:16px;color:var(--muted)}
.k-row>.k-end{flex:none;font-size:12px;color:var(--muted);text-align:right;font-variant-numeric:tabular-nums}
.k-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-top:14px}
.k-stat{padding:10px 12px;border-radius:10px;box-shadow:inset 0 0 0 1px var(--hair)}
.k-stat span,.k-stat small{display:block;font-size:12px;line-height:18px;color:var(--muted)}
.k-stat b{display:block;font-size:20px;line-height:26px;font-weight:500;letter-spacing:-.01em;font-variant-numeric:tabular-nums}
.k-switch{position:relative;flex:none;width:38px;height:22px;padding:0;border-radius:11px;background:color-mix(in srgb,var(--fg) 18%,var(--ground));transition:background .2s}
.k-switch:hover{background:color-mix(in srgb,var(--fg) 22%,var(--ground))}
.k-switch::after{content:"";position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .2s cubic-bezier(.2,.8,.2,1)}
.k-switch[aria-checked=true]{background:var(--c3)}.k-switch[aria-checked=true]::after{transform:translateX(16px)}
.k-chip{display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;border-radius:6px;box-shadow:inset 0 0 0 1px var(--hair);font-size:12px;color:var(--muted);white-space:nowrap}
.k-key{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted)}
.k-key::before{content:"";width:8px;height:8px;border-radius:2.5px;background:var(--c,var(--quiet))}
.k-chart{outline:0}
.k-read{min-height:20px;margin-bottom:8px;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.k-read b{margin-left:8px;font-weight:500;color:var(--fg)}
.k-key:has(>[style*="--c:"])::before{display:none}.k-key>[style*="--c:"]{display:inline-flex;align-items:center;gap:6px;margin-right:8px}.k-key>[style*="--c:"]::before{content:"";width:8px;height:8px;border-radius:2.5px;background:var(--c)}
.k-read .k-key{margin-left:12px}
.k-plot{position:relative;margin-left:var(--axis)}
.k-grid{position:absolute;left:0;right:0;border-top:1px solid var(--hair)}
.k-grid span{position:absolute;right:100%;top:-8px;margin-right:7px;font-size:11px;line-height:16px;color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.k-cols{position:absolute;inset:0;display:flex;align-items:flex-end;gap:min(2px,.4%)}
.k-cols>div{flex:1;min-width:0;height:100%;display:flex;align-items:flex-end;justify-content:center}
.k-cols i{display:block;width:100%;max-width:56px;border-radius:2.5px 2.5px 0 0;background:var(--quiet)}
.k-cols .hot i{background:var(--c1)}
.k-cols .partial i{background:none;border:1px dashed var(--quiet);border-bottom:0}
.k-cols .partial.hot i{border-color:var(--c1)}
.k-cols .on i{outline:1px solid var(--fg);outline-offset:1px}
.k-chart:focus-visible .on i{outline-width:2px}
.k-lines{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.k-lines path{fill:none;stroke:var(--c,var(--quiet));stroke-width:1.75;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}
.k-at{position:absolute;top:0;bottom:0;border-left:1px solid var(--hair)}
.k-at u{position:absolute;left:-4.5px;width:8px;height:8px;margin-bottom:-4px;border-radius:50%;background:var(--c,var(--quiet));box-shadow:0 0 0 1.5px var(--ground)}
.k-mark{position:absolute;top:0;bottom:0;border-left:1px dashed var(--quiet)}
.k-mark span{position:absolute;top:-2px;left:6px;font-size:11px;line-height:16px;color:var(--muted);white-space:nowrap}
.k-mark.back span{left:auto;right:6px}
.lined .k-plot,.lined .k-x{margin-right:6px}
.k-x{position:relative;display:flex;gap:2px;margin:6px 0 0 var(--axis);font-size:11px;line-height:15px;color:var(--muted)}
.k-x div{min-width:0;padding-top:4px;border-top:1px solid var(--hair);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.k-x b{display:block;font-size:12px;line-height:17px;font-weight:500;color:var(--fg);font-variant-numeric:tabular-nums}
.k-x.at{display:block;height:20px;border-top:1px solid var(--hair)}.k-x.at div{position:absolute;top:4px;padding:0;border:0;transform:translateX(-50%)}.k-x.at div:first-child{transform:none}.k-x.at div:not(:first-child)[style="left:100%"]{transform:translateX(-100%)}
.k-x.ends{justify-content:space-between;padding-top:4px;border-top:1px solid var(--hair)}.k-x.ends div{padding:0;border:0}
`;

const SCRIPT = `
(function(){
function esc(v){var d=document.createElement('i');d.textContent=v==null?'':String(v);return d.innerHTML}
function scale(max){var raw=(max||1)/4,p=Math.pow(10,Math.floor(Math.log10(raw))),step=[1,2,2.5,5,10].map(function(k){return k*p}).find(function(k){return k>=raw*.999});return{step:step,top:Math.ceil((max||1)/step-1e-9)*step}}
function short(v){return Math.abs(v)>=1e4?+(v/1e3).toFixed(1)+'k':String(+v.toFixed(2))}
function grid(s,format){var out='';for(var v=0;v<=s.top+s.step/1e3;v+=s.step)out+='<div class="k-grid" style="bottom:'+v/s.top*100+'%"><span>'+esc(format(v))+'</span></div>';return out}
function start(el,s,o,plot,below){
  var axis=0;for(var v=0;v<=s.top;v+=s.step)axis=Math.max(axis,String((o.axis||short)(v)).length)
  el.className='k-chart';el.tabIndex=0;el.setAttribute('role','img');el.setAttribute('aria-label',o.label||document.title||'')
  el.style.setProperty('--axis',axis*6.6+10+'px')
  el.innerHTML='<div class="k-read" aria-live="polite"></div><div class="k-plot" style="height:'+(o.height||180)+'px">'+grid(s,o.axis||short)+plot+'</div>'+below
}
function steer(el,count,first,show){
  var at=first,plot=el.querySelector('.k-plot')
  function go(i){at=Math.max(0,Math.min(count-1,i));show(at)}
  plot.addEventListener('pointermove',function(e){var b=plot.getBoundingClientRect(),i=count.edge?Math.round((e.clientX-b.left)/b.width*(count-1)):Math.floor((e.clientX-b.left)/b.width*count);if(i!==at)go(i)})
  el.addEventListener('keydown',function(e){var d=e.key==='ArrowRight'?1:e.key==='ArrowLeft'?-1:0;if(d){e.preventDefault();go(at+d)}})
  go(first)
}
function marks(o,labels,edge){return(o.marks||[]).map(function(m){
  var i=typeof m.at==='number'?m.at:labels.indexOf(m.at);if(i<0||i>labels.length-(edge?1:0))return''
  var x=edge?(labels.length>1?i/(labels.length-1)*100:50):i/labels.length*100
  return'<div class="k-mark'+(x>60?' back':'')+'" style="left:'+x+'%"><span>'+esc(m.label)+'</span></div>'}).join('')}
function groupsOf(items){var out=[];items.forEach(function(d){if(d.group==null)return;var l=out[out.length-1];if(l&&l.name===d.group){l.n++;l.sum+=+d.value||0}else out.push({name:d.group,n:1,sum:+d.value||0})});return out}
window.Cairn={
bars:function(el,o){
  var items=o.items,format=o.format||function(v){return v.toLocaleString()},s=scale(Math.max.apply(null,items.map(function(d){return +d.value||0}))),groups=groupsOf(items)
  var below=groups.length?'<div class="k-x">'+groups.map(function(g){return'<div style="flex:'+g.n+' 1 0"><b>'+g.sum.toLocaleString()+'</b>'+esc(g.name)+'</div>'}).join('')+'</div>'
    :items.length<=12?'<div class="k-x">'+items.map(function(d){return'<div style="flex:1 1 0;text-align:center">'+esc(d.label)+'</div>'}).join('')+'</div>'
    :'<div class="k-x ends"><div>'+esc(items[0].label)+'</div><div>'+esc(items[items.length-1].label)+'</div></div>'
  start(el,s,o,'<div class="k-cols">'+items.map(function(d){return'<div class="'+(d.hot?'hot ':'')+(d.partial?'partial':'')+'"><i style="height:'+(+d.value||0)/s.top*100+'%"></i></div>'}).join('')+'</div>'+marks(o,items.map(function(d){return d.label}),false),below)
  var cols=el.querySelectorAll('.k-cols>div'),read=el.querySelector('.k-read'),first=items.findIndex(function(d){return d.hot});
  items.forEach(function(d,i){if(d.hot&&d.value>items[first].value)first=i})
  steer(el,items.length,first<0?items.length-1:first,function(i){cols.forEach(function(c,k){c.classList.toggle('on',k===i)});read.innerHTML=esc(items[i].name||items[i].label)+'<b>'+esc(format(items[i].value))+'</b>'+(items[i].note?'<span class="k-key" style="--c:transparent">'+esc(items[i].note)+'</span>':'')})
},
lines:function(el,o){
  var n=o.x.length,all=[],format=o.format||function(v){return v.toLocaleString()};o.series.forEach(function(q){q.values.forEach(function(v){if(v!=null)all.push(+v)})})
  var s=scale(Math.max.apply(null,all)),colour=function(q,i){return q.color||(q.hot?'var(--c1)':o.series.some(function(z){return z.hot})?'var(--quiet)':'var(--c'+(i%7+1)+')')}
  var paths=o.series.map(function(q,i){var pen='M',d='';q.values.forEach(function(v,k){if(v==null){pen='M';return}d+=pen+(n>1?k/(n-1)*100:50)+' '+(100-v/s.top*100);pen='L'});return'<path style="--c:'+colour(q,i)+'" d="'+d+'"/>'}).join('')
  var step=Math.ceil((n-1)/5)||1
  start(el,s,o,'<svg class="k-lines" viewBox="0 0 100 100" preserveAspectRatio="none">'+paths+'</svg>'+marks(o,o.x,true)+'<div class="k-at">'+o.series.map(function(q,i){return'<u style="--c:'+colour(q,i)+'"></u>'}).join('')+'</div>','<div class="k-x at">'+o.x.map(function(t,i){return i%step?'':'<div style="left:'+(n>1?i/(n-1)*100:50)+'%">'+esc(t)+'</div>'}).join('')+'</div>')
  el.classList.add('lined')
  var at=el.querySelector('.k-at'),dots=at.querySelectorAll('u'),read=el.querySelector('.k-read'),count=new Number(n);count.edge=true
  steer(el,count,n-1,function(i){at.style.left=(n>1?i/(n-1)*100:50)+'%';dots.forEach(function(d,k){var v=o.series[k].values[i];d.style.display=v==null?'none':'';d.style.bottom=(v||0)/s.top*100+'%'});read.innerHTML=esc(o.x[i])+o.series.map(function(q,k){return'<span class="k-key" style="--c:'+colour(q,k)+'">'+esc(q.name)+'<b style="margin:0">'+(q.values[i]==null?'–':esc(format(q.values[i])))+'</b></span>'}).join('')})
}}
document.addEventListener('click',function(e){var b=e.target.closest&&e.target.closest('.k-switch');if(!b)return;b.setAttribute('aria-checked',b.getAttribute('aria-checked')!=='true');b.dispatchEvent(new CustomEvent('change',{bubbles:true,detail:{on:b.getAttribute('aria-checked')==='true'}}))})
document.addEventListener('DOMContentLoaded',function(){document.querySelectorAll('.k-seg').forEach(function(s){
  var thumb=document.createElement('i'),all=[].slice.call(s.querySelectorAll('button'));s.setAttribute('role','tablist');s.append(thumb)
  function on(){return all.find(function(b){return b.getAttribute('aria-selected')==='true'})||all[0]}
  function move(){var b=on();if(!b)return;thumb.style.width=b.offsetWidth+'px';thumb.style.transform='translateX('+b.offsetLeft+'px)'}
  function pick(b){all.forEach(function(x){x.setAttribute('aria-selected',x===b);x.tabIndex=x===b?0:-1});move()}
  all.forEach(function(b,i){b.type='button';b.setAttribute('role','tab');b.addEventListener('click',function(){pick(b);s.dispatchEvent(new CustomEvent('change',{detail:{index:i}}))})})
  s.addEventListener('keydown',function(e){var d=e.key==='ArrowRight'?1:e.key==='ArrowLeft'?-1:0;if(!d)return;e.preventDefault();var b=all[(all.indexOf(on())+d+all.length)%all.length];b.focus();b.click()})
  if(on())pick(on());new ResizeObserver(move).observe(s)
})})
})()`;

const USES_KIT = /\bk-[a-z]|\bCairn\.(?:bars|lines)\b/;

function iconsOf(source: string): string {
  const names = new Set([...source.matchAll(/#i-([a-z0-9-]+)/g)].map((match) => match[1]!));
  const symbols = [...names].flatMap((name) => (GLYPHS[name] ? [`<symbol id="i-${name}" viewBox="0 0 16 16" fill="none">${GLYPHS[name]}</symbol>`] : []));
  return symbols.length === 0 ? "" : `<svg width="0" height="0" style="position:absolute" aria-hidden="true">${symbols.join("")}</svg>`;
}

export function widgetKitFor(source: string): { style: string; before: string } {
  if (!USES_KIT.test(source)) return { style: "", before: "" };
  return { style: STYLE, before: `${iconsOf(source)}<script>${SCRIPT}</script>` };
}
