import { mount, signal, Storage, View } from "nsh";
import { setLocale } from "../../src/i18n";
import { DocumentPreviewPane } from "../../src/features/preview/DocumentPreviewPane";

const shown = signal<{ path: string; ext: string } | null>(null);
void Storage.getItem("document").then((saved) => shown.set(saved ? JSON.parse(saved) : null));

setLocale("zh-CN");
mount(() => (
    <View class="flex-1 bg-background">
      <If when={shown()}>
        {(file) => {
          const title = file().path.slice(file().path.lastIndexOf("/") + 1);
          return (
            <DocumentPreviewPane
              item={{
                artifact: { id: title, attachmentId: "", fileName: title, seq: 0 },
                id: `file:${file().path}`,
                title,
                subtitle: file().path,
                html: "",
                document: file(),
              }}
            />
          );
        }}
      </If>
    </View>
));
