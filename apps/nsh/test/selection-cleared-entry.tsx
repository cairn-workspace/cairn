import "../App";
import { selectionQuote } from "../src/store/app-store";

setTimeout(() => {
  selectionQuote.set({
    source: "main",
    text: "这是一段可以被选中的助手回复文字",
    pageBounds: { origin: { x: 430, y: 300 }, size: { width: 260, height: 24 } },
  });
  // macOS clears the transcript's selection as the box that opens takes the keyboard.
  setTimeout(() => selectionQuote.set(null), 0);
}, 400);
