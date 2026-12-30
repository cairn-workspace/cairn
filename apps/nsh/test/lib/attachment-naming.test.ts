import { expect, test } from "nsh/test";
import {
  formatAnnotationCropFileName,
  normalizePastedFileName,
} from "../../src/lib/attachment-naming";

const FIXED_TIME = new Date(2026, 11, 30, 10, 39, 44);

test("normalizePastedFileName renames generic clipboard names to timestamped screenshot names", () => {
  expect(normalizePastedFileName("image.png", "image/png", FIXED_TIME)).toBe(
    "screenshot-20261230-103944.png",
  );
  expect(normalizePastedFileName("pasted.png", "image/png", FIXED_TIME)).toBe(
    "screenshot-20261230-103944.png",
  );
  expect(normalizePastedFileName("blob", "image/webp", FIXED_TIME)).toBe(
    "screenshot-20261230-103944.webp",
  );
  expect(normalizePastedFileName("", "image/jpeg", FIXED_TIME)).toBe(
    "screenshot-20261230-103944.jpg",
  );
  expect(normalizePastedFileName("image (1).png", "image/png", FIXED_TIME)).toBe(
    "screenshot-20261230-103944.png",
  );
  expect(normalizePastedFileName("blob", "application/pdf", FIXED_TIME)).toBe(
    "pasted-20261230-103944.pdf",
  );
});

test("normalizePastedFileName appends collision suffixes (-2, -3) when existingNames collide", () => {
  const seen = new Set<string>();
  const first = normalizePastedFileName("image.png", "image/png", FIXED_TIME, seen);
  seen.add(first);
  const second = normalizePastedFileName("image.png", "image/png", FIXED_TIME, seen);
  seen.add(second);
  const third = normalizePastedFileName("pasted.png", "image/png", FIXED_TIME, seen);

  expect(first).toBe("screenshot-20261230-103944.png");
  expect(second).toBe("screenshot-20261230-103944-2.png");
  expect(third).toBe("screenshot-20261230-103944-3.png");
});

test("normalizePastedFileName preserves genuine user filenames unchanged", () => {
  expect(normalizePastedFileName("architecture-diagram.png", "image/png", FIXED_TIME)).toBe(
    "architecture-diagram.png",
  );
  expect(normalizePastedFileName("IMG_4821.HEIC", "image/heic", FIXED_TIME)).toBe("IMG_4821.HEIC");
  expect(normalizePastedFileName("error-log.txt", "text/plain", FIXED_TIME)).toBe("error-log.txt");
  expect(normalizePastedFileName("report-q4.pdf", "application/pdf", FIXED_TIME)).toBe(
    "report-q4.pdf",
  );
});

test("formatAnnotationCropFileName produces unique readable crop names across sibling artifacts", () => {
  const first = formatAnnotationCropFileName("landing-page.html", 1, FIXED_TIME);
  const sibling = formatAnnotationCropFileName("checkout-flow.html", 1, FIXED_TIME);
  const secondNote = formatAnnotationCropFileName("landing-page.html", 2, FIXED_TIME);
  const fallback = formatAnnotationCropFileName("", 1, FIXED_TIME);

  expect(first).toBe("landing-page-note-1-20261230-103944.png");
  expect(sibling).toBe("checkout-flow-note-1-20261230-103944.png");
  expect(first).not.toBe(sibling);
  expect(first).not.toBe("note-1.png");
  expect(secondNote).toBe("landing-page-note-2-20261230-103944.png");
  expect(fallback).toBe("annotation-note-1-20261230-103944.png");
});
