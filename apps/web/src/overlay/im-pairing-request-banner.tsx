import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAuth } from '../api/auth.js';
import { useImMutations, useImPairingRequests, useInstance } from '../api/hooks.js';
import { Button } from '../components/ui/button.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { imPlatformLabel } from '../coordinator/im-channel.js';
import { DEMO_MODE } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';

const APPROVE_ARM_DELAY_MS = 1_500;
const IM_BANNER_POLL_MS = 60_000;

function readDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

export function ImPairingRequestBanner() {
  const { t } = useI18n();
  const auth = useAuth();
  const hasFixtureScenario =
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('scenario');
  const enabled = !DEMO_MODE && !auth.gateOpen && !hasFixtureScenario;
  const [pageVisible, setPageVisible] = useState(readDocumentVisible);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const syncVisibility = () => setPageVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', syncVisibility);
    return () => document.removeEventListener('visibilitychange', syncVisibility);
  }, []);
  const instanceQ = useInstance(false);
  const teamId = instanceQ.data?.instance?.id;
  const imRequestsQ = useImPairingRequests(
    teamId,
    enabled,
    pageVisible ? IM_BANNER_POLL_MS : false,
  );
  const imMutations = useImMutations(teamId);
  const imRequests = imRequestsQ.data?.requests;
  const pendingIm = Array.isArray(imRequests)
    ? imRequests.find((request) => request.status === 'pending')
    : undefined;
  const pendingImId = pendingIm?.id;
  const [armedImId, setArmedImId] = useState<string | null>(null);

  useEffect(() => {
    if (pendingImId === undefined) {
      setArmedImId(null);
      return;
    }
    setArmedImId(null);
    const timer = window.setTimeout(() => setArmedImId(pendingImId), APPROVE_ARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [pendingImId]);

  if (!enabled || pendingIm === undefined) return null;

  const imApproveArmed = armedImId === pendingIm.id;
  const decideIm = (decision: 'approved' | 'rejected') => {
    if (decision === 'approved' && !imApproveArmed) return;
    imMutations.decidePairing.mutate(
      { id: pendingIm.id, decision },
      {
        onSuccess: () => {
          toastSuccess(decision === 'approved' ? t('已批准配对') : t('已拒绝配对'));
        },
        onError: (error) => toastError(t('处理配对请求失败，请重试。'), error),
      },
    );
  };

  const banner = (
    <div className="pointer-events-none fixed top-[calc(1rem+var(--titlebar-safe-top))] right-4 z-(--z-gate) flex w-80 max-w-[calc(100vw-32px)] flex-col gap-2">
      <div
        data-testid="im-pairing-request-banner"
        data-tauri-drag-region="false"
        role="status"
        className="desktop-titlebar-no-drag pointer-events-auto flex flex-col gap-2 rounded-(--radius-card) bg-popover p-4 shadow-(--popover-edge)"
      >
        <div className="flex flex-col gap-0.5">
          <p className="m-0 text-ui font-medium text-foreground">{t('有新的聊天配对请求')}</p>
          <p className="m-0 min-w-0 break-words text-ui text-content-secondary">
            {imPlatformLabel(pendingIm.platform, t)} · {pendingIm.senderName ?? pendingIm.senderId}
          </p>
        </div>
        <div className="flex items-center justify-end gap-2">
          <Button
            size="sm"
            variant="ghost"
            className="pointer-coarse:h-11"
            data-testid="im-pairing-banner-reject"
            disabled={imMutations.decidePairing.isPending}
            onClick={() => decideIm('rejected')}
          >
            {t('拒绝')}
          </Button>
          <Button
            size="sm"
            className="pointer-coarse:h-11"
            data-testid="im-pairing-banner-approve"
            disabled={imMutations.decidePairing.isPending || !imApproveArmed}
            onClick={() => decideIm('approved')}
          >
            {t('批准')}
          </Button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body !== null) {
    return createPortal(banner, document.body);
  }
  return banner;
}
