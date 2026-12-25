import type { open } from "./open-app";

type OpenApp = Awaited<ReturnType<typeof open>>;

export async function taskTabMenu(app: OpenApp, todoId: string, group: string) {
  const inGroup = () => (app.menu() ?? []).filter((item) => item.label.startsWith(`${group} > `));
  const deadline = Date.now() + 5000;
  while (inGroup().length === 0) {
    if (Date.now() > deadline) throw new Error(`the tab's menu never had ${group}: ${JSON.stringify(app.menu())}`);
    await app.rightClick(`right-task-tab-${todoId}`);
  }
  return inGroup().map((item) => ({ ...item, label: item.label.slice(group.length + 3) }));
}
