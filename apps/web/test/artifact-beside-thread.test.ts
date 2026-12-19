import { describe, expect, it } from 'vitest';
import { artifactColumns } from '../src/board/artifact/artifact-panel.js';
import { artifactFromOf, withArtifact } from '../src/board/artifact/artifact-route.js';

const BESIDE = 'flex-none w-[clamp(440px,46%,760px)]';

const target = { key: 'att-1.html', name: '首页.html' };

describe('the column beside an open file', () => {
  it('keeps the task conversation the file came from and steps the Coordinator conversation aside', () => {
    const columns = artifactColumns({
      wide: true,
      full: false,
      focus: 'artifact',
      threadBeside: true,
    });
    expect(columns.thread).toBe('');
    expect(columns.chat).toBe('hidden');
  });

  it('leaves the Coordinator conversation beside a file opened from it', () => {
    const columns = artifactColumns({
      wide: true,
      full: false,
      focus: 'artifact',
      threadBeside: false,
    });
    expect(columns.chat).toBe(BESIDE);
    expect(columns.thread).toBeNull();
  });

  it('hides both conversations in full screen and brings the task back when it ends', () => {
    expect(
      artifactColumns({ wide: true, full: true, focus: 'artifact', threadBeside: true }),
    ).toEqual({ chat: 'hidden', thread: 'hidden' });
    expect(
      artifactColumns({ wide: true, full: false, focus: 'artifact', threadBeside: true }).thread,
    ).toBe('');
  });

  it('covers the conversation with the file below 1100px, as before', () => {
    const columns = artifactColumns({
      wide: false,
      full: false,
      focus: 'artifact',
      threadBeside: true,
    });
    expect(columns.chat).toBe('hidden');
    expect(columns.thread).toBeNull();
    expect(
      artifactColumns({ wide: false, full: false, focus: 'chat', threadBeside: false }).chat,
    ).toBe('');
  });
});

describe('the conversation a file was opened from', () => {
  const open = (search: string, fromThreadId?: string | null) =>
    withArtifact(
      new URLSearchParams(search),
      target,
      fromThreadId,
    ).toString();

  it('travels in the link so a reload shows the same two columns', () => {
    const search = open('thread=todo-1&pane=tasks&tab=all', 'todo-1');
    const params = new URLSearchParams(search);
    expect(params.get('artifact')).toBe('att-1.html');
    expect(params.get('thread')).toBe('todo-1');
    expect(params.get('pane')).toBe('tasks');
    expect(params.get('tab')).toBe('all');
    expect(artifactFromOf(params)).toBe('todo-1');
  });

  it('is dropped when the file opens from the Coordinator conversation', () => {
    const params = new URLSearchParams(open('thread=todo-1&artifactFrom=todo-1', null));
    expect(artifactFromOf(params)).toBeNull();
    expect(params.get('thread')).toBe('todo-1');
  });

  it('survives a tab switch inside the panel', () => {
    const params = new URLSearchParams(open('artifactFrom=todo-1'));
    expect(artifactFromOf(params)).toBe('todo-1');
  });

  it('is cleared when the panel closes', () => {
    const params = withArtifact(
      new URLSearchParams('thread=todo-1&artifact=att-1.html&artifactFrom=todo-1'),
      null,
    );
    expect(params.get('artifact')).toBeNull();
    expect(artifactFromOf(params)).toBeNull();
    expect(params.get('thread')).toBe('todo-1');
  });
});
