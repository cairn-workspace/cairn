import { projectIconOrAuto } from '@cairn/shared';
import { computed, type JSX, Storage, signal, Text, View } from 'nsh';
import { currentWindow } from 'nsh/desktop';
import type { ProjectGroup } from '../../../web/src/board/sidebar-projects.js';
import { route } from '../shell/state.js';
import { color, spacing } from '../theme/theme.js';
import { Icon } from './Icon.js';
import { place, type SidebarProject, sidebarModel } from './model.js';
import { paint } from './palette.js';
import { type Place, pathOf } from './place.js';
import { t } from './t.js';

const COLLAPSED_KEY = 'cairn.sidebar.collapsed';
const ARCHIVED_OPEN_KEY = 'cairn.sidebar.archivedOpen';
const RAIL_WIDTH = 84;

export const collapsed = signal(false);
const archivedOpen = signal(false);
void Storage.getItem(COLLAPSED_KEY).then((value) => collapsed.set(value === '1'));
void Storage.getItem(ARCHIVED_OPEN_KEY).then((value) => archivedOpen.set(value === '1'));

function toggle(state: typeof collapsed, key: string) {
  const next = !state();
  state.set(next);
  void Storage.setItem(key, next ? '1' : '0');
}

const currentKey = computed(() => {
  const at = place();
  return at === null ? null : at.kind === 'main' ? 'main' : `project:${at.projectId}`;
});

function go(target: Place) {
  route.set(pathOf(target));
}

function Row(props: {
  rowKey: string;
  label: string;
  icon: string;
  onPress: () => void;
  trailing?: () => JSX.Element | null;
  testID: string;
}) {
  const current = () => currentKey() === props.rowKey;
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      style={{
        height: spacing.rowHeight,
        marginBottom: spacing.rowPitch - spacing.rowHeight,
        marginHorizontal: 8,
        paddingLeft: 12,
        paddingRight: 10,
        borderRadius: 9999,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        backgroundColor: current() ? paint('selectFill') : 'transparent',
      }}
      hoverStyle={{ backgroundColor: current() ? paint('selectFill') : paint('sidebarHover') }}
      activeStyle={{ backgroundColor: paint('sidebarPress') }}
    >
      <View style={{ width: 20, alignItems: 'center' }}>
        <Icon name={props.icon} size={16} color={current() ? color('ink') : color('ink2')} />
      </View>
      <Text
        style={{
          flex: 1,
          numberOfLines: 1,
          fontSize: 14,
          color: current() ? color('ink') : color('ink2'),
        }}
      >
        {props.label}
      </Text>
      {props.trailing?.() ?? null}
    </View>
  );
}

function RailRow(props: {
  rowKey: string;
  label: string;
  icon: string;
  onPress: () => void;
  badge?: () => number;
  testID: string;
}) {
  const current = () => currentKey() === props.rowKey;
  return (
    <View
      testID={props.testID}
      role="button"
      tooltip={props.label}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      style={{
        width: 44,
        height: 32,
        borderRadius: 9999,
        alignItems: 'center',
        justifyContent: 'center',
        alignSelf: 'center',
        marginBottom: 2,
        backgroundColor: current() ? paint('selectFill') : 'transparent',
      }}
      hoverStyle={{ backgroundColor: current() ? paint('selectFill') : paint('sidebarHover') }}
      activeStyle={{ backgroundColor: paint('sidebarPress') }}
    >
      <Icon name={props.icon} size={16} color={current() ? color('ink') : color('ink2')} />
      <If when={(props.badge?.() ?? 0) > 0}>
        <View style={{ position: 'absolute', top: 0, right: 4 }}>
          <CountBadge count={props.badge?.() ?? 0} />
        </View>
      </If>
    </View>
  );
}

function CountBadge(props: { count: number }) {
  return (
    <View
      testID="needs-you-count"
      style={{
        minWidth: 18,
        height: 18,
        paddingHorizontal: 5,
        borderRadius: 9999,
        backgroundColor: color('countBadge'),
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text style={{ fontSize: 11, fontWeight: '600', color: color('countBadgeInk') }}>
        {String(props.count)}
      </Text>
    </View>
  );
}

function ProjectState(props: { id: string }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      <If when={sidebarModel().running.has(props.id)}>
        <Icon name="glyph-working-arc" size={14} color={color('ink2')} spin />
      </If>
      <If when={sidebarModel().waiting.has(props.id)}>
        <View
          testID="project-waiting-dot"
          style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: paint('waitingDot') }}
        />
      </If>
    </View>
  );
}

function ProjectRow(props: { project: () => SidebarProject }) {
  return (
    <Row
      testID="sidebar-project"
      rowKey={`project:${props.project().id}`}
      label={props.project().name}
      icon={projectIconOrAuto(props.project().icon as never, props.project().name)}
      onPress={() => go({ kind: 'channel', projectId: props.project().id })}
      trailing={() => <ProjectState id={props.project().id} />}
    />
  );
}

function Caption(props: { label: string }) {
  return (
    <Text
      style={{
        fontSize: 11,
        color: color('ink3'),
        paddingLeft: 20,
        marginTop: 10,
        marginBottom: 4,
      }}
    >
      {props.label}
    </Text>
  );
}

function ToggleButton() {
  return (
    <View
      testID="sidebar-toggle"
      role="button"
      accessibilityLabel={t('收起侧边栏')}
      desktop={{ windowDrag: false }}
      onPress={() => toggle(collapsed, COLLAPSED_KEY)}
      style={{
        width: 28,
        height: 28,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
      }}
      hoverStyle={{ backgroundColor: paint('sidebarHover') }}
      activeStyle={{ backgroundColor: paint('sidebarPress') }}
    >
      <Icon name="panel-left" size={16} color={color('ink2')} />
    </View>
  );
}

function TopStrip() {
  const win = currentWindow();
  return (
    <View
      desktop={{ windowDrag: true }}
      style={{
        height: win.titleBar().height + 6,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: collapsed() ? 'center' : 'flex-end',
        paddingTop: collapsed() ? win.titleBar().height - 8 : 0,
        paddingRight: collapsed() ? 0 : 10,
      }}
    >
      <ToggleButton />
    </View>
  );
}

function FullSidebar() {
  return (
    <View style={{ flex: 1 }}>
      <Row
        testID="sidebar-coordinator"
        rowKey="main"
        label={t('Coordinator')}
        icon="spiral"
        onPress={() => go({ kind: 'main' })}
        trailing={() => (
          <If when={sidebarModel().needsYou > 0}>
            <CountBadge count={sidebarModel().needsYou} />
          </If>
        )}
      />
      <Caption label={t('项目列表')} />
      <Each of={sidebarModel().ungrouped} key={(p: SidebarProject) => p.id}>
        {(project) => <ProjectRow project={project} />}
      </Each>
      <Each of={sidebarModel().groups} key={(g: ProjectGroup<SidebarProject>) => g.name}>
        {(group) => (
          <View>
            <Caption label={group().name} />
            <Each of={group().projects} key={(p: SidebarProject) => p.id}>
              {(project) => <ProjectRow project={project} />}
            </Each>
          </View>
        )}
      </Each>
      <If when={sidebarModel().archived.length > 0}>
        <View
          testID="sidebar-archived-toggle"
          role="button"
          onPress={() => toggle(archivedOpen, ARCHIVED_OPEN_KEY)}
          style={{
            height: 28,
            marginTop: 8,
            marginHorizontal: 8,
            paddingLeft: 12,
            borderRadius: 9999,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
          }}
          hoverStyle={{ backgroundColor: paint('sidebarHover') }}
        >
          <Icon
            name={archivedOpen() ? 'chevron-down' : 'chevron-right'}
            size={12}
            color={color('ink3')}
          />
          <Text style={{ fontSize: 12, color: color('ink3') }}>
            {`${t('已归档')} ${sidebarModel().archived.length}`}
          </Text>
        </View>
        <If when={archivedOpen()}>
          <Each of={sidebarModel().archived} key={(p: SidebarProject) => p.id}>
            {(project) => <ProjectRow project={project} />}
          </Each>
        </If>
      </If>
    </View>
  );
}

function Rail() {
  return (
    <View style={{ flex: 1, paddingTop: 4 }}>
      <RailRow
        testID="rail-coordinator"
        rowKey="main"
        label={t('Coordinator')}
        icon="spiral"
        onPress={() => go({ kind: 'main' })}
        badge={() => sidebarModel().needsYou}
      />
      <View style={{ height: 10 }} />
      <Each
        of={[...sidebarModel().ungrouped, ...sidebarModel().groups.flatMap((g) => g.projects)]}
        key={(p: SidebarProject) => p.id}
      >
        {(project) => (
          <RailRow
            testID="rail-project"
            rowKey={`project:${project().id}`}
            label={project().name}
            icon={projectIconOrAuto(project().icon as never, project().name)}
            onPress={() => go({ kind: 'channel', projectId: project().id })}
          />
        )}
      </Each>
    </View>
  );
}

export function Sidebar() {
  return (
    <View
      testID="sidebar"
      style={{
        width: collapsed() ? RAIL_WIDTH : spacing.sidebarWidth,
        backgroundColor: 'transparent',
      }}
    >
      <TopStrip />
      <If when={collapsed()} else={<FullSidebar />}>
        <Rail />
      </If>
      <Row
        testID="sidebar-settings"
        rowKey="settings"
        label={collapsed() ? '' : t('设置')}
        icon="settings"
        onPress={() => route.set('/app/settings')}
      />
      <View style={{ height: 8 }} />
    </View>
  );
}
