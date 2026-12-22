import { ACCOUNT_VENDOR_NAMES, type AccountVendor } from './records/runner-accounts.js';
import { type TurnErrorKind, turnErrorKind } from './records/turn-error.js';
import { runtimeUpdateRequired } from './task-failure.js';

export interface TurnErrorSource {
  message: string;
  failureCode?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  elapsedMs?: number | undefined;
  waitMs?: number | undefined;
  block?: { vendor: AccountVendor; machineName: string } | undefined;
}

export type TurnFailureAction =
  | 'sign-in'
  | 'install'
  | 'update'
  | 'retry'
  | 'continue'
  | 'swap'
  | 'pick'
  | 'provider'
  | 'key'
  | 'settings';

export interface TurnErrorCopy {
  kind: TurnErrorKind;
  title: string;
  why: string;
  vars: Record<string, string>;
  actions: TurnFailureAction[];
}

export type TurnRole = 'coordinator' | 'worker';

export function messageWaits(error: TurnErrorSource): boolean {
  return error.message !== '';
}

export function turnErrorCopy(
  error: TurnErrorSource,
  onMac: boolean,
  role: TurnRole = 'coordinator',
): TurnErrorCopy {
  const isWorker = role === 'worker';
  const kind = turnErrorKind(error.message, error.failureCode);
  const named = error.provider !== undefined;
  const vars: Record<string, string> = {
    provider: error.provider ?? '',
    model: error.model ?? '',
    minutes: String(Math.round((error.elapsedMs ?? 0) / 60_000)),
    seconds: String(Math.max(1, Math.round((error.waitMs ?? 60_000) / 1000))),
    machine: error.block?.machineName ?? '',
    vendor: error.block === undefined ? '' : ACCOUNT_VENDOR_NAMES[error.block.vendor],
  };
  const copy = (title: string, why: string, actions: TurnFailureAction[]): TurnErrorCopy => ({
    kind,
    title,
    why,
    vars,
    actions,
  });
  switch (kind) {
    case 'sign-in':
      return copy(
        error.model !== undefined
          ? '用 {model} 要先在 {machine} 上登录{vendor}'
          : 'Coordinator 要先在 {machine} 上登录{vendor}',
        messageWaits(error) ? '登录完成后，这条消息会自动发出。' : '登录完成后就能用。',
        ['sign-in', 'settings'],
      );
    case 'install':
      return copy(
        error.model !== undefined
          ? '用 {model} 要先在 {machine} 上安装{vendor}'
          : 'Coordinator 要先在 {machine} 上安装{vendor}',
        messageWaits(error) ? '安装并登录后，这条消息会自动发出。' : '安装并登录后就能用。',
        ['install', 'settings'],
      );
    case 'workspace-wait':
      return copy(
        '另一个对话占用了这个工作区',
        '这条消息等了 {seconds} 秒，工作区仍然被另一个对话占用。等它完成后重新发送这条消息即可。',
        ['retry'],
      );
    case 'timeout':
      return copy(
        '模型响应超时',
        (error.elapsedMs ?? 0) < 60_000
          ? isWorker
            ? '模型没有响应，本轮已停止。通常是服务商响应慢，重试即可；频繁出现时，请为这个任务更换模型。'
            : '模型没有响应，本轮已停止。通常是服务商响应慢，重试即可；频繁出现时，请为 Coordinator 更换模型。'
          : named && error.model !== undefined
            ? isWorker
              ? '{model}（{provider}）{minutes} 分钟没有响应，本轮已停止。通常是服务商响应慢，重试即可；频繁出现时，请为这个任务更换模型。'
              : '{model}（{provider}）{minutes} 分钟没有响应，本轮已停止。通常是服务商响应慢，重试即可；频繁出现时，请为 Coordinator 更换模型。'
            : isWorker
              ? '模型 {minutes} 分钟没有响应，本轮已停止。通常是服务商响应慢，重试即可；频繁出现时，请为这个任务更换模型。'
              : '模型 {minutes} 分钟没有响应，本轮已停止。通常是服务商响应慢，重试即可；频繁出现时，请为 Coordinator 更换模型。',
        ['retry', 'swap'],
      );
    case 'connect':
      return copy(
        '无法连接服务商',
        named
          ? onMac
            ? 'Cairn 无法连接 {provider}。可能是地址填写有误、网络或代理不可用，或本地模型未启动。模型在这台 Mac 或局域网里时，还需在「系统设置 → 隐私与安全性 → 本地网络」里打开 Cairn。'
            : 'Cairn 无法连接 {provider}。可能是地址填写有误、网络或代理不可用，或本地模型未启动。'
          : onMac
            ? '可能是地址填写有误、网络或代理不可用，或本地模型未启动。模型在这台 Mac 或局域网里时，还需在「系统设置 → 隐私与安全性 → 本地网络」里打开 Cairn。'
            : '可能是地址填写有误、网络或代理不可用，或本地模型未启动。',
        ['provider', 'retry'],
      );
    case 'key':
      return copy(
        named ? '{provider} 不接受这个 API key' : '服务商不接受这个 API key',
        'API key 填写有误或已失效。请重新填写后重试。',
        ['key', 'retry'],
      );
    case 'quota':
      return copy(
        named ? '{provider} 的额度用完了' : '模型额度用完了',
        isWorker
          ? '这个账号的额度已用完。请充值或等待额度恢复后重试，或为这个任务更换模型。'
          : '这个账号的额度已用完。请充值或等待额度恢复后重试，或为 Coordinator 更换模型。',
        ['swap', 'retry'],
      );
    case 'busy':
      return copy(
        named ? '{provider} 当前繁忙' : '服务商当前繁忙',
        isWorker
          ? '这与你的设置无关。稍后重试，或为这个任务更换模型。'
          : '这与你的设置无关。稍后重试，或为 Coordinator 更换模型。',
        ['retry', 'swap'],
      );
    case 'model':
      return copy(
        error.model !== undefined ? '{model} 不可用' : '这个模型不可用',
        isWorker
          ? '服务商已下线这个模型，或这个账号无法使用它。请为这个任务更换一个可用的模型。'
          : '服务商已下线这个模型，或这个账号无法使用它。请为 Coordinator 更换一个可用的模型。',
        ['swap'],
      );
    case 'context':
      return copy(
        '对话太长，模型读不下了',
        '这段对话超过了模型可读取的长度，自动压缩后仍然超出。请更换上下文更长的模型后重试。',
        ['swap', 'retry'],
      );
    case 'provider':
      return copy(
        named ? '{provider} 这次出错了' : '服务商返回了错误',
        isWorker
          ? '服务商返回了错误，本轮未完成。请稍后重试；频繁出现时，请为这个任务更换模型。'
          : '服务商返回了错误，本轮未完成。请稍后重试；频繁出现时，请为 Coordinator 更换模型。',
        ['retry', 'swap'],
      );
    case 'no-model':
      return copy(
        isWorker ? '当前任务暂无可用的模型' : 'Coordinator 暂无可用的模型',
        isWorker
          ? '这个任务的模型没有选，或者对应的服务商已经删掉了。选一个模型后再重试。'
          : 'Coordinator 的模型没有选，或者它的服务商已经删掉了。选一个模型后再重试。',
        ['pick', 'retry'],
      );
    case 'runtime-no-model':
      return copy(
        '运行环境没有可用模型',
        isWorker
          ? '这个运行环境没有提供可用的模型：通常是对应的订阅账号已退出登录，或者额度、并发已用满。重新登录该运行环境，或为这个任务换一个模型后重试。'
          : '这个运行环境没有提供可用的模型：通常是对应的订阅账号已退出登录，或者额度、并发已用满。重新登录该运行环境，或为 Coordinator 换一个模型后重试。',
        ['swap', 'retry'],
      );
    case 'mcp-startup':
      return copy(
        'MCP 工具没有加载',
        '这个运行环境里有 MCP 服务没有启动，这一轮停下了。检查 MCP 服务和连接器后重试。',
        ['retry'],
      );
    case 'interrupted':
      return copy(
        '这一轮被打断了',
        'Cairn 在回复途中重启或断开，本轮未完成。已完成的操作不会撤回；重试会重新发送刚才的消息。',
        ['retry'],
      );
    case 'runtime-update': {
      const plain = runtimeUpdatePlain(error.message);
      Object.assign(vars, plain?.vars ?? {});
      return copy(plain?.key ?? '这个模型需要更新的 Claude Code', '更新 Cairn 后再重试。', [
        'update',
      ]);
    }
    case 'turn-limit':
      return copy(
        '这一轮的步数用完了',
        isWorker
          ? '这个任务连续执行了很多步仍未完成，已暂停。点击「继续」让它继续执行。'
          : 'Coordinator 连续执行了很多步仍未完成，已暂停。点击「继续」让它继续执行。',
        ['continue'],
      );
    case 'disk':
      return /^Runner error:/i.test(error.message)
        ? copy('执行机磁盘已满', 'Cairn 无法写入本轮记录。请在这台执行机上腾出磁盘空间后重试。', [
            'retry',
          ])
        : copy('磁盘空间不足', '运行环境磁盘空间不足，无法继续写入。清理对应设备空间后再重试。', [
            'retry',
          ]);
    case 'unknown':
      return copy(
        '这一轮没有完成',
        '未能识别具体原因。通常重试即可；持续出现时，点击「详情」查看原始错误。',
        ['retry', 'settings'],
      );
  }
}

export function runtimeUpdatePlain(
  raw: string,
): { key: string; vars: Record<string, string> } | null {
  const update = runtimeUpdateRequired(raw);
  if (update === null) return null;
  const vars = {
    runtime: update.runtime ?? 'Claude Code',
    current: update.current ?? '',
    required: update.required,
  };
  return {
    key:
      update.current === null
        ? '这个模型需要 {runtime} {required} 或更新的版本'
        : 'Cairn 自带的 {runtime} {current} 太旧，这个模型需要 {required} 或更新的版本',
    vars,
  };
}
