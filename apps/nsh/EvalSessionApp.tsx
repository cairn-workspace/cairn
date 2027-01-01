import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { evalCaseId, EvalSessionScene } from "./src/features/shell/EvalSessionScene";
import { setLocale } from "./src/i18n";

type EvalPageGlobal = typeof globalThis & {
  location?: { search: string };
  document?: { referrer: string };
  addEventListener?: (type: "message", run: (e: { data: unknown }) => void) => void;
  parent?: { addEventListener?: (type: "message", run: (e: { data: unknown }) => void) => void };
};

const page = globalThis as EvalPageGlobal;
setLocale("zh-CN");

const handleMessage = ({ data }: { data: unknown }) => {
  const cid = (data as { caseId?: unknown } | null)?.caseId;
  if (typeof cid === "string" && /^G\d{2}$/i.test(cid)) {
    evalCaseId.set(cid.toUpperCase());
  }
};

try {
  const search = page.location?.search ?? "";
  const ref = page.document?.referrer ?? "";
  const qs = new URLSearchParams(search);
  const caseFromUrl = qs.get("case");
  if (caseFromUrl && /^G\d{2}$/i.test(caseFromUrl)) {
    evalCaseId.set(caseFromUrl.toUpperCase());
  } else if (ref) {
    const refCase = new URL(ref).searchParams.get("case");
    if (refCase && /^G\d{2}$/i.test(refCase)) {
      evalCaseId.set(refCase.toUpperCase());
    }
  }
} catch {}

page.addEventListener?.("message", handleMessage);
page.parent?.addEventListener?.("message", handleMessage);

mount(() => (
  <Window id="eval-session" open title="Cairn Eval Session">
    <EvalSessionScene />
  </Window>
));
