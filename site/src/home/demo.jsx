import '@/styles/fonts.css';
import '@/styles/motion.css';
import '@/styles/app.css';
import './surface.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MessageBubble } from '@/components/chat/message-bubble';
import { Message, MessageContent } from '@/components/ui/message';
import { Button } from '@/components/ui/button';
import { Check, FileText } from 'lucide-react';

const host = window.frameElement;
const root = createRoot(document.getElementById('root'));
const names = ['Claude Code', 'Codex', 'OpenCode'];
const symbols = names.map((name) =>
  parent.document.querySelector('#catalog [data-name="' + name + '"] use').getAttribute('href'),
);
const defs = document.getElementById('symbols');
for (const id of symbols) defs.append(parent.document.querySelector(id).cloneNode(true));
const send = (action) => host.dispatchEvent(new CustomEvent('intent', { detail: { action } }));
const l = (en, zh) => (document.documentElement.lang === 'en' ? en : zh);
function Icon({ id }) {
  return (
    <svg className="agent" aria-hidden="true">
      <use href={symbols[id]} />
    </svg>
  );
}
function Name({ id }) {
  return (
    <span className="person">
      <Icon id={id} />
      {names[id]}
    </span>
  );
}
function Setup({ s }) {
  const data = [
    [
      'AGENTS.md',
      l('Run sync tests before merging.', '合并前跑一次同步测试。'),
      '+ pnpm test sync',
    ],
    [
      'release-notes/SKILL.md',
      l('Save my release checklist as a skill.', '把发布检查表保存成技能。'),
      '+ group changes by feature',
    ],
    [
      'GitHub MCP',
      l('Only allow reading issues in Notes.', '只允许读取 Notes 的议题。'),
      '+ Notes / issues · read',
    ],
  ][s.tab];
  return (
    <div className="sample">
      <div className="line">
        <Message align="end">
          <MessageContent className="w-fit max-w-[85%]">
            <MessageBubble side="owner">{data[1]}</MessageBubble>
          </MessageContent>
        </Message>
      </div>
      <div className="patch">
        <div className="file">
          <FileText size={15} />
          {data[0]}
        </div>
        <pre>
          <div className="add">{data[2]}</div>
        </pre>
      </div>
      <div className="sync">
        {names.map((name, i) => (
          <div key={name}>
            <Name id={i} />
            {i < s.sent ? <Check size={15} /> : <span>···</span>}
          </div>
        ))}
      </div>
      <div className="receipt">
        {s.sent === 3 ? (
          <>
            <Check size={15} />
            {l('Applied', '已应用')}
            <Button variant="link" onClick={() => send('undo')}>
              {l('Undo', '撤销')}
            </Button>
          </>
        ) : s.manual ? (
          <Button variant="link" onClick={() => send('apply')}>
            {l('Apply to agents', '应用到助手')}
          </Button>
        ) : (
          l('Sharing with agents…', '正在同步…')
        )}
      </div>
    </div>
  );
}
window.presentState = (s) => {
  document.documentElement.classList.toggle('light', s.light);
  document.documentElement.classList.toggle('quiet', s.static);
  document.documentElement.lang = s.lang;
  root.render(<Setup s={s} key={s.tab} />);
};
host.dispatchEvent(new Event('ready'));
