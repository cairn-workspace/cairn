import { Notifications } from 'nsh';
import { Window } from 'nsh/desktop';
import { emitToPage } from '../webhost/ref.js';
import { route } from './state.js';

interface Delivered {
  href: string | null;
}

const delivered = new Map<string, Delivered>();

export function startNotifications(): void {
  Notifications.on('press', ({ id }) => {
    const entry = delivered.get(id);
    Window.get('main')?.show();
    Window.get('main')?.focus();
    const href = entry?.href;
    if (href?.startsWith('/app')) route.set(href);
  });
}

export async function sendNotification(args: {
  title: string;
  body: string;
  tag: string | null;
  href: string | null;
  deliveryId: string | null;
}): Promise<void> {
  const permission = await Notifications.requestPermission();
  const id = args.tag ?? args.deliveryId ?? `n-${Date.now()}`;
  if (permission !== 'granted') {
    if (args.deliveryId !== null) emitToPage('cairn:notify-failed', args.deliveryId);
    throw new Error(`notifications are ${permission}`);
  }
  delivered.set(id, { href: args.href });
  const shown = await Notifications.show({ id, title: args.title, body: args.body });
  if (!shown && args.deliveryId !== null) emitToPage('cairn:notify-failed', args.deliveryId);
}

export function dismissNotification(tag: string): void {
  delivered.delete(tag);
  void Notifications.close(tag);
}
