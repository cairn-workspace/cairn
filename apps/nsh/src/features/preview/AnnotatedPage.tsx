import { type Bounds, cleanup, computed, effect, keymap, signal, Text, untracked, View, type ViewRef, type WebViewRef } from "nsh";
import { Button } from "nsh/base";
import type { ArtifactNoteAnchor } from "../../../../../packages/shared/src/protocol/artifact-note";
import { t } from "../../i18n";
import {
  ANNOTATION_HANDSHAKE_TIMEOUT_MS,
  annotationEvent,
  annotationHandshakeMessage,
  annotationStateMessage,
  type PageRect,
} from "../../lib/annotate-page";
import {
  type AnnotationSurfaceState,
  INITIAL_ANNOTATION_SURFACE,
  isAnnotationSurfaceReady,
  reduceAnnotationSurface,
} from "../../lib/annotate-surface";
import { roleWords } from "../../lib/note-phrase";
import { stagePortalActive } from "../../lib/stage-portal";
import { addNote, annotating, changeNote, findNoteTarget, markSurface, nextNoteNumber, notesOn, noteTargetOf, noteToOpen, removeNote } from "../../store/app-store";
import { createComposerEditor } from "../../ui/composer-editor";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { FloatingSurface } from "../../ui/floating-primitives";
import { Icon } from "../../ui/icons";
import { FILL, glassOverPage } from "../../ui/surface-tokens";
import { InlineComposer } from "../conversation/InlineComposer";
import { PageView } from "../conversation/LiveBlocks";

const PIN_RADIUS = 12;

type Editing = { rect: PageRect } & ({ pick: string; anchor: ArtifactNoteAnchor; note?: undefined } | { note: string; pick?: undefined });

type Shown = { html: string; url?: undefined } | { url: string; html?: undefined };

export function renderAnnotateGlassPill(props: {
  testID: string;
  doneTestID: string;
  countTestID?: string;
  picture: boolean;
  draftCount: number;
  dark?: boolean;
  onDone: () => void;
}) {
  return (
    <FloatingSurface
      preset="pill"
      testID={props.testID}
      style={glassOverPage()}
      class="h-10 flex-row items-center gap-2 pl-2 pr-1.5"
    >
      <View
        class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${
          props.dark ? "bg-white/[0.16]" : "bg-foreground/[0.08]"
        }`}
      >
        <Icon name="pen-tool" size={12} tone={props.dark ? "viewer" : "fg"} />
      </View>
      <Text
        class={`text-[13px] font-medium ${props.dark ? "text-white" : "text-foreground"}`}
        style={{ numberOfLines: 1, userSelect: "none" }}
      >
        {props.picture ? t("annotate.hintPicture") : t("annotate.hintPage")}
      </Text>
      <If when={props.draftCount > 0}>
        <View
          testID={props.countTestID}
          class={`h-5 items-center justify-center rounded-full px-2 ${
            props.dark ? "bg-white/[0.18]" : "bg-primary/15"
          }`}
        >
          <Text
            class={`text-[11px] font-semibold ${props.dark ? "text-white" : "text-primary"}`}
            style={{ fontVariant: ["tabular-nums"], userSelect: "none" }}
          >
            {t("annotate.draftCount", { count: props.draftCount })}
          </Text>
        </View>
      </If>
      <Button
        testID={props.doneTestID}
        onPress={props.onDone}
        class="h-7 items-center justify-center rounded-full bg-primary px-3.5 hover:bg-primary/90 active:bg-primary/75"
      >
        <Text class="text-[13px] font-medium text-primary-foreground" style={{ userSelect: "none" }}>
          {t("annotate.done")}
        </Text>
      </Button>
    </FloatingSurface>
  );
}

export function AnnotatedPage(props: { testID: string; attachmentId: string; active?: boolean; picture?: boolean; onPage?: (page: WebViewRef) => void; onLoad?: () => void } & Shown) {
  let page: WebViewRef | undefined;
  let frame: ViewRef | undefined;
  const surface = signal<AnnotationSurfaceState>(INITIAL_ANNOTATION_SURFACE);
  const editing = signal<Editing | null>(null);
  const origin = signal<{ x: number; y: number; width: number; height: number } | null>(null);
  const crops = new Map<string, { resolve: (dataUrl: string) => void; ready: Promise<string> }>();
  const on = () => props.active !== false && annotating() === props.attachmentId;
  const target = () => noteTargetOf(props.attachmentId);
  const notes = () => {
    const found = target();
    return found ? notesOn(found) : [];
  };
  const draftCount = () => notes().filter((note) => note.status === "draft").length;
  const activePinNumber = () => {
    const now = editing();
    if (!now) return null;
    if (now.note !== undefined) return notes().find((candidate) => candidate.id === now.note)?.n ?? null;
    const file = target();
    return file ? nextNoteNumber(file) : 1;
  };

  const cropOf = (id: string) => {
    const known = crops.get(id);
    if (known) return known;
    let resolve: (dataUrl: string) => void = () => {};
    const ready = new Promise<string>((done) => {
      resolve = done;
    });
    const made = { resolve, ready };
    crops.set(id, made);
    return made;
  };

  const measure = async () => {
    const at = await frame?.measure();
    if (!at) return;
    const next = { x: at.pagePosition.x, y: at.pagePosition.y, width: at.bounds.size.width, height: at.bounds.size.height };
    const prev = untracked(origin);
    if (
      prev &&
      prev.x === next.x &&
      prev.y === next.y &&
      prev.width === next.width &&
      prev.height === next.height
    ) {
      return;
    }
    origin.set(next);
  };

  let measureScheduled = false;
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });
  const scheduleMeasure = () => {
    if (!untracked(on) && untracked(notes).length === 0) return;
    if (measureScheduled) return;
    measureScheduled = true;
    const run = () => {
      measureScheduled = false;
      if (disposed) return;
      if (!untracked(on) && untracked(notes).length === 0) return;
      void measure();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else queueMicrotask(run);
  };

  const noteAction = useFallibleAction<"save" | "remove">({ resetOn: () => props.attachmentId });
  let lastFailedRemoveId: string | null = null;
  const close = () => {
    editing.set(null);
    session.setText("");
    noteAction.clearError();
  };
  const save = () => {
    const now = editing();
    const body = session.text().trim();
    const file = target();
    if (!now || !body || !file) return;
    lastFailedRemoveId = null;
    void noteAction
      .run(
        async () => {
          if (now.note !== undefined) await changeNote(now.note, body);
          else await addNote(file, { anchor: now.anchor, body, crop: cropOf(now.pick).ready });
        },
        { key: "save", fallbackError: t("annotate.saveFailed") },
      )
      .then((ok) => {
        if (ok) close();
      });
  };
  const removeActiveNote = (id: string) => {
    lastFailedRemoveId = id;
    void noteAction
      .run(() => removeNote(id), { key: "remove", fallbackError: t("annotate.removeFailed") })
      .then((ok) => {
        if (ok) {
          lastFailedRemoveId = null;
          close();
        }
      });
  };
  const session = createComposerEditor(save);

  const edit = (next: Editing, words: string) => {
    void measure();
    session.setText(words);
    editing.set(next);
  };

  const receive = (data: string) => {
    const event = annotationEvent(data);
    if (!event) return;
    if (event.kind === "ready") {
      surface.update((now) => reduceAnnotationSurface(now, { type: "layer-ready", generation: event.generation }));
      return;
    }
    if (event.kind === "failed") {
      surface.update((now) => reduceAnnotationSurface(now, { type: "layer-failed", generation: event.generation }));
      if (annotating() === props.attachmentId) annotating.set(null);
      close();
      return;
    }
    if (!on()) return;
    if (event.kind === "crop") return cropOf(event.id).resolve(event.dataUrl);
    if (event.kind === "leave") return editing() ? close() : annotating.set(null);
    if (event.kind === "moved") return editing.update((now) => (now ? { ...now, rect: event.rect } : now));
    if (event.kind === "open") {
      const note = notes().find((candidate) => candidate.id === event.id);
      noteToOpen.set(null);
      if (note?.status === "draft") edit({ note: note.id, rect: event.rect }, note.body);
      return;
    }
    if (editing() && session.text().trim() !== "") return tell();
    edit({ pick: event.id, anchor: event.anchor, rect: event.rect }, "");
  };

  const state = computed(() => {
    const file = target();
    const now = editing();
    return annotationStateMessage({
      on: on(),
      next: file ? nextNoteNumber(file) : 1,
      picking: now?.pick ?? null,
      editing: now?.note ?? null,
      reveal: on() ? noteToOpen() : null,
      pins: notes().map(({ id, n, status, body, anchor }) => ({ id, n, status, body, anchor })),
      words: {
        roles: roleWords(),
        block: t("annotate.role.block"),
        sent: t("annotate.sent"),
        handled: t("annotate.handled"),
        draft: t("annotate.draft"),
        editHint: t("annotate.clickToEdit"),
      },
    });
  });
  const tell = () => page?.postMessage(untracked(state));

  effect(() => {
    void findNoteTarget(props.attachmentId);
  });
  effect(() => {
    const message = state();
    if (isAnnotationSurfaceReady(surface())) page?.postMessage(message);
  });
  let lastSource: string | null = null;
  effect(() => {
    const source = `${props.url ?? ""}\0${props.html ?? ""}`;
    if (lastSource === null) {
      lastSource = source;
      return;
    }
    if (source === lastSource) return;
    lastSource = source;
    surface.update((now) => reduceAnnotationSurface(now, { type: "reset" }));
    untracked(close);
    if (untracked(annotating) === props.attachmentId) annotating.set(null);
  });
  effect(() => {
    const now = surface();
    if (!now.pageLoaded || now.status !== "pending") return;
    const generation = now.generation;
    const timer = setTimeout(() => {
      surface.update((current) => reduceAnnotationSurface(current, { type: "timeout", generation }));
      if (untracked(annotating) === props.attachmentId) annotating.set(null);
    }, ANNOTATION_HANDSHAKE_TIMEOUT_MS);
    cleanup(() => clearTimeout(timer));
  });
  effect(() => {
    const id = props.attachmentId;
    markSurface(id, isAnnotationSurfaceReady(surface()));
    cleanup(() => markSurface(id, false));
  });
  effect(() => {
    if (!on()) return untracked(close);
    void measure();
    cleanup(
      keymap.bind(
        {
          escape: () => {
            if (!editing()) annotating.set(null);
          },
        },
        { when: "always" },
      ),
    );
  });

  const spot = (now: Editing): Bounds => {
    const at = origin() ?? { x: 0, y: 0, width: 0, height: 0 };
    const pin = now.rect.height > 0 ? 0 : PIN_RADIUS;
    const top = Math.max(0, Math.min(now.rect.y - pin, at.height));
    const bottom = Math.max(top, Math.min(now.rect.y + now.rect.height + pin, at.height));
    return { origin: { x: at.x + now.rect.x, y: at.y + top }, size: { width: now.rect.width, height: bottom - top } };
  };

  return (
    <View
      testID={`${props.testID}-frame`}
      ref={(r: ViewRef) => {
        frame = r;
      }}
      class="flex-1"
      onLayout={scheduleMeasure}
    >
      <PageView
        testID={props.testID}
        html={props.html}
        url={props.url}
        bare={props.picture}
        scrollable={props.picture ? false : undefined}
        zoomable={!props.picture}
        annotatable
        pageRef={(r) => {
          page = r;
          props.onPage?.(r);
        }}
        onAnnotate={receive}
        onLoad={() => {
          surface.update((now) => reduceAnnotationSurface(now, { type: "page-load" }));
          page?.postMessage(annotationHandshakeMessage(untracked(surface).generation));
          props.onLoad?.();
        }}
      />
      <If when={on() && !editing() && !stagePortalActive()}>
        <View style={{ position: "absolute", left: 0, right: 0, bottom: 16, pointerEvents: "box-none" }} class="items-center gap-1.5">
          <InlineErrorSlot
            testID="annotate-action-error"
            compact
            message={noteAction.error()}
            onRetry={() => {
              if (lastFailedRemoveId) removeActiveNote(lastFailedRemoveId);
              else save();
            }}
            onDismiss={() => {
              lastFailedRemoveId = null;
              noteAction.clearError();
            }}
          />
          {renderAnnotateGlassPill({
            testID: "annotate-hint",
            doneTestID: "annotate-done",
            countTestID: "annotate-draft-count",
            picture: Boolean(props.picture),
            draftCount: draftCount(),
            dark: Boolean(props.picture),
            onDone: () => annotating.set(null),
          })}
        </View>
      </If>
      <If when={on() && origin() ? editing() : null}>
        {(now) => (
          <InlineComposer
            testID="annotate-note"
            session={session}
            at={spot(now())}
            area={{ left: origin()!.x, width: origin()!.width }}
            placement="bottom"
            overPage
            placeholder={t("annotate.placeholder")}
            busy={noteAction.pending()}
            leading={
              activePinNumber() !== null ? (
                <View testID="annotate-note-pin" class="h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-primary px-1.5">
                  <Text class="text-[11px] font-semibold text-primary-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                    {String(activePinNumber())}
                  </Text>
                </View>
              ) : undefined
            }
            action={
              now().note !== undefined ? (
                <Button
                  testID="annotate-remove"
                  accessibilityLabel={t("annotate.remove")}
                  disabled={noteAction.pending()}
                  onPress={() => {
                    const id = now().note;
                    if (id !== undefined) removeActiveNote(id);
                  }}
                  class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
                >
                  <Icon name="trash" size={16} tone="muted" />
                </Button>
              ) : undefined
            }
            onSend={save}
            onClose={close}
          />
        )}
      </If>
    </View>
  );
}
