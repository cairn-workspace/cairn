import { useApiMutations } from '../api/hooks.js';
import { toastError } from '../components/ui/toaster.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';

export function quotaResumeArmed(todo: Pick<TodoRecord, 'quotaWait'>): boolean {
  return todo.quotaWait?.userResumeAt != null;
}

export function useQuotaResume(teamId: string | undefined, todo: TodoRecord) {
  const { t } = useI18n();
  const mutations = useApiMutations(teamId);
  const armed = quotaResumeArmed(todo);
  const cancel = () => {
    if (mutations.quotaResume.isPending || !armed) return;
    mutations.quotaResume.mutate(
      { todoId: todo.id, resume: false },
      { onError: (error) => toastError(t('取消自动继续失败，请重试。'), error) },
    );
  };
  const toggle = () => {
    if (mutations.quotaResume.isPending) return;
    mutations.quotaResume.mutate(
      { todoId: todo.id, resume: !armed },
      { onError: (error) => toastError(t('取消自动继续失败，请重试。'), error) },
    );
  };
  return { cancel, toggle, armed, pending: mutations.quotaResume.isPending };
}
