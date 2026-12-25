import { signal } from "nsh";
import { setTodoQuotaResume } from "../../api/cairn-client";
import { t } from "../../i18n";
import { showToast } from "../../lib/toast";
import { refreshBootstrapQuiet } from "./sessions";
import { bootstrapData, errorText, hostConfig } from "./state";

export const quotaResumeBusyTodoId = signal<string | null>(null);

export async function toggleTodoQuotaResume(todoId: string, resume: boolean): Promise<boolean> {
  const host = hostConfig();
  if (!host || quotaResumeBusyTodoId() === todoId) return false;
  quotaResumeBusyTodoId.set(todoId);
  try {
    const result = await setTodoQuotaResume(host, todoId, resume);
    const current = bootstrapData();
    if (current) {
      const nextResumeAt = result?.userResumeAt ?? null;
      bootstrapData.set({
        ...current,
        todos: current.todos.map((item) =>
          item.id === todoId && item.quotaWait
            ? { ...item, quotaWait: { ...item.quotaWait, userResumeAt: nextResumeAt } }
            : item,
        ),
      });
    }
    await refreshBootstrapQuiet();
    return true;
  } catch (err) {
    showToast(t("quotaResume.failed", { message: errorText(err) }), { tone: "error" });
    return false;
  } finally {
    if (quotaResumeBusyTodoId() === todoId) quotaResumeBusyTodoId.set(null);
  }
}
