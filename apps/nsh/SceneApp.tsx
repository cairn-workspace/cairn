import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { ProductScene, scenePaused } from "./src/features/shell/ProductScene";
import { resolveLocale, setLocale } from "./src/i18n";

const page = globalThis as unknown as {
  document: { referrer: string };
  parent: { addEventListener(type: "message", run: (e: { data: unknown }) => void): void };
};

setLocale(resolveLocale(new URL(page.document.referrer).searchParams.get("lang")));
page.parent.addEventListener("message", ({ data }) => {
  const said = (data as { scene?: unknown } | null)?.scene;
  if (said === "play" || said === "pause") scenePaused.set(said === "pause");
});
mount(() => (
  <Window id="scene" open title="Cairn">
    <ProductScene />
  </Window>
));
