import { mount, View } from "nsh";
import { ConnectionNotice } from "../src/features/shell/ConnectionNotice";
import { NoticeCorner, ToastBanner } from "../src/features/shell/ToastBanner";
import { UpdatedNotice } from "../src/features/shell/UpdatedNotice";
import { showToast } from "../src/lib/toast";
import { connectionError, connectionState, noteAppVersion } from "../src/store/app-store";

const LINES = {
  short: () => showToast("已复制链接"),
  long: () => showToast("已把登录页的改动、三张截图和测试记录一起放进这个任务的成果里，随时可以打开看，也能直接发给别人"),
  error: () => showToast("没有保存：服务器说这个项目已经归档，请先恢复它，再改名，改完以后其他电脑会自动更新，不用再逐台手动改一遍", { tone: "error" }),
  undo: () => showToast("已归档「写 1.8 版更新日志」", { action: { label: "撤销", testID: "undo", onPress: () => {} } }),
};

export function showCorner(line: keyof typeof LINES, all = false) {
  if (all) {
    connectionState.set("error");
    connectionError.set("连不上 cairn.test，稍后再试");
    void noteAppVersion("0.2.0");
  }
  LINES[line]();
  mount(() => (
    <View class="flex-1 bg-background">
      <NoticeCorner>
        <ConnectionNotice />
        <UpdatedNotice />
        <ToastBanner />
      </NoticeCorner>
    </View>
  ));
}
