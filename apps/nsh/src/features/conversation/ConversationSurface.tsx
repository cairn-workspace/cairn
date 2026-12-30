import { type JSX, View, type ViewRef } from "nsh";
import type { CairnTodo } from "../../api/types";
import type { resolveTaskAccountState } from "../../lib/task-account";
import type { taskOriginConversation } from "../../lib/task-origin";
import { preparingLabel } from "../../lib/task-standing";
import type { TraceItem } from "../../lib/work-trace";
import {
  activeView,
  artifacts,
  currentConversationId,
  type currentOarSession,
  currentTodo,
  earlierError,
  earlierLoading,
  hasEarlierRecords,
  helperView,
  oarError,
  oarLoading,
  type outboxForWorker,
  type pendingInputs,
  sendQueuedOarInput,
  withdrawQueuedOarInput,
} from "../../store/app-store";
import { ConversationChiefTranscript, type ConversationChiefTranscriptProps } from "./ConversationChiefTranscript";
import { HelperTrace } from "./ConversationMenus";
import { OarTranscript, type OarTranscriptProps } from "./ConversationOarTranscript";
import { MachineHandoffBanner } from "../shell/MachineHandoffBanner";
import { TaskBeforeLogSection } from "../tasks/TaskOriginLink";

type QueuedInputItem = NonNullable<NonNullable<ReturnType<typeof currentOarSession>>["queuedInputs"]>[number];

export type ConversationSurfaceKind = "main" | "drawer";
export type ConversationSurfaceMode = "chief" | "worker";

export interface ConversationSurfaceBeforeLogProps {
  show: () => boolean;
  request: () => string;
  origin: () => ReturnType<typeof taskOriginConversation>;
  todo: () => CairnTodo | null | undefined;
}

export interface ConversationSurfaceProps {
  surface: ConversationSurfaceKind;
  mode: () => ConversationSurfaceMode;
  chief?: ConversationChiefTranscriptProps;
  worker?: OarTranscriptProps;
  beforeLog?: ConversationSurfaceBeforeLogProps;
  legacySlot?: JSX.Element;
}

export function ConversationSurface(props: ConversationSurfaceProps) {
  const worker = props.worker;
  const chief = props.chief;
  const beforeLog = props.beforeLog;
  return (
    <View testID={props.surface === "main" ? "conversation-surface-main" : "conversation-surface-drawer"} class="w-full gap-4">
      <If when={props.mode() === "worker" && Boolean(worker)}>
        <OarTranscript {...worker!} />
      </If>
      <If when={props.mode() === "chief" && Boolean(chief)}>
        <ConversationChiefTranscript {...chief!} />
      </If>
      {beforeLog ? (
        <TaskBeforeLogSection
          show={beforeLog.show}
          request={beforeLog.request}
          origin={beforeLog.origin}
          todo={beforeLog.todo}
        />
      ) : null}
      {props.legacySlot}
    </View>
  );
}

export interface MainConversationSurfaceProps {
  isOarView: () => boolean;
  groupedOar: () => TraceItem[];
  taskOrigin: () => ReturnType<typeof taskOriginConversation>;
  checkoutBranch: () => string | null;
  unechoedInputs: () => ReturnType<typeof pendingInputs>;
  queuedOarInputs: () => QueuedInputItem[];
  offlineWorkerMessages: () => ReturnType<typeof outboxForWorker>;
  taskReplies: () => string[];
  drawnPages?: () => ReadonlySet<string>;
  taskAccount: () => ReturnType<typeof resolveTaskAccountState>;
  taskRequest: () => string;
  onQuoteSelection: (text: string) => void;
  onRetryEarlier: () => void;
  onAssistantView?: (key: string, view: ViewRef | null) => void;
  chief: ConversationChiefTranscriptProps;
}

export function MainConversationSurface(props: MainConversationSurfaceProps) {
  const showBeforeLog = () =>
    Boolean(
      activeView().kind === "worker" &&
        currentTodo() &&
        ((!currentTodo()?.oarSessionId && !currentConversationId()) ||
          (props.isOarView() &&
            !helperView() &&
            !oarLoading() &&
            !oarError() &&
            props.groupedOar().length === 0 &&
            props.unechoedInputs().length === 0 &&
            Boolean(preparingLabel(currentTodo()?.execution?.preparing)))),
    );

  return (
    <ConversationSurface
      surface="main"
      mode={() => (props.isOarView() ? "worker" : "chief")}
      chief={props.chief}
      worker={{
        todo: currentTodo,
        groupedOar: props.groupedOar,
        taskOrigin: props.taskOrigin,
        checkoutBranch: props.checkoutBranch,
        unechoedInputs: props.unechoedInputs,
        queuedOarInputs: props.queuedOarInputs,
        offlineWorkerMessages: props.offlineWorkerMessages,
        artifacts,
        taskReplies: props.taskReplies,
        drawnPages: props.drawnPages,
        taskAccount: props.taskAccount,
        taskRequest: props.taskRequest,
        recordsLoading: oarLoading,
        recordsError: oarError,
        hasEarlier: hasEarlierRecords,
        earlierLoading,
        earlierError,
        onRetryEarlier: props.onRetryEarlier,
        selectionSource: "main",
        onQuoteSelection: props.onQuoteSelection,
        onAssistantView: props.onAssistantView,
        helperShown: () => Boolean(helperView()),
        helperNode: () => <HelperTrace onAssistantView={props.onAssistantView} />,
        handoffNode: () => <MachineHandoffBanner />,
        onSendQueued: (q) => {
          const sid = currentTodo()?.oarSessionId;
          if (sid) void sendQueuedOarInput(sid, q);
        },
        onWithdrawQueued: (id) => {
          const sid = currentTodo()?.oarSessionId;
          if (sid) void withdrawQueuedOarInput(sid, id);
        },
      }}
      beforeLog={{
        show: showBeforeLog,
        request: props.taskRequest,
        origin: props.taskOrigin,
        todo: currentTodo,
      }}
    />
  );
}
