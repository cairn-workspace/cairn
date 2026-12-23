export const CAIRN_HEADERS = {
  filename: 'x-cairn-filename',
  caption: 'x-cairn-caption',
  connectionId: 'x-cairn-connection-id',
  totalSize: 'x-cairn-total-size',
  rangeStart: 'x-cairn-range-start',
  rangeEnd: 'x-cairn-range-end',
  partial: 'x-cairn-partial',
  oauthStatus: 'x-cairn-oauth-status',
  oauthKind: 'x-cairn-oauth-kind',
  oauthReason: 'x-cairn-oauth-reason',
  oauthConnector: 'x-cairn-oauth-connector',
  signalTicket: 'x-cairn-signal-ticket',
  enrollRunnerName: 'x-cairn-enroll-runner-name',
  delivery: 'x-cairn-delivery',
  refresh: 'x-cairn-refresh',
  automationId: 'x-cairn-automation-id',
  ownerChannel: 'x-cairn-owner-channel',
  computerAck: 'x-cairn-computer-ack',
  browserAuth: 'x-cairn-browser-auth',
} as const;

export type CairnHeaderName = (typeof CAIRN_HEADERS)[keyof typeof CAIRN_HEADERS];
