import { cleanup, effect, signal, untracked } from "nsh";
import { VOICE_DEFAULT_MAX_SENTENCES } from "../../../../packages/shared/src/protocol/voice-wire";
import { extractSpokenSummary } from "../../../../packages/shared/src/voice-summary";
import type { HostConfig } from "../api/types";
import { createReplySpeaker } from "./reply-speaker";
import type { VoiceInput } from "./voice-input";

export type ConversationPhase = "off" | "listening" | "thinking" | "speaking";

export interface SpokenReply {
  id: string;
  text: string;
}

export const PAUSE_MS = 1200;
const REPLY_LANDS_MS = 1500;
const QUIET_LEVEL = 0.35;

export function endOfTurn(now: { words: string; unchangedMs: number; level: number }): boolean {
  return now.words.trim().length > 0 && now.unchangedMs >= PAUSE_MS && now.level < QUIET_LEVEL;
}

const FENCE = /```|~~~/g;
const SENTENCE_DONE = /[.!?。！？；]$/;

export function readyToSay(writing: string): string | null {
  if ((writing.match(FENCE)?.length ?? 0) % 2 === 1 || !writing.trim()) return null;
  const { sentences, spokenText } = extractSpokenSummary(writing);
  return sentences.length >= VOICE_DEFAULT_MAX_SENTENCES && SENTENCE_DONE.test(spokenText) ? spokenText : null;
}

export function createVoiceConversation(input: {
  voice: VoiceInput;
  words: () => string;
  send: () => Promise<unknown>;
  stop: () => Promise<unknown>;
  running: () => boolean;
  reply: () => SpokenReply | null;
  writing: () => string;
  host: () => { host: HostConfig; teamId: string } | null;
  onUnspoken: () => void;
}) {
  const phase = signal<ConversationPhase>("off");
  const caption = signal("");
  const speaker = createReplySpeaker({ onSentence: (sentence) => caption.set(sentence) });
  let before: string | null = null;
  let ran = false;
  let toldUnspoken = false;
  let said: string | null = null;

  const listen = () => {
    caption.set("");
    phase.set("listening");
    input.voice.start();
    if (!untracked(input.voice.active)) phase.set("off");
  };

  const sendWords = async () => {
    if (untracked(phase) !== "listening") return;
    before = untracked(input.reply)?.id ?? null;
    ran = false;
    said = null;
    phase.set("thinking");
    await input.send();
    if (untracked(phase) === "thinking" && untracked(input.words).trim()) phase.set("off");
  };

  const saidIt = () => {
    if (untracked(phase) !== "listening" || !untracked(input.words).trim()) return;
    input.voice.finishAndSend(() => void sendWords());
  };

  const answer = async (text: string) => {
    const at = input.host();
    if (!at) return phase.set("off");
    phase.set("speaking");
    const outcome = await speaker.say(at.host, at.teamId, text);
    if (outcome === "stopped" || untracked(phase) !== "speaking") return;
    if (outcome === "unspoken" && !toldUnspoken) {
      toldUnspoken = true;
      input.onUnspoken();
    }
    said = extractSpokenSummary(text).spokenText;
    if (untracked(input.running)) phase.set("thinking");
    else listen();
  };

  const end = () => {
    if (untracked(phase) === "off") return;
    speaker.stop();
    input.voice.cancel();
    phase.set("off");
  };

  const breakIn = () => {
    const now = untracked(phase);
    if (now === "speaking") speaker.stop();
    else if (now === "thinking") void input.stop();
    else return;
    listen();
  };

  effect(() => {
    if (phase() !== "listening") return;
    let words = "";
    let changedAt = Date.now();
    const watch = setInterval(() => {
      const now = untracked(input.words);
      if (now !== words) {
        words = now;
        changedAt = Date.now();
      }
      const level = untracked(input.voice.heard).at(-1)?.level ?? 0;
      if (untracked(input.voice.phase) === "listening" && endOfTurn({ words, unchangedMs: Date.now() - changedAt, level })) saidIt();
    }, 100);
    cleanup(() => clearInterval(watch));
  });
  effect(() => {
    if (phase() !== "listening" || input.voice.active()) return;
    queueMicrotask(() => {
      if (untracked(phase) === "listening" && !untracked(input.voice.active)) phase.set("off");
    });
  });
  effect(() => {
    if (phase() !== "thinking") return;
    if (input.running()) {
      ran = true;
      const ready = readyToSay(input.writing());
      if (ready && ready !== said) untracked(() => void answer(ready));
      return;
    }
    const reply = input.reply();
    if (reply && reply.id !== before) {
      if (extractSpokenSummary(reply.text).spokenText === said) listen();
      else untracked(() => void answer(reply.text));
    }
    else if (ran) {
      const waiting = setTimeout(listen, REPLY_LANDS_MS);
      cleanup(() => clearTimeout(waiting));
    }
  });
  cleanup(end);

  return { phase, caption, active: () => phase() !== "off", start: listen, saidIt, breakIn, end };
}

export type VoiceConversation = ReturnType<typeof createVoiceConversation>;
