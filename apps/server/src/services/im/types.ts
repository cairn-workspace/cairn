import type { ImPlatform, Locale } from '@cairn/shared';

export interface ImSocketHandlers {
  onOpen?(): void;
  onMessage(text: string): void;
  onClose(code: number, reason: string): void;
  onError?(): void;
}

export interface ImSocket {
  send(text: string): void;
  close(): void;
}

export interface ImEnv {
  fetch: typeof fetch;
  now(): number;
  sleep(ms: number): Promise<void>;
  connectSocket(url: string, handlers: ImSocketHandlers): ImSocket;
}

export interface ImInboundFile {
  name: string;
  mimeType: string | null;
  dataBase64: string | null;
}

export interface ImInboundMessage {
  chat: { key: string; kind: 'direct' | 'group'; title: string | null };
  sender: { id: string; name: string | null };
  text: string;
  images: ImInboundFile[];
  files: ImInboundFile[];
  messageId: string;
  mentioned: boolean;
}

export interface ImCardMessageRef {
  chatKey: string;
  messageRef: string;
  text?: string;
}

export interface ImInboundAction {
  chat: { key: string; kind: 'direct' | 'group'; title: string | null };
  sender: { id: string; name: string | null };
  value: string;
  messageId: string;
  cardMessage?: ImCardMessageRef;
}

export interface ImOutboundMessage {
  chatKey: string;
  text: string;
  replyToMessageId?: string;
  buttons?: { label: string; value: string }[][];
}

export interface ImConnectionHandlers {
  onMessage(msg: ImInboundMessage): void;
  onAction?(action: ImInboundAction): void;
  onStatus(
    status: 'connecting' | 'ready' | 'degraded' | 'expired' | 'error',
    detail?: string,
  ): void;
  onOffset?(offset: string | number): void;
  onSecretField?(key: string, value: string): void;
}

export interface ImLiveSession {
  send(msg: ImOutboundMessage): Promise<void>;
  settleCard?(ref: ImCardMessageRef, summary: string): Promise<void>;
  react?(
    chatKey: string,
    messageRef: string,
    emoji: string,
    action: 'add' | 'remove',
  ): Promise<void>;
  typing?(chatKey: string, state?: 'start' | 'stop'): Promise<void>;
  postStatus?(chatKey: string, text: string): Promise<ImCardMessageRef | null>;
  replaceStatus?(ref: ImCardMessageRef, msg: ImOutboundMessage): Promise<boolean>;
  clearStatus?(ref: ImCardMessageRef): Promise<void>;
  stop(): Promise<void>;
  offset?(): string | number | null;
}

export interface ImAdapter {
  platform: ImPlatform;
  check(
    fields: Record<string, string>,
    ctx?: { teamId: string },
  ): Promise<{ ok: true; accountLabel: string } | { ok: false; reason: string }>;
  connect(
    fields: Record<string, string>,
    handlers: ImConnectionHandlers,
    env: ImEnv,
    ctx?: { connId: string; locale?: Locale },
  ): Promise<ImLiveSession>;
  loginStart?(env: ImEnv): Promise<{ loginId: string; qr?: string; expiresAt: number }>;
  loginWait?(
    loginId: string,
    env: ImEnv,
  ): Promise<
    { status: 'pending' | 'expired' } | { status: 'done'; fields: Record<string, string> }
  >;
}
