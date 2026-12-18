import { cleanup, computed, effect, List, mount, signal, Text, View } from 'nsh';
import { Input } from 'nsh/base';
import { Window } from 'nsh/desktop';
import process from 'process';
import longReply from '../../web/perf/fixtures/long-reply.json';
import thinkReply from '../../web/perf/fixtures/think-reply.json';
import toolsHeavy from '../../web/perf/fixtures/tools-heavy.json';
import { color } from '../src/theme/theme.js';

interface Row {
  id: string;
  role: string;
  content: string;
}
interface TimelineEvent {
  t: number;
  ev: { type: string; [key: string]: unknown };
}
interface Fixture {
  history: Row[];
  timeline: TimelineEvent[];
}

const FIXTURES: Record<string, Fixture> = {
  'long-reply': longReply as unknown as Fixture,
  'think-reply': thinkReply as unknown as Fixture,
  'tools-heavy': toolsHeavy as unknown as Fixture,
};
const fixtureName = process.env.CAIRN_NATIVE_FIXTURE ?? 'think-reply';
const fault = process.env.CAIRN_NATIVE_GATE_FAULT ?? 'none';
const fixture = FIXTURES[fixtureName] as Fixture;

const rows = signal<Row[]>([...fixture.history]);
const thinking = signal('');
const reply = signal('');
const typing = signal(false);
const streamTick = signal(0);

const unmountedAt = new Map<string, number>();
const live = new Set<string>();
let remounts = 0;

function track(key: string): void {
  const gone = unmountedAt.get(key);
  if (gone !== undefined && Date.now() - gone < 1000) remounts += 1;
  live.add(key);
  cleanup(() => {
    live.delete(key);
    unmountedAt.set(key, Date.now());
  });
}

function MessageRow(props: { row: () => Row }) {
  const row = props.row();
  return (
    <View testID={`row-${row.id}`} style={{ padding: 10, gap: 4 }}>
      <Text style={{ fontSize: 14, color: color('ink') }}>{row.content}</Text>
    </View>
  );
}

function StreamRow() {
  track('stream-row');
  return (
    <View testID="stream-row" style={{ padding: 10, gap: 4 }}>
      <Text style={{ fontSize: 12, color: color('ink3') }}>{thinking()}</Text>
      <Text style={{ fontSize: 14, color: color('ink') }}>{reply()}</Text>
    </View>
  );
}

function Typing() {
  track('typing-row');
  return (
    <Text testID="typing-row" style={{ fontSize: 13, color: color('ink3'), padding: 10 }}>
      …
    </Text>
  );
}

const streaming = computed(() => thinking() !== '' || reply() !== '');
const footerKey = computed(() => (fault === 'remount' ? streamTick() : 0));

function busyWait(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {}
}

function apply(ev: TimelineEvent['ev']): void {
  switch (ev.type) {
    case 'message': {
      const message = ev.message as Row;
      rows.set([...rows(), message]);
      if (message.role === 'user') typing.set(true);
      else {
        thinking.set('');
        reply.set('');
        typing.set(false);
      }
      break;
    }
    case 'thinking_delta':
      typing.set(false);
      thinking.set(thinking() + String(ev.text));
      streamTick.set(streamTick() + 1);
      break;
    case 'text_delta':
      reply.set(reply() + String(ev.text));
      streamTick.set(streamTick() + 1);
      break;
    default:
      break;
  }
}

function Footer() {
  return (
    <View>
      <If when={typing()}>
        <Typing />
      </If>
      <If when={streaming()}>
        <StreamRow />
      </If>
    </View>
  );
}

function Gate() {
  if (fault === 'block') {
    effect(() => {
      streamTick();
      busyWait(40);
    });
  }
  console.error(`gate-start fixture=${fixtureName} fault=${fault}`);
  for (const entry of fixture.timeline) setTimeout(() => apply(entry.ev), entry.t);
  const last = fixture.timeline[fixture.timeline.length - 1]?.t ?? 0;
  setTimeout(
    () => console.error(`gate-done remounts=${remounts} rows=${rows().length}`),
    last + 1500,
  );
  return (
    <View testID="gate" style={{ flex: 1, backgroundColor: color('canvas') }}>
      <List
        each={rows()}
        keyExtractor={(row: Row) => row.id}
        initialScrollAtEnd
        style={{ flex: 1 }}
        footer={() => (
          <Each of={[footerKey()]} key={(k: number) => k}>
            {() => <Footer />}
          </Each>
        )}
      >
        {(row) => <MessageRow row={row} />}
      </List>
      <View style={{ padding: 10 }}>
        <Input
          testID="composer"
          placeholder="Message"
          style={{ height: 32, fontSize: 14, color: color('ink') }}
        />
      </View>
    </View>
  );
}

mount(() => (
  <Window id="gate" title="Cairn gate">
    <Gate />
  </Window>
));
