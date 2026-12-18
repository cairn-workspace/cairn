import type { InputRef } from 'nsh';
import { signal, View } from 'nsh';
import { Input } from 'nsh/base';
import { color, radii } from '../theme/theme.js';
import { Icon } from './Icon.js';
import { activeThread, place, running, transcript } from './model.js';
import { paint } from './palette.js';
import { deliver, outbox, refreshChief, session, teamId } from './store.js';
import { t } from './t.js';

const SINGLE_LINE = 46;
const MAX_INPUT = 220;

export function Composer() {
  const text = signal('');
  const composing = signal(false);
  const inputHeight = signal(22);
  let input: InputRef | undefined;

  const placeholder = () => {
    const at = place();
    if (running()) return t('可以继续说，Coordinator 会边做边看');
    if (at?.kind === 'channel')
      return t('在 {name} 里发消息', { name: activeThread()?.title ?? '' });
    return t('给 Coordinator 发消息');
  };

  const send = () => {
    const body = text().trim();
    if (body === '' || composing()) return;
    const at = place();
    const boot = session()?.bootstrap();
    const team = teamId();
    if (at === null || boot == null || team === null) return;
    outbox.enqueue(
      {
        scope: `${boot.user.id}/${team}`,
        threadId: activeThread()?.id ?? null,
        projectId: at.kind === 'channel' ? at.projectId : null,
        text: body,
      },
      deliver,
      { onFailed: (_entry, error) => console.error(`send failed: ${String(error)}`) },
    );
    text.set('');
  };

  const stop = () => {
    const thread = activeThread();
    const s = session();
    const team = teamId();
    if (thread === null || s === null || team === null) return;
    const lastUser = [...transcript().rows].reverse().find((row) => row.item.kind === 'user');
    const messageId =
      lastUser !== undefined && 'id' in lastUser.item ? lastUser.item.id : undefined;
    void s.client
      .sendJson('POST', `/api/teams/${team}/chief/threads/${thread.id}/stop`, { messageId })
      .finally(() => void refreshChief(place()?.kind === 'channel' ? thread.id : null));
  };

  const showStop = () => running() && text().trim() === '';

  return (
    <View
      testID="chief-composer"
      style={{
        borderRadius: radii.card,
        borderWidth: 1,
        borderColor: color('line'),
        backgroundColor: color('popover'),
        boxShadow: '0 2px 6px rgb(0 0 0 / 0.06)',
        flexDirection: 'row',
        alignItems: 'flex-end',
        minHeight: SINGLE_LINE,
        paddingLeft: 14,
        paddingRight: 9,
        paddingVertical: 9,
        gap: 8,
      }}
    >
      <Input
        ref={(node: InputRef) => {
          input = node;
        }}
        testID="chief-input"
        value={text()}
        multiline
        submitBehavior="submit"
        autoFocus
        placeholder={placeholder()}
        onChange={({ value }) => text.set(value)}
        onCompositionChange={({ composing: now }) => composing.set(now)}
        onSubmit={() => send()}
        onContentSizeChange={({ size }) =>
          inputHeight.set(Math.min(MAX_INPUT, Math.max(22, size.height)))
        }
        style={{
          flex: 1,
          height: inputHeight(),
          fontSize: 14,
          lineHeight: 22,
          color: color('ink'),
          placeholderColor: color('ink3'),
          paddingVertical: 2,
          backgroundColor: 'transparent',
          borderWidth: 0,
        }}
      />
      <If
        when={showStop()}
        else={
          <View
            testID="chief-send"
            role="button"
            accessibilityLabel={t('发送')}
            onPress={() => {
              input?.commitComposition?.();
              send();
            }}
            style={{
              width: 28,
              height: 28,
              borderRadius: 14,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: text().trim() === '' ? paint('secondary') : color('primary'),
            }}
          >
            <Icon
              name="arrow-up"
              size={16}
              color={text().trim() === '' ? color('ink2') : color('onPrimary')}
            />
          </View>
        }
      >
        <View
          testID="chief-stop"
          role="button"
          accessibilityLabel={t('停止')}
          onPress={stop}
          style={{
            width: 28,
            height: 28,
            borderRadius: 14,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: color('primary'),
          }}
        >
          <View
            style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: color('onPrimary') }}
          />
        </View>
      </If>
    </View>
  );
}
