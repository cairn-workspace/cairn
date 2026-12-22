import { hostLabel } from "./sign-in";

export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "RequestError";
  }
}

function serverMessage(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown } | null;
    const text = parsed?.error ?? parsed?.message;
    return typeof text === "string" && text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}

function byStatus(status: number): string {
  if (status === 403) return "没有权限做这件事";
  if (status === 404) return "服务器上找不到它，可能已被删除";
  if (status === 413) return "内容太大，服务器没有接收";
  if (status === 429) return "请求太频繁，请稍后再试";
  if (status >= 500) return `服务器暂时出错（${status}），请稍后再试`;
  return `请求没有成功（${status}）`;
}

export function requestError(status: number, body: string): RequestError {
  if (status === 401) return new RequestError(status, "登录已失效，请重新登录");
  return new RequestError(status, serverMessage(body) ?? byStatus(status));
}

export function unreachableError(url: string): RequestError {
  return new RequestError(0, `连不上 ${hostLabel(url)}，请检查网络`);
}

const hasStatus = (status: number) => (err: unknown): boolean => err instanceof RequestError && err.status === status;

export const isLoginExpired = hasStatus(401);
export const isConflict = hasStatus(409);
