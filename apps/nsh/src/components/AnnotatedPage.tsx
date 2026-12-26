import { type Bounds, cleanup, computed, effect, keymap, signal, Text, untracked, View, type ViewRef, type WebViewRef } from "nsh";
import { Button } from "nsh/base";
import type { ArtifactNoteAnchor } from "../../../../packages/shared/src/records/artifact-note";
import { t } from "../i18n";
import { type PageRect, annotationEvent, annotationStateMessage } from "../lib/annotate-page";
import { roleWords } from "../lib/note-phrase";
import { addNote, annotating, changeNote, findNoteTarget, markSurface, nextNoteNumber, notesOn, noteTargetOf, noteToOpen, removeNote } from "../store/app-store";
import { createComposerEditor } from "../ui/composer-editor";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon } from "../ui/icons";
import { FILL, glassOverPage } from "../ui/surface-tokens";
import { InlineComposer } from "./InlineComposer";
import { PageView } from "./LiveBlocks";

const PIN_RADIUS = 12;

type Editing = { rect: PageRect } & ({ pick: string; anchor: ArtifactNoteAnchor; note?: undefined } | { note: string; pick?: undefined });

type Shown = { html: string; url?: undefined } | { url: string; html?: undefined };

export function AnnotatedPage(props: { testID: string; attachmentId: string; picture?: boolean; onPage?: (page: WebViewRef) => void; onLoad?: () => void } & Shown) {
  let page: WebViewRef | undefined;
  let frame: ViewRef | undefined;
  const loaded = signal(false);
  const editing = signal<Editing | null>(null);
  const origin = signal<{ x: number; y: number; width: number; height: number } | null>(null);
  const crops = new Map<string, { resolve: (dataUrl: string) => void; ready: Promise<string> }>();
  const on = () => annotating() === props.attachmentId;
  const target = () => noteTargetOf(props.attachmentId);
  const notes = () => {
    const found = target();
    return found ? notesOn(found) : [];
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
    if (at) origin.set({ x: at.pagePosition.x, y: at.pagePosition.y, width: at.bounds.size.width, height: at.bounds.size.height });
  };

  const close = () => {
    editing.set(null);
    session.setText("");
  };
  const save = () => {
    const now = editing();
    const body = session.text().trim();
    const file = target();
    if (!now || !body || !file) return;
    if (now.note !== undefined) void changeNote(now.note, body);
    else void addNote(file, { anchor: now.anchor, body, crop: cropOf(now.pick).ready });
    close();
  };
  const session = createComposerEditor(save);

  const edit = (next: Editing, words: string) => {
    void measure();
    session.setText(words);
    editing.set(next);
  };

  const receive = (data: string) => {
    const event = annotationEvent(data);
    if (!event || !on()) return;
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
      words: { roles: roleWords(), block: t("annotate.role.block"), sent: t("annotate.sent"), handled: t("annotate.handled") },
    });
  });
  const tell = () => page?.postMessage(untracked(state));

  effect(() => {
    void findNoteTarget(props.attachmentId);
  });
  effect(() => {
    const message = state();
    if (loaded()) page?.postMessage(message);
  });
  effect(() => {
    void props.html;
    loaded.set(false);
    untracked(close);
  });
  effect(() => {
    const id = props.attachmentId;
    markSurface(id, loaded());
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
      onLayout={() => void measure()}
    >
      <PageView
        testID={props.testID}
        html={props.html}
        url={props.url}
        bare={props.picture}
        scrollable={props.picture ? false : undefined}
        annotatable
        pageRef={(r) => {
          page = r;
          props.onPage?.(r);
        }}
        onAnnotate={receive}
        onLoad={() => {
          loaded.set(true);
          props.onLoad?.();
        }}
      />
      <If when={on() && !editing()}>
        <View style={{ position: "absolute", left: 0, right: 0, bottom: 14, pointerEvents: "box-none" }} class="items-center">
          <FloatingSurface preset="pill" testID="annotate-hint" style={glassOverPage()} class="h-9 flex-row items-center gap-2.5 pl-3.5 pr-1">
            <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
              {props.picture ? t("annotate.hintPicture") : t("annotate.hintPage")}
            </Text>
            <Button testID="annotate-done" onPress={() => annotating.set(null)} class={`h-7 items-center justify-center rounded-full px-3 ${FILL.selected}`}>
              <Text class="text-[13px] font-medium text-foreground">{t("annotate.done")}</Text>
            </Button>
          </FloatingSurface>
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
            busy={false}
            action={
              now().note !== undefined ? (
                <Button
                  testID="annotate-remove"
                  accessibilityLabel={t("annotate.remove")}
                  onPress={() => {
                    const id = now().note;
                    close();
                    if (id !== undefined) void removeNote(id);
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
