import { mount, View } from "nsh";
import { UpdatedNotice } from "../src/features/shell/UpdatedNotice";
import { setLocale } from "../src/i18n";
import { noteAppVersion } from "../src/store/app-store";

function BilingualUpdatedNoticeEntry() {
  setLocale("en-US");
  void noteAppVersion("0.2.0");
  return (
    <View testID="entry" class="w-[264px]">
      <UpdatedNotice />
    </View>
  );
}

mount(BilingualUpdatedNoticeEntry);
