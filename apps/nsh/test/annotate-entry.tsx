import "../App";
import { keymap } from "nsh";
import type { ArtifactNoteAnchor } from "../../../packages/shared/src/protocol/artifact-note";
import { addNote, annotating, changeNote, noteTargetOf } from "../src/store/app-store";

const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const HEADING: ArtifactNoteAnchor = { kind: "element", selector: "body > h1", elementId: "", label: "h1", name: "", text: "Checkout", state: [] };

keymap.bind(
  {
    "mod+alt+1": () => {
      const page = noteTargetOf("page-1");
      if (page) void addNote(page, { anchor: HEADING, body: "smaller", crop: Promise.resolve(PIXEL) });
    },
    "mod+alt+2": () => void changeNote("n1", "bigger"),
    "mod+alt+3": () => annotating.set("page-1"),
  },
  { when: "always", overFocused: true },
);
