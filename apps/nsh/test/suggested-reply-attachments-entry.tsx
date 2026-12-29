import { mount, Text, View, Window } from "nsh";
import { Button } from "nsh/base";
import { ConversationPane } from "../src/components/ConversationPane";
import { connectAndBootstrap, pendingAttachments, submitMessage } from "../src/store/app-store";

void connectAndBootstrap({ url: "https://cairn.test", token: "t", name: "test" });

function Entry() {
  return (
    <Window title="Suggested Reply Attachments" defaultSize={{ width: 960, height: 760 }}>
      <View class="flex-1 bg-background">
        <View class="flex-row items-center justify-end gap-2 px-3 py-1">
          <Button
            testID="seed-ready-attachment"
            onPress={() => {
              pendingAttachments.set([
                {
                  id: "att-1",
                  fileName: "design-mock.png",
                  mimeType: "image/png",
                  sizeBytes: 42000,
                  token: "[[attachment:att-1:design-mock.png]]",
                  uploading: false,
                },
              ]);
            }}
          >
            <Text class="text-[11px] text-muted-foreground">Seed Ready</Text>
          </Button>
          <Button
            testID="seed-uploading-attachment"
            onPress={() => {
              pendingAttachments.set([
                {
                  id: "att-uploading",
                  fileName: "spec.pdf",
                  mimeType: "application/pdf",
                  sizeBytes: 12000,
                  uploading: true,
                },
              ]);
            }}
          >
            <Text class="text-[11px] text-muted-foreground">Seed Uploading</Text>
          </Button>
          <Button
            testID="send-reply-ui-action"
            onPress={() => {
              void submitMessage("Reply UI action", undefined, undefined, {
                includeComposerAttachments: false,
              });
            }}
          >
            <Text class="text-[11px] text-muted-foreground">ReplyUI Send</Text>
          </Button>
        </View>
        <View class="flex-1 min-h-0">
          <ConversationPane />
        </View>
      </View>
    </Window>
  );
}

mount(Entry);
