# Cairn Native macOS (`apps/nsh`) Rules

## Floating Surfaces & Asymmetric Motion
- Source of truth: `src/ui/surface-tokens.ts` and `src/ui/floating-primitives.tsx`.
- Every floating surface (`NativePopover`, `NativeTooltip`, menus, sheets) composes from `SURFACE_PRESETS`, `FloatingSurface`, `FloatingWindow`, `createAsymmetricPresence`, and `computeAnchoredOrigin`. Never hand-roll a one-off `<Window kind="popup">` or duplicate glass/corner/shadow literals.
- Match Apple `NSMenu` asymmetric motion exactly:
  - Open: `0ms` snap-in, zero slide, zero scale, zero Y-jump (`defaultSize` + `defaultPosition` + `shouldMovePopup` threshold `> 1pt`).
  - Close: `120ms` pure opacity fade-out (`ease-out`), interruptible if re-opened mid-fade.
  - Handle Escape via `EscapeDismiss` (`keymap.bind`) with `closeOnEscape={false}` so Escape triggers the same `120ms` fade-out.
- Tactile buttons that open popovers or act immediately use `NativePressButton` (`onPressDown`).

## Two-Tier Icon Registry
- Source of truth: `scripts/sync-icons.mjs` generates `src/ui/lucide-registry.ts` (UI strokes from `lucide-react`) and `src/ui/brand-registry.ts` (brand vectors from `simple-icons` plus official 4-color Slack).
- Never hand-code inline brand SVG paths in components.
- App/connector tiles use `AppBrandTile` with strict 3-tier fallback: `BRAND_REGISTRY` vector → remote/Composio `logoUrl` `<Image>` with `failedLogoUrls` cache → neutral 2-letter monogram.

## Shared Domain Reuse
- Usage analytics (`src/lib/usage-model.ts`) mirrors `packages/shared/src/records/daily-usage.ts` and `apps/web/src/usage/usage-model.ts` (`days=371`, 53-week quantile binning, neutral graphite `heat-0..heat-4` tokens).
- Connector catalog (`src/lib/mcp-directory.ts`) federates native + `packages/shared` remote MCP + Composio 2,175+ toolkits (`${host.url}/data/composio/toolkits.json` with bundled fallback), deduplicated and paginated (`PAGE_SIZE = 40`).

## Gates
- Zero new JS/TS source comments (`scripts/gates/comment-source-gate.mjs`).
- Run `nsh check` and `nsh test App.test.tsx` after edits.
