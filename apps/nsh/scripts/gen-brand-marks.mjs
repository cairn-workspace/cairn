import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LOBEHUB_BRAND_FILLS } from "../../../packages/shared/src/ui-tokens/lobehub-brand-colors.ts";
import { LOBEHUB_MONO } from "../../../packages/shared/src/ui-tokens/lobehub-mono.ts";

const PI = {
  viewBox: "165.29 165.29 469.43 469.43",
  body:
    '<path fill="#F09082" d="M165.29 165.29H517.36V400H400V282.65H165.29Z"/>' +
    '<path fill="#4D9ABF" d="M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z"/>' +
    '<path fill="#F1BE58" d="M517.36 400H634.72V634.72H517.36Z"/>',
};

const BOX_PATHS =
  '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>';

const GROK_PATH =
  "M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815";

const OPENCODE = {
  frame: "M16 6H8v12h8V6zm4 16H4V2h16v20z",
  screen: "M8 10h8v8H8z",
};

const svgUri = (svg) => `data:image/svg+xml,${encodeURIComponent(svg)}`;

const openCode = (frame, screen) =>
  svgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill-rule="evenodd" clip-rule="evenodd"><path fill="${screen}" d="${OPENCODE.screen}"/><path fill="${frame}" d="${OPENCODE.frame}"/></svg>`,
  );

function coloredLobe(key, ink) {
  const mark = LOBEHUB_MONO[key];
  const fills = key === "openai" ? ["currentColor"] : LOBEHUB_BRAND_FILLS[key];
  const paths = mark.paths
    .map((d, i) => {
      const fill = fills[i] ?? fills[0];
      return `<path fill="${fill === "currentColor" ? ink : fill}" d="${d}"/>`;
    })
    .join("");
  return svgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${mark.viewBox}" fill-rule="evenodd" clip-rule="evenodd">${paths}</svg>`,
  );
}

const box = (stroke) =>
  svgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${BOX_PATHS}</svg>`,
  );

const marks = {};
for (const key of Object.keys(LOBEHUB_MONO)) marks[key] = { light: coloredLobe(key, "#1d1d1f"), dark: coloredLobe(key, "#f5f5f7") };
marks.pi = { light: svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${PI.viewBox}">${PI.body}</svg>`) };
marks.pi.dark = marks.pi.light;
marks.grok = {
  light: svgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#1D9BF0" fill-rule="evenodd" d="${GROK_PATH}"/></svg>`,
  ),
};
marks.grok.dark = marks.grok.light;
marks.opencode = { light: openCode("#17181C", "#CFCECD"), dark: openCode("#FFFFFF", "#5A5858") };
marks.opencodego = marks.opencode;
marks.box = { light: box("#6e6e73"), dark: box("#a1a1a6") };

const out = fileURLToPath(new URL("../src/ui/brand-marks.ts", import.meta.url));
writeFileSync(
  out,
  `export const BRAND_MARK_URIS: Record<string, { light: string; dark: string }> = ${JSON.stringify(marks, null, 2)};\n`,
);
console.log(`wrote ${Object.keys(marks).length} marks to ${out}`);
