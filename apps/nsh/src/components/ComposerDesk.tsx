import { cleanup, computed, context, effect, signal, Storage, untracked } from "nsh";
import { fetchComposerDraft, saveComposerDraft } from "../api/cairn-client";
import { openMacPermissionPane } from "../api/auth-and-machines";
import type { MessageArrival } from "../api/types";
import { animateLayout } from "../lib/animate-layout";
import { ComposerDraftManager } from "../lib/composer-drafts";
import { type ComposerShape, composerShape, type Overflow, textUnits } from "../lib/composer-shape";
import { wordsSent } from "../lib/message-attachments";
import { createVoiceInput } from "../lib/voice-input";
import { createVoiceConversation, type SpokenReply } from "../lib/voice-conversation";
import { createVoiceSounds } from "../lib/voice-sounds";
import { learnCorrections } from "../lib/voice-vocab";
import { attachAgain, attachmentsOf, bootstrapData, hasReadyAttachment, hostConfig, openSettings, showToast } from "../store/app-store";
import { createComposerEditor, EDITOR_LINE_PX } from "../ui/composer-editor";
import { mentionIcon } from "../ui/mention-icon";
import { traceText } from "./WorkTrace";
import type { QuestionSession } from "./QuestionPanel";

export interface Quote {
  text: string;
  pageBounds?: { origin: { x: number; y: number }; size: { width: number; height: number } };
}

interface DeskInput {
  prefix: string;
  files: string;
  draftScope: () => string;
  running: () => boolean;
  sending: () => boolean;
  send: (text: string, arrival: MessageArrival, spoken: boolean) => Promise<boolean>;
  stop: () => Promise<unknown>;
  said: () => readonly string[];
  reply: () => SpokenReply | null;
  writing?: () => string;
  question?: () => QuestionSession | null;
  keepBack?: (text: string) => string | null;
  roomy?: () => boolean;
  onSend?: () => void;
}

const desks = new Set<ComposerDesk>();
let typing: ComposerDesk | undefined;

const mainDesk = () => [...desks].find((desk) => desk.prefix === "");
export const composerInUse = () => typing ?? mainDesk();
export const focusComposer = () => mainDesk()?.focus();
export const toggleVoiceInput = () => {
  const desk = composerInUse();
  if (desk && untracked(desk.talk.active)) desk.talk.toggleMute();
  else desk?.voice.toggle();
};
export const openModelPicker = () => composerInUse()?.pickingModel.set(true);
export const toggleModelPicker = () => composerInUse()?.pickingModel.update((open) => !open);

const quoted = (quote: Quote, words: string) => `> ${quote.text.replace(/\n/g, "\n> ")}\n\n${words}`;

function createDrafts(scope: () => string, show: (content: string) => void) {
  const drafts = new ComposerDraftManager({
    storage: Storage,
    transport: () => {
      const host = hostConfig();
      const teamId = bootstrapData()?.teamId;
      if (!host || !teamId) return null;
      return {
        load: (of) => fetchComposerDraft(host, teamId, of),
        save: (of, content) => saveComposerDraft(host, teamId, of, content),
      };
    },
    onDraft: (of, content) => {
      if (untracked(scope) === of) show(content);
    },
  });
  cleanup(() => drafts.dispose());
  effect(() => {
    const of = scope();
    void hostConfig();
    void bootstrapData()?.teamId;
    untracked(() => void drafts.activate(of));
  });
  return drafts;
}

export function createComposerDesk(input: DeskInput) {
  const question = () => input.question?.() ?? null;
  const card = signal<QuestionSession | null>(null);
  effect(() => {
    const asked = question();
    if (asked) card.set(asked);
  });
  const pickingModel = signal(false);
  const quote = signal<Quote | null>(null);
  const selection = signal<Quote | null>(null);
  let typedLength = 0;
  let leaving: { scope: string; words: string } | null = null;

  const editor = createComposerEditor({
    onSubmit: (arrival) => {
      if (untracked(talk.active)) talk.saidIt();
      else if (untracked(voice.active)) voice.finish();
      else void sendDraft(arrival);
    },
    onUserChange: (next) => {
      const scope = untracked(input.draftScope);
      if (next === "" && leaving?.scope === scope) return;
      const pasted = next.length - typedLength > 1;
      typedLength = next.length;
      if (pasted && keptBack(next)) return;
      drafts.edit(scope, next);
    },
    mentionIcon,
  });
  const text = editor.text;
  const drafts = createDrafts(input.draftScope, (content) => {
    const shown = leaving?.scope === untracked(input.draftScope) && content === leaving.words ? "" : content;
    if (untracked(text) !== shown) editor.setText(shown);
  });
  effect(() => {
    void input.draftScope();
    untracked(() => {
      quote.set(null);
      selection.set(null);
    });
  });
  editor.recallFrom(() => (question() ? [] : input.said()));

  const voice = createVoiceInput({
    editor: editor.editor,
    host: () => hostConfig(),
    teamId: () => bootstrapData()?.teamId,
    machines: () => bootstrapData()?.machines ?? [],
    onProblem: (problem) =>
      showToast(problem.message, {
        tone: "warn",
        action: problem.settings
          ? { label: "打开系统设置", testID: "voice-open-settings", onPress: () => void openMacPermissionPane("privacy") }
          : undefined,
      }),
  });
  const talk = createVoiceConversation({
    voice,
    words: text,
    send: () => sendDraft("interrupt"),
    stop: input.stop,
    sending: input.sending,
    running: input.running,
    reply: input.reply,
    writing: input.writing ?? (() => ""),
    host: () => {
      const host = untracked(hostConfig);
      const teamId = untracked(bootstrapData)?.teamId;
      return host && teamId ? { host, teamId } : null;
    },
    onUnspoken: (why) =>
      showToast(why === "failed" ? traceText().voiceFailed : why === "stand-in" ? traceText().voiceStandIn : traceText().voiceUnspoken, {
        tone: "warn",
        action: why !== "no-voice" ? { label: "打开设置", testID: "voice-open-speaker", onPress: () => openSettings("voice") } : undefined,
      }),
  });
  createVoiceSounds({ talking: talk.active, hearing: () => voice.phase() === "listening" });
  effect(() => {
    void input.draftScope();
    untracked(() => {
      talk.end();
      voice.leave();
    });
  });
  effect(() => {
    if (!voice.active() && !talk.active()) return;
    untracked(() => {
      for (const other of desks) {
        if (other === desk) continue;
        other.talk.end();
        other.voice.leave();
      }
    });
  });

  const focus = () => editor.editor.focus();
  const draft = (words: string) => {
    editor.setText(words);
    drafts.edit(untracked(input.draftScope), words);
    focus();
  };
  const canSend = () => text().trim().length > 0 || hasReadyAttachment(input.files);

  const keptBack = (words: string): boolean => {
    const rest = input.keepBack?.(words) ?? null;
    if (rest === null) return false;
    const scope = untracked(input.draftScope);
    if (rest) drafts.edit(scope, rest);
    else void drafts.clear(scope);
    queueMicrotask(() => editor.setText(rest));
    return true;
  };

  const answer = (session: QuestionSession) => {
    if (!session.submit(untracked(text))) return;
    editor.setText("");
    void drafts.clear(untracked(input.draftScope));
  };
  const sendDraft = async (arrival: MessageArrival) => {
    const waiting = untracked(question);
    if (waiting) return answer(waiting);
    if (!untracked(canSend) || untracked(input.sending) || keptBack(untracked(text))) return;
    const scope = untracked(input.draftScope);
    const words = untracked(text);
    const about = untracked(quote);
    const heard = voice.consumeLastVoiceText();
    if (heard) learnCorrections(heard, words);
    const elsewhere = () => untracked(input.draftScope) !== scope;
    input.onSend?.();
    leaving = { scope, words };
    editor.setText("");
    const sent = await input.send(about ? quoted(about, words) : words, arrival, heard !== null && untracked(talk.active));
    leaving = null;
    const nothingNewTyped = !elsewhere() && !untracked(text);
    if (sent) {
      if (!elsewhere()) quote.set(null);
      if (nothingNewTyped || elsewhere()) void drafts.clear(scope);
    } else if (nothingNewTyped) {
      editor.setText(words);
      drafts.edit(scope, words);
    }
  };

  const slot = signal(0);
  const shape = signal<ComposerShape>("box");
  let overflow: Overflow | null = null;
  let measuredSlot = 0;
  const crowded = computed(
    () => attachmentsOf(input.files).length > 0 || quote() !== null || question() !== null || voice.active() || talk.active() || (input.roomy?.() ?? false),
  );
  const settle = () => {
    const room = slot();
    const next = composerShape({ text: text(), slot: room, crowded: crowded(), overflow });
    const resized = room !== measuredSlot;
    measuredSlot = room;
    if (next === untracked(shape)) return;
    if (!resized) animateLayout();
    shape.set(next);
  };
  effect(settle);
  const contentGrew = (height: number) => {
    const words = untracked(text);
    if (untracked(shape) !== "pill" || height <= EDITOR_LINE_PX || words === "") return;
    overflow = { units: textUnits(words), slot: untracked(slot) };
    untracked(settle);
  };

  const desk = {
    prefix: input.prefix,
    files: input.files,
    editor,
    text,
    voice,
    talk,
    pickingModel,
    quote,
    selection,
    question,
    card,
    shape,
    slot,
    canSend,
    running: input.running,
    sending: input.sending,
    stop: input.stop,
    focus,
    draft,
    draftsReady: () => drafts.activate(untracked(input.draftScope)),
    answer,
    sendDraft,
    contentGrew,
    sendAbout: (about: Quote, words: string) => input.send(quoted(about, words), "interrupt", false),
    takeBack: (content: string) => {
      attachAgain(input.files, content);
      draft([...wordsSent([content]), untracked(text).trim()].filter(Boolean).join("\n\n"));
    },
    focused: (on: boolean) => {
      if (on) typing = desk;
      else if (typing === desk) typing = undefined;
    },
  };
  desks.add(desk);
  cleanup(() => {
    voice.leave();
    desks.delete(desk);
    desk.focused(false);
  });
  return desk;
}

export type ComposerDesk = ReturnType<typeof createComposerDesk>;

export const DeskHere = context<ComposerDesk | null>(null);
