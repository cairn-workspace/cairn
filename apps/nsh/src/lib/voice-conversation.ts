import { cleanup, effect, signal, untracked } from "nsh";
import { VOICE_DEFAULT_MAX_SENTENCES } from "../../../../packages/shared/src/protocol/voice-wire";
import { extractSpokenSummary } from "../../../../packages/shared/src/protocol/voice-summary";
import type { HostConfig } from "../api/types";
import { createReplySpeaker } from "./reply-speaker";
import { createCutInWatch, createVoiceWatch, endOfTurn, isLoud, turnWaitMs, UNFINISHED_MS } from "./turn-end";
import type { VoiceInput } from "./voice-input";
import { voicePrefs } from "./voice-prefs";

export type ConversationPhase = "off" | "listening" | "thinking" | "speaking";

export interface SpokenReply {
  id: string;
  text: string;
}

const REPLY_LANDS_MS = 4500;
const WATCH_MS = 50;
const FALSE_ALARM_MS = 1500;
const LONGEST_TRY_MS = 3000;
const BEFORE_CUT_IN_MS = 1200;

const FENCE = /```|~~~/g;
const SENTENCE_DONE = /[.!?。！？；]$/;

export function readyToSay(writing: string): string | null {
  if ((writing.match(FENCE)?.length ?? 0) % 2 === 1 || !writing.trim()) return null;
  const { sentences, spokenText } = extractSpokenSummary(writing);
  return sentences.length >= VOICE_DEFAULT_MAX_SENTENCES && SENTENCE_DONE.test(spokenText) ? spokenText : null;
}

export type ConversationVoice = {
  phase: () => ReturnType<VoiceInput["phase"]>;
  active: () => boolean;
  heard: VoiceInput["heard"];
  start: VoiceInput["start"];
  finish: VoiceInput["finish"];
  cancel: VoiceInput["cancel"];
  leave: VoiceInput["leave"];
  hangUp: VoiceInput["hangUp"];
  mute: VoiceInput["mute"];
  level: VoiceInput["level"];
  hearsOverSpeaker: VoiceInput["hearsOverSpeaker"];
  finishAndSend: VoiceInput["finishAndSend"];
};

export type UnspokenReason = "no-voice" | "failed" | "used-up" | "stand-in";

export function unspokenMessageKey(why: UnspokenReason) {
  return why === "stand-in"
    ? "voiceControls.talkStandIn"
    : why === "no-voice"
      ? "voiceControls.talkNoVoice"
      : why === "used-up"
        ? "voiceControls.talkQuotaUsed"
        : "voiceControls.talkFailed";
}

export function latestSpokenReplyFromTranscript<TContent>(input: {
  isOar: boolean;
  oarItems: readonly { kind: string; key: string; text?: string; streaming?: boolean }[];
  messages: readonly { id: string; role: string; content: TContent }[];
  extractText: (raw: TContent) => string;
}): SpokenReply | null {
  if (input.isOar) {
    const last = input.oarItems.findLast(
      (item) => item.kind === "assistant" && (item.text ?? "").trim().length > 0 && !item.streaming,
    );
    return last && last.text ? { id: last.key, text: last.text } : null;
  }
  const last = input.messages.findLast(
    (m) => m.role === "assistant" && input.extractText(m.content).trim().length > 0,
  );
  return last ? { id: last.id, text: input.extractText(last.content) } : null;
}

export function latestWritingFromTranscript(input: {
  isOar: boolean;
  oarItems: readonly { kind: string; text?: string; streaming?: boolean }[];
  streamText: string;
}): string {
  if (input.isOar) {
    const last = input.oarItems.at(-1);
    return last?.kind === "assistant" && last.streaming ? (last.text ?? "") : "";
  }
  return input.streamText;
}

export function resolveVoiceHost(
  getHost: () => HostConfig | null,
  getTeamId: () => string | undefined,
): { host: HostConfig; teamId: string } | null {
  const host = getHost();
  const teamId = getTeamId();
  return host && teamId ? { host, teamId } : null;
}

export function createVoiceConversation(input: {
  voice: ConversationVoice;
  words: () => string;
  send: () => Promise<unknown>;
  stop: () => Promise<unknown>;
  sending: () => boolean;
  running: () => boolean;
  reply: () => SpokenReply | null;
  writing: () => string;
  host: () => { host: HostConfig; teamId: string } | null;
  onUnspoken: (why: UnspokenReason) => void;
}) {
  const { voice } = input;
  const phase = signal<ConversationPhase>("off");
  const caption = signal("");
  const muted = signal(false);
  const holding = signal(false);
  const queued = signal(false);
  const typing = signal(false);
  const spokenPart = signal<number | null>(null);
  let toldStandIn = false;
  const speaker = createReplySpeaker({
    onStandIn: () => {
      if (toldStandIn) return;
      toldStandIn = true;
      input.onUnspoken("stand-in");
    },
    onSentence: (sentence) => {
      spokenPart.set(null);
      caption.set(sentence);
    },
    onProgress: (part) => spokenPart.set(part),
  });
  let before: string | null = null;
  let ran = false;
  let toldUnspoken = false;
  let said: string | null = null;
  let trying = false;
  let loudAt = 0;
  let triedAt = 0;
  let noisy = false;
  let resting = false;
  let ending = false;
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
    const typed = spokenWords() !== "";
    typing.set(typed);
    phase.set("listening");
    if (untracked(muted) || typed) return;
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
    typing.set(false);
    phase.set("thinking");
    if (untracked(input.sending)) queued.set(true);
    else await deliver();
  };

  const deliver = async () => {
    const result = await input.send();
    if (now() === "thinking" && result === false) end();
  };

  const saidIt = () => {
    if (now() === "off" || trying || !spokenWords()) return;
    if (now() !== "listening") {
      speaker.stop();
      phase.set("listening");
      return void sendWords();
    }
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
    if (outcome !== "spoken" && !toldUnspoken) {
      toldUnspoken = true;
      input.onUnspoken(
        outcome === "unspoken" ? "no-voice" : outcome === "used-up" ? "used-up" : "failed",
      );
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
    speaker.stop();
    if (now() === "thinking") void input.stop();
    caption.set("");
    phase.set("listening");
  };

  const end = () => {
    if (ending || now() === "off") return;
    ending = true;
    trying = false;
    noisy = false;
    resting = false;
    openedAt = null;
    muted.set(false);
    holding.set(false);
    queued.set(false);
    typing.set(false);
    caption.set("");
    spokenPart.set(null);
    toldUnspoken = false;
    toldStandIn = false;
    said = null;
    speaker.stop();
    voice.cancel();
    voice.mute(false);
    voice.hangUp();
    phase.set("off");
    ending = false;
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
    const quietFor = createVoiceWatch();
    const watch = setInterval(() => {
      const heardNow = untracked(input.words);
      if (heardNow !== words) {
        words = heardNow;
        changedAt = Date.now();
      }
      if (untracked(holding) || untracked(typing)) return;
      const resolved = untracked(muted)
        ? !untracked(voice.active) && turnWaitMs(words) < UNFINISHED_MS
        : untracked(voice.phase) === "listening";
      const level = untracked(muted) ? 0 : (untracked(voice.heard).at(-1)?.level ?? 0);
      const quietMs = quietFor(level, Date.now());
      if (resolved && endOfTurn({ words, unchangedMs: Date.now() - changedAt, quietMs, level })) saidIt();
    }, 100);
    cleanup(() => clearInterval(watch));
  });
  effect(() => {
    if (phase() !== "listening" || voice.phase() !== "listening" || !resting) return;
    resting = false;
    untracked(mute);
  });
  effect(() => {
    if (!typing() || input.words().trim()) return;
    typing.set(false);
    if (untracked(phase) === "listening" && !untracked(muted)) untracked(hear);
  });
  effect(() => {
    if (phase() !== "listening" || voice.active() || typing()) return;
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
    const cutsIn = createCutInWatch(WATCH_MS);
    const watch = setInterval(() => {
      if (!voice.hearsOverSpeaker()) return;
      const level = voice.level();
      const loud = isLoud(level);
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
      if (!cutsIn(noisy ? 0 : level, Date.now(), speaker.playingSince())) return;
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
  effect(() => {
    if (!queued() || input.sending()) return;
    queueMicrotask(() => {
      if (!untracked(queued)) return;
      queued.set(false);
      void deliver();
    });
  });
  cleanup(end);

  return {
    phase,
    caption,
    spokenPart,
    canCutIn: () => voice.hearsOverSpeaker() && !muted(),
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
