import { mount, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { FileDropOverlay } from "../src/features/conversation/FileDropOverlay";

function FileDropOverlayEntry() {
  return (
    <Window id="file-drop-preview" title="FileDropOverlay" defaultSize={{ width: 1280, height: 820 }}>
      <View class="flex-1 bg-background p-12 gap-6 justify-center">
        <View class="rounded-2xl border border-border bg-card p-8 gap-3">
          <Text class="text-[22px] font-semibold text-foreground">Cairn Conversation Preview</Text>
          <Text class="text-[15px] text-muted-foreground">
            Drop images, documents, or videos here to attach them to the current thread.
          </Text>
          <View class="flex-row gap-3 pt-2">
            <View class="h-10 w-36 rounded-lg bg-primary" />
            <View class="h-10 w-28 rounded-lg bg-accent border border-border" />
            <View class="h-10 w-44 rounded-lg bg-muted" />
          </View>
        </View>
        <View class="rounded-2xl border border-border bg-sidebar p-8 gap-2">
          <Text class="text-[16px] font-medium text-foreground">Background Contrast Check</Text>
          <Text class="text-[14px] text-muted-foreground">
            High-contrast shapes behind the overlay verify the frosted backdrop blur scrim renders clearly.
          </Text>
        </View>
        <FileDropOverlay active={true} />
      </View>
    </Window>
  );
}

mount(FileDropOverlayEntry);
