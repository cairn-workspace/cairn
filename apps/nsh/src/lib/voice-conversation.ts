import { cleanup, effect, signal, untracked } from "nsh";
import { VOICE_DEFAULT_MAX_SENTENCES } from "../../../../packages/shared/src/protocol/voice-wire";
import { extractSpokenSummary } from "../../../../packages/shared/src/voice-summary";
import type { HostConfig } from "../api/types";
import { createReplySpeaker } from "./reply-speaker";
import { endOfTurn, turnWaitMs, UNFINISHED_MS } from "./turn-end";
import type { VoiceInput } from "./voice-input";
import { voicePrefs } from "./voice-prefs";

export type ConversationPhase = "off" | "listening" | "thinking" | "speaking";

export interface SpokenReply {
  id: string;
  text: string;
}

const REPLY_LANDS_MS = 1500;
const WATCH_MS = 50;
const CUT_IN_LEVEL = 0.15;
const CUT_IN_MS = 200;
const FALSE_ALARM_MS = 1500;
const LONGEST_TRY_MS = 3000;
const BEFORE_CUT_IN_MS = 800;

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
  onUnspoken: (why: "no-voice" | "failed") => void;
}) {
  const { voice } = input;
  const phase = signal<ConversationPhase>("off");
  const caption = signal("");
  const muted = signal(false);
  const holding = signal(false);
  const speaker = createReplySpeaker({ onSentence: (sentence) => caption.set(sentence) });
  let before: string | null = null;
  let ran = false;
  let toldUnspoken = false;
  let said: string | null = null;
  let trying = false;
  let loudMs = 0;
  let loudAt = 0;
  let triedAt = 0;
  let noisy = false;
  let resting = false;
  let openedAt: number | null = null;

  const spokenWords = () => untracked(input.words).trim();
  const now = () => untracked(phase);

  const hear = (saidMs = 0) => {
    if (untracked(voice.active)) return;
    voice.start({ saidMs, onSilence: afterSilence });
  };

  const afterSilence = () => {
    if (trying) backToSpeaking();
    else if (now() === "listening" && !untracked(muted)) hear();
  };

  const listen = () => {
    caption.set("");
    phase.set("listening");
    if (untracked(muted)) return;
    hear();
    if (!untracked(voice.active)) end();
  };

  const start = () => {
    muted.set(false);
    listen();
    resting = now() === "listening" && untracked(voicePrefs).talkMode === "hold";
  };

  const sendWords = async () => {
    if (now() !== "listening" || !spokenWords()) return;
    before = untracked(input.reply)?.id ?? null;
    ran = false;
    said = null;
    phase.set("thinking");
    await input.send();
    if (now() === "thinking" && spokenWords()) end();
  };

  const saidIt = () => {
    if (now() !== "listening" || !spokenWords()) return;
    voice.finishAndSend(() => void sendWords());
  };

  const answer = async (text: string) => {
    const at = input.host();
    if (!at) return end();
    phase.set("speaking");
    const saying = speaker.say(at, text);
    if (trying) speaker.pause();
    const outcome = await saying;
    if (outcome === "stopped" || now() !== "speaking") return;
    if (trying) stopTrying();
    if ((outcome === "unspoken" || outcome === "failed") && !toldUnspoken) {
      toldUnspoken = true;
      input.onUnspoken(outcome === "failed" ? "failed" : "no-voice");
    }
    said = extractSpokenSummary(text).spokenText;
    if (untracked(input.running)) phase.set("thinking");
    else listen();
  };

  const stopTrying = () => {
    trying = false;
    voice.cancel();
  };

  const backToSpeaking = () => {
    if (trying) stopTrying();
    if (now() === "speaking") speaker.resume();
  };

  const takeTheFloor = () => {
    trying = false;
    if (now() === "speaking") speaker.stop();
    caption.set("");
    phase.set("listening");
  };

  const end = () => {
    if (now() === "off") return;
    trying = false;
    resting = false;
    speaker.stop();
    voice.cancel();
    openedAt = null;
    holding.set(false);
    muted.set(false);
    phase.set("off");
    voice.hangUp();
  };

  const breakIn = () => {
    if (trying) stopTrying();
    if (now() === "speaking") speaker.stop();
    else if (now() === "thinking") void input.stop();
    else return;
    listen();
  };

  const mute = () => {
    if (now() === "off" || untracked(muted)) return;
    muted.set(true);
    openedAt = null;
    if (trying) backToSpeaking();
    else if (now() === "listening") {
      if (spokenWords()) voice.finish();
      else voice.leave();
    }
    voice.mute(true);
  };

  const unmute = () => {
    if (now() === "off" || !untracked(muted)) return;
    muted.set(false);
    voice.mute(false);
    if (untracked(voice.active)) openedAt = Date.now();
    else if (now() === "listening") hear();
  };

  const hold = () => {
    if (now() === "off" || !untracked(muted) || untracked(holding)) return;
    holding.set(true);
    if (now() !== "listening") takeTheFloor();
    unmute();
  };

  const release = () => {
    if (!untracked(holding)) return;
    holding.set(false);
    if (now() === "off") return;
    muted.set(true);
    openedAt = null;
    if (untracked(voice.active)) voice.finishAndSend(() => void sendWords());
    voice.mute(true);
  };

  const keepOpen = () => holding.set(false);

  effect(() => {
    if (phase() !== "listening") return;
    let words = "";
    let changedAt = Date.now();
    const watch = setInterval(() => {
      const heardNow = untracked(input.words);
      if (heardNow !== words) {
        words = heardNow;
        changedAt = Date.now();
      }
      if (untracked(holding)) return;
      const resolved = untracked(muted) ? !untracked(voice.active) && turnWaitMs(words) < UNFINISHED_MS : untracked(voice.phase) === "listening";
      const level = untracked(muted) ? 0 : (untracked(voice.heard).at(-1)?.level ?? 0);
      if (resolved && endOfTurn({ words, unchangedMs: Date.now() - changedAt, level })) saidIt();
    }, 100);
    cleanup(() => clearInterval(watch));
  });
  effect(() => {
    if (phase() !== "listening" || voice.phase() !== "listening" || !resting) return;
    resting = false;
    untracked(mute);
  });
  effect(() => {
    if (phase() !== "listening" || voice.active()) return;
    queueMicrotask(() => {
      if (now() !== "listening" || untracked(voice.active) || untracked(muted)) return;
      if (openedAt === null) return end();
      const saidMs = Date.now() - openedAt;
      openedAt = null;
      hear(saidMs);
    });
  });
  effect(() => {
    if ((phase() !== "speaking" && phase() !== "thinking") || muted()) return;
    const known = untracked(input.words);
    const watch = setInterval(() => {
      if (!voice.hearsOverSpeaker()) return;
      const loud = voice.level() > CUT_IN_LEVEL;
      if (loud) loudAt = Date.now();
      else noisy = false;
      if (trying) {
        const words = untracked(input.words);
        if (words.trim() && words !== known) takeTheFloor();
        else if (Date.now() - loudAt > FALSE_ALARM_MS || Date.now() - triedAt > LONGEST_TRY_MS) {
          noisy = true;
          backToSpeaking();
        }
        return;
      }
      loudMs = loud && !noisy ? loudMs + WATCH_MS : 0;
      if (loudMs < CUT_IN_MS) return;
      loudMs = 0;
      trying = true;
      triedAt = Date.now();
      if (now() === "speaking") speaker.pause();
      hear(BEFORE_CUT_IN_MS);
    }, WATCH_MS);
    cleanup(() => clearInterval(watch));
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
      if (extractSpokenSummary(reply.text).spokenText === said) untracked(listen);
      else untracked(() => void answer(reply.text));
    } else if (ran) {
      const waiting = setTimeout(listen, REPLY_LANDS_MS);
      cleanup(() => clearTimeout(waiting));
    }
  });
  cleanup(end);

  return {
    phase,
    caption,
    muted,
    holding,
    active: () => phase() !== "off",
    start,
    saidIt,
    breakIn,
    end,
    hold,
    release,
    keepOpen,
    toggleMute: () => (untracked(muted) ? unmute() : mute()),
  };
}

export type VoiceConversation = ReturnType<typeof createVoiceConversation>;
