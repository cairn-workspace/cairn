import type { MachineOfflineReason } from '@cairn/shared';
import { isInternalRunner } from '@cairn/shared/machine-display-name';

export interface DispatchOutcomeInput {
  readonly status: string;
  readonly machineName?: string | null;
  readonly offlineReason?: MachineOfflineReason | null;
  readonly modelFallback?: {
    readonly from: string;
    readonly to: string;
    readonly reason: 'rate_limited' | 'unavailable';
  };
}

export interface SteerOutcomeInput {
  readonly mode: 'live_steer' | 'followup_resume' | 'followup_queued' | 'deduplicated';
  readonly machineName?: string | null;
  readonly offlineReason?: MachineOfflineReason | null;
  readonly parkedOffline?: boolean;
  readonly forwardedAttachments?: number;
}

export interface StopOutcomeInput {
  readonly status: string;
  readonly delivered: boolean;
}

export interface InspectStatusInput {
  readonly status: string;
  readonly machineName?: string | null;
  readonly offlineReason?: MachineOfflineReason | null;
}

export function sanitizeDisplayMachineName(raw?: string | null): string | null {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '' || isInternalRunner({ name: trimmed })) return null;
  const cleaned = trimmed.replace(/\.local$/i, '').trim();
  return cleaned === '' ? null : cleaned;
}

const PLAIN_REPORT_REMINDER =
  'Report the situation to the owner in plain everyday language (whether it started or why it is waiting, and what happens next); cite any task ONLY with its `[title](todo:<id>)` link (never plain-text titles); never quote internal status or phase codes, never talk about queues, omit machine names in default dispatch confirmations, and never output runner IDs, .local suffixes, or raw hostnames (mention a clean display name only when the owner explicitly asked to run on or inspect a specific machine).';

function describeHostOffline(host: string, reason?: MachineOfflineReason | null): string {
  switch (reason) {
    case 'closed':
      return `${host} was closed`;
    case 'asleep':
      return `${host} is asleep`;
    case 'connection_lost':
      return `${host} lost its connection (check whether it is asleep, has no network, or has no power)`;
    default:
      return `${host} is currently offline`;
  }
}

export function describeDispatchOutcome(input: DispatchOutcomeInput): {
  readonly summary: string;
  readonly note: string;
} {
  const host = sanitizeDisplayMachineName(input.machineName);
  switch (input.status) {
    case 'parked_offline': {
      const summary = host
        ? `Waiting because ${describeHostOffline(host, input.offlineReason)}; the task will start automatically as soon as ${host} reconnects.`
        : 'Waiting because no computer is currently online; the task will start automatically as soon as one reconnects.';
      return {
        summary,
        note: `${summary} Briefly tell the owner and offer clear choices (wait for reconnect, or save/cancel for now), then end your turn. ${PLAIN_REPORT_REMINDER}`,
      };
    }
    case 'rate_limited': {
      const summary =
        'Waiting for the model usage limit to reset; the task will start automatically once capacity is available.';
      return {
        summary,
        note: `${summary} Briefly tell the owner and end your turn now. ${PLAIN_REPORT_REMINDER}`,
      };
    }
    case 'failed': {
      const summary = host
        ? `Could not start the task on ${host}.`
        : 'Could not start the task on the selected computer.';
      return {
        summary,
        note: `${summary} Explain the issue plainly to the owner. ${PLAIN_REPORT_REMINDER}`,
      };
    }
    default: {
      const started = host
        ? `Started on ${host}; Cairn will report back automatically when it finishes.`
        : 'Started on an online computer; Cairn will report back automatically when it finishes.';
      const fallback = input.modelFallback;
      const summary =
        fallback === undefined
          ? started
          : `${fallback.from} is ${fallback.reason === 'rate_limited' ? 'rate limited' : 'unavailable'}, so this task uses the next top model ${fallback.to}. ${started}`;
      const noteLead =
        fallback === undefined
          ? 'Task started; Cairn will report back automatically when it finishes.'
          : `${fallback.from} is ${fallback.reason === 'rate_limited' ? 'rate limited' : 'unavailable'}, so this task uses the next top model ${fallback.to}. Task started; Cairn will report back automatically when it finishes.`;
      return {
        summary,
        note: `${noteLead} Briefly confirm${fallback === undefined ? '' : ' (mention the model switch in one short clause)'} and end your turn now. ${PLAIN_REPORT_REMINDER}`,
      };
    }
  }
}

function describeForwardedAttachments(count: number): string {
  if (count === 0) return '';
  return count === 1
    ? " The owner's attachment went with it."
    : ` The owner's ${count} attachments went with it.`;
}

export function describeSteerOutcome(input: SteerOutcomeInput): string {
  return `${describeSteerDelivery(input)}${describeForwardedAttachments(input.forwardedAttachments ?? 0)}`;
}

function describeSteerDelivery(input: SteerOutcomeInput): string {
  if (input.mode === 'deduplicated') {
    return 'Skipped duplicate: this exact message was already sent to this task.';
  }
  const host = sanitizeDisplayMachineName(input.machineName);
  if (input.mode === 'live_steer') {
    return host
      ? `Follow-up message delivered to the running task on ${host}.`
      : 'Follow-up message delivered to the running task.';
  }
  if (input.mode === 'followup_queued') {
    if (input.parkedOffline) {
      return 'Follow-up attached to the waiting task; it will run together as soon as a computer comes online.';
    }
    return host
      ? `Follow-up received; it will continue on ${host} after the current step finishes.`
      : 'Follow-up received; it will continue after the current step finishes.';
  }
  return host
    ? `Follow-up sent; the task resumed on ${host} and will report back automatically when finished.`
    : 'Follow-up sent; the task resumed on an online computer and will report back automatically when finished.';
}

export function describeStopOutcome(input: StopOutcomeInput): string {
  if (input.delivered) return 'Stop request sent; the task is shutting down now.';
  if (input.status === 'disposed' || input.status === 'failed')
    return 'The task is already stopped.';
  return 'The task has been marked to stop.';
}

export function describeInspectStatus(input: InspectStatusInput): string {
  const host = sanitizeDisplayMachineName(input.machineName);
  const onHost = host ? ` on ${host}` : '';
  switch (input.status) {
    case 'opening':
      return `Starting up${onHost}.`;
    case 'active':
      return `Running${onHost}.`;
    case 'warm_idle':
      return `Finished and ready for follow-up${onHost}.`;
    case 'parked_offline':
      return host
        ? `Waiting because ${describeHostOffline(host, input.offlineReason)}; will start automatically once it reconnects.`
        : 'Waiting because no computer is online; will start automatically once one reconnects.';
    case 'rate_limited':
      return 'Paused due to model usage limits; will resume automatically once capacity resets.';
    case 'waiting_approval':
      return `Waiting for owner approval${onHost}.`;
    case 'waiting_question':
      return `Waiting for the owner to answer a question${onHost}.`;
    case 'needs_attention':
      return `Needs owner attention${onHost}.`;
    case 'stopping':
      return `Shutting down${onHost}.`;
    case 'disposed':
      return `Finished${onHost}.`;
    case 'failed':
      return `Failed${onHost}.`;
    default:
      return `In progress${onHost}.`;
  }
}
