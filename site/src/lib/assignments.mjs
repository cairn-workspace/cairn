import { AGENTS } from './agents.mjs';
import { brandImages } from './site-icons.mjs';
import { assignments } from './work-example.mjs';

export { assignments };

export function renderAssignments(zh) {
  const local = (pair) => pair[zh ? 1 : 0];
  const owner = (id) => AGENTS.find(agent=>agent.id===id).name;
  const controls = assignments.map(({id,request})=>{
    const icon = `<svg class="agent" viewBox="0 0 24 24" aria-hidden="true">${brandImages(id)}</svg>`;
    const button = `<button class="owner" type="button" aria-controls="result-${id}" aria-expanded="false">${icon}${owner(id)}</button>`;
    return `<span class="assignment">${button}${zh ? local(request) : ' · ' + local(request)}</span>`;
  }).join('');
  const results = assignments.map(({id,answer,artifact}) =>
    `<div id="result-${id}" class="result" hidden><strong>${owner(id)} · ${local(artifact)}</strong><div>${local(answer)}</div></div>`
  ).join('');
  return `<div class="assignments"><div class="requests">${controls}</div>
    <div aria-live="polite">${results}</div></div>`;
}
