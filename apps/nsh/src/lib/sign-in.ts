import { t } from "../i18n";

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
  get password() {
    return t("signIn.err.password");
  },
  get code() {
    return t("signIn.err.code");
  },
  get token() {
    return t("signIn.err.token");
  },
};

export function signInFailure(way: SignInWay, status: number, code: string | null, url: string): string {
  if (status === 401 || status === 403) return REJECTED[way];
  if (status === 429) return t("signIn.err.429");
  if (status === 409 && code === "password-not-set") return t("signIn.err.passwordNotSet");
  if (status === 404 || status === 405) return t("signIn.err.notCairn", { host: hostLabel(url) });
  if (status >= 500) return t("signIn.err.5xx", { status });
  return t("signIn.err.other", { status });
}

export function unreachable(url: string): string {
  return t("signIn.err.unreachable", { host: hostLabel(url) });
}
