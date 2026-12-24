export type SignInWay = "password" | "code" | "token";

const LOCAL_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[)/;

export function normalizeServerUrl(typed: string): string {
  const clean = typed.trim().replace(/\/+$/, "");
  if (!clean || /^https?:\/\//i.test(clean)) return clean;
  return `${LOCAL_HOST.test(clean) ? "http" : "https"}://${clean}`;
}

export function hostLabel(url: string): string {
  return url.replace(/^https?:\/\//i, "").split("/")[0] ?? url;
}

const REJECTED: Record<SignInWay, string> = {
  password: "密码不对，请重新输入。",
  code: "配对码不对或已过期，请在服务器上重新生成。",
  token: "这个设备令牌已失效，请换一个或用密码登录。",
};

export function signInFailure(way: SignInWay, status: number, code: string | null, url: string): string {
  if (status === 401 || status === 403) return REJECTED[way];
  if (status === 429) return "尝试次数太多，请稍后再试。";
  if (status === 409 && code === "password-not-set") return "这台服务器还没有设置登录密码，请改用配对码。";
  if (status === 404 || status === 405) return `${hostLabel(url)} 不是 Cairn 服务器，请检查地址。`;
  if (status >= 500) return `服务器暂时出错（${status}），请稍后再试。`;
  return `没有登录成功（${status}），请稍后再试。`;
}

export function unreachable(url: string): string {
  return `连不上 ${hostLabel(url)}，请检查地址和网络。`;
}
