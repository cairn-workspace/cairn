import { projectIconOrAuto } from '@cairn/shared';
import { effect, List, Text, untracked, View } from 'nsh';
import { color } from '../theme/theme.js';
import { Composer } from './Composer.js';
import { Icon } from './Icon.js';
import {
  activeThread,
  chiefThreadKey,
  type DisplayRow,
  place,
  sidebarModel,
  transcript,
} from './model.js';
import { TranscriptRow } from './rows.js';
import {
  connection,
  followThread,
  loadOlder,
  openChannel,
  refreshChief,
  refreshMessages,
  session,
  teamId,
  threads,
} from './store.js';
import { t } from './t.js';

const COLUMN = 760;

function Header() {
  const title = () => {
    const at = place();
    if (at?.kind !== 'channel') return t('Coordinator');
    const all = [
      ...sidebarModel().ungrouped,
      ...sidebarModel().groups.flatMap((g) => g.projects),
      ...sidebarModel().archived,
    ];
    return all.find((p) => p.id === at.projectId)?.name ?? activeThread()?.title ?? '';
  };
  const icon = () => {
    const at = place();
    if (at?.kind !== 'channel') return 'spiral';
    const all = [
      ...sidebarModel().ungrouped,
      ...sidebarModel().groups.flatMap((g) => g.projects),
      ...sidebarModel().archived,
    ];
    const project = all.find((p) => p.id === at.projectId);
    return projectIconOrAuto((project?.icon ?? null) as never, project?.name ?? title());
  };
  return (
    <View
      testID="chief-header"
      style={{ height: 34, flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 12 }}
    >
      <Icon name={icon()} size={14} color={color('ink2')} />
      <Text style={{ fontSize: 14, fontWeight: '500', color: color('ink') }}>{title()}</Text>
      <If when={connection() === 'offline'}>
        <Text testID="chief-offline" style={{ fontSize: 12, color: color('ink3') }}>
          {t('连不上服务器，正在重连…')}
        </Text>
      </If>
    </View>
  );
}

function Empty() {
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 80 }}>
      <Text style={{ fontSize: 14, color: color('ink3') }}>
        {transcript().state === 'loading' ? '' : t('还没有消息')}
      </Text>
    </View>
  );
}

function Transcript() {
  return (
    <List
      testID="chief-transcript"
      each={transcript().rows}
      keyExtractor={(row: DisplayRow) => row.key}
      estimatedItemSize={64}
      alignment="bottom"
      initialScrollAtEnd
      maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 48, animated: true }}
      onLoadMoreAtStart={() => {
        const id = transcript().threadId;
        if (id !== null && transcript().hasEarlier) loadOlder(id);
      }}
      style={{ flex: 1 }}
      contentStyle={{ paddingTop: 16, paddingBottom: 24 }}
    >
      {(row) => (
        <View style={{ width: '100%', alignItems: 'center', paddingHorizontal: 24 }}>
          <View style={{ width: '100%', maxWidth: COLUMN }}>
            <TranscriptRow row={row} />
          </View>
        </View>
      )}
    </List>
  );
}

export function CoordinatorScreen() {
  effect(() => {
    const s = session();
    const team = teamId();
    const thread = activeThread();
    const key = chiefThreadKey();
    if (s === null || team === null) return;
    untracked(() => {
      void refreshChief(key);
      if (thread !== null) {
        void refreshMessages(thread.id);
        followThread(thread.id);
      }
    });
  });
  effect(() => {
    const at = place();
    const list = threads();
    if (at?.kind !== 'channel' || list === null) return;
    if (list.some((thread) => thread.projectId === at.projectId && thread.archived !== true))
      return;
    untracked(() => void openChannel(at.projectId));
  });
  return (
    <View testID="coordinator-screen" style={{ flex: 1, backgroundColor: color('canvas') }}>
      <Header />
      <Each of={[transcript().threadId ?? '']} key={(id: string) => id}>
        {() => (
          <If when={transcript().state === 'ready'} else={<Empty />}>
            <Transcript />
          </If>
        )}
      </Each>
      <View
        style={{
          paddingHorizontal: 24,
          paddingBottom: 16,
          maxWidth: COLUMN + 48,
          width: '100%',
          alignSelf: 'center',
        }}
      >
        <Composer />
      </View>
    </View>
  );
}
