# Cairn Native macOS (`apps/nsh`) Rules

## Floating Surfaces, Press Feedback & Menus
- Shadow, glass, popup windows and press fills come only from `src/ui/surface-tokens.ts` and `src/ui/floating-primitives.tsx`; `scripts/gates/nsh-surface-gate.test.mjs` fails on a one-off.
- Compose every floating surface (`NativePopover`, `NativeTooltip`, search, sheets) from `FloatingWindow` + `FloatingSurface`. Glass draws its own rim: add no border to it on macOS.
- Popups appear and disappear in one frame. `src/lib/window-animation.ts` turns off AppKit's own window zoom for the app; add no fade, slide or scale on top.
- The composer is glass with the transcript scrolling beneath it: keep its dock free of any opaque background.
- Menu-like rows use `OptionRow` / `OptionContent` / `OptionHeading`, and segmented choices use `SegmentButton`. Selection is one translucent fill (`FILL`, its selected value); never `bg-background`, which reads as a hole in dark mode.
- Type size, icon size, row pitch and selection follow Raycast Agents; layout stays Cairn's own (the model picker keeps its two columns).
- Buttons that open popovers or act immediately use `NativePressButton` (`onPressDown`).
- Every visible copy button is `CopyButton` (`src/ui/copy-button.tsx`): it turns into a checkmark for a moment and shows no toast. Only menu items confirm a copy with a toast.
- Work traces render only through `WorkTraceDisclosure` (`src/components/WorkTrace.tsx`), and assistant replies, Coordinator's and workers', only through `AssistantReply`.
- Search is nsh `Command` inside `FloatingWindow`; its items come from `src/lib/search-items.ts`.

## Two-Tier Icon Registry
- Source of truth: `apps/nsh/scripts/sync-icons.mjs` generates `src/ui/lucide-registry.ts` (UI strokes from `lucide-react`) and `src/ui/brand-registry.ts` (brand vectors from `simple-icons` plus official 4-color Slack).
- Never hand-code inline brand SVG paths in components.
- App/connector tiles use `AppBrandTile` with strict 3-tier fallback: `BRAND_REGISTRY` vector → remote/Composio `logoUrl` `<Image>` with `failedLogoUrls` cache → neutral 2-letter monogram.

## Shared Domain Reuse
- Usage analytics (`src/lib/usage-model.ts`) mirrors `packages/shared/src/records/daily-usage.ts` and `apps/web/src/usage/usage-model.ts` (`days=371`, 53-week quantile binning, neutral graphite `heat-0..heat-4` tokens).
- Connector catalog (`src/lib/mcp-directory.ts`) federates native + `packages/shared` remote MCP + Composio 2,175+ toolkits (`${host.url}/data/composio/toolkits.json` with bundled fallback), deduplicated and paginated (`PAGE_SIZE = 40`).

## Gates
- Zero new JS/TS source comments (`scripts/gates/comment-source-gate.mjs`).
- Run `nsh check` and `nsh test App.test.tsx` after edits.
