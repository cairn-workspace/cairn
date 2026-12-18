import { signal, Text, View } from 'nsh';
import { Input } from 'nsh/base';
import { LOCAL_ID, type RemoteHost } from '../core/hosts.js';
import { copyFor } from '../shell/copy.js';
import { hostFile } from '../shell/hostStore.js';
import { addHost, refusalText, switchHost } from '../shell/hosts.js';
import { lang, route } from '../shell/state.js';
import { color, radii } from '../theme/theme.js';
import { Button, Card } from '../theme/ui.js';

export function HostsScreen() {
  const copy = () => copyFor(lang());
  const pending = signal<string | null>(null);
  const name = signal('');
  const address = signal('');
  const problem = signal<string | null>(null);

  const rows = () => hostFile().hosts.remotes;
  const active = () => hostFile().hosts.activeId;

  async function confirmSwitch(id: string) {
    pending.set(null);
    await switchHost(id);
    route.set('/app');
  }

  async function add() {
    const result = await addHost(name(), address());
    if (!result.ok) {
      problem.set(refusalText(copy(), result.refusal));
      return;
    }
    problem.set(null);
    name.set('');
    address.set('');
  }

  return (
    <View
      testID="screen-hosts"
      style={{ flex: 1, padding: 24, gap: 16, backgroundColor: color('canvas') }}
    >
      <Text style={{ fontSize: 18, fontWeight: '600', color: color('ink') }}>
        {copy().hostsTitle}
      </Text>
      <If when={active() === LOCAL_ID}>
        <Text testID="hosts-local-note" style={{ fontSize: 13, color: color('ink2') }}>
          {copy().hostsLocalUnavailable}
        </Text>
      </If>
      <Card>
        <Each of={rows()} key={(h: RemoteHost) => h.id}>
          {(host) => (
            <View
              testID={`host-${host().id}`}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 12, height: 34 }}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 14, color: color('ink') }}>{host().name}</Text>
                <Text style={{ fontSize: 12, color: color('ink3') }}>{host().url}</Text>
              </View>
              <If
                when={active() === host().id}
                else={
                  <Button
                    testID={`switch-${host().id}`}
                    label={copy().hostsSwitch}
                    onPress={() => pending.set(host().id)}
                  />
                }
              >
                <Text style={{ fontSize: 12, color: color('running') }}>{copy().hostsActive}</Text>
              </If>
            </View>
          )}
        </Each>
      </Card>
      <If when={pending() !== null}>
        <View
          testID="switch-confirm"
          style={{
            gap: 8,
            padding: 12,
            borderRadius: radii.card,
            backgroundColor: color('tintWait'),
          }}
        >
          <Text style={{ fontSize: 13, color: color('tintWaitInk') }}>{copy().hostsConfirm}</Text>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Button
              testID="switch-confirm-yes"
              primary
              label={copy().hostsConfirmYes}
              onPress={() => void confirmSwitch(pending() as string)}
            />
            <Button
              testID="switch-confirm-no"
              label={copy().hostsCancel}
              onPress={() => pending.set(null)}
            />
          </View>
        </View>
      </If>
      <Card>
        <Text style={{ fontSize: 13, fontWeight: '600', color: color('ink') }}>
          {copy().hostsAdd}
        </Text>
        <Input
          testID="host-name"
          placeholder={copy().hostsName}
          value={name()}
          onChange={({ value }) => name.set(value)}
          style={{ fontSize: 13, color: color('ink'), height: 28 }}
        />
        <Input
          testID="host-address"
          placeholder={copy().hostsAddress}
          value={address()}
          onChange={({ value }) => address.set(value)}
          style={{ fontSize: 13, color: color('ink'), height: 28 }}
        />
        <If when={problem() !== null}>
          <Text testID="host-problem" style={{ fontSize: 12, color: color('danger') }}>
            {problem()}
          </Text>
        </If>
        <View style={{ flexDirection: 'row' }}>
          <Button testID="host-add" primary label={copy().hostsAdd} onPress={() => void add()} />
        </View>
      </Card>
    </View>
  );
}
