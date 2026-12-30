export interface LayoutRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutQueryable {
  layout(selector: string): LayoutRect | null;
}

export interface LayoutStabilityOptions {
  siblingTestIds?: readonly string[];
  actionButtonTestIds?: readonly string[];
  tolerancePx?: number;
}

export interface LayoutSnapshot {
  siblings: Record<string, LayoutRect>;
  actions: Record<string, LayoutRect>;
}

function readRect(app: LayoutQueryable, testId: string, role: string): LayoutRect {
  const rect = app.layout(testId);
  if (!rect) {
    throw new Error(`Layout stability check failed: missing ${role} "${testId}" in app.layout().`);
  }
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

export function captureLayoutSnapshot(
  app: LayoutQueryable,
  options: Pick<LayoutStabilityOptions, "siblingTestIds" | "actionButtonTestIds">,
): LayoutSnapshot {
  const siblings: Record<string, LayoutRect> = {};
  const actions: Record<string, LayoutRect> = {};
  for (const id of options.siblingTestIds ?? []) {
    siblings[id] = readRect(app, id, "sibling");
  }
  for (const id of options.actionButtonTestIds ?? []) {
    actions[id] = readRect(app, id, "action button");
  }
  return { siblings, actions };
}

export function assertZeroLayoutShift(
  before: LayoutSnapshot,
  after: LayoutSnapshot,
  tolerancePx = 1,
): void {
  const failures: string[] = [];
  const fmt = (n: number) => String(Math.round(n * 100) / 100);
  for (const [id, prev] of Object.entries(before.siblings)) {
    const next = after.siblings[id];
    if (!next) {
      failures.push(`sibling "${id}" disappeared after state transition`);
      continue;
    }
    const deltaY = Math.abs(next.y - prev.y);
    if (deltaY > tolerancePx) {
      failures.push(
        `sibling "${id}" shifted vertically by ${fmt(deltaY)}px (before y=${prev.y}, after y=${next.y}, max=${tolerancePx}px)`,
      );
    }
    const deltaX = Math.abs(next.x - prev.x);
    if (deltaX > tolerancePx) {
      failures.push(
        `sibling "${id}" shifted horizontally by ${fmt(deltaX)}px (before x=${prev.x}, after x=${next.x}, max=${tolerancePx}px)`,
      );
    }
    const deltaH = Math.abs(next.height - prev.height);
    if (deltaH > tolerancePx) {
      failures.push(
        `sibling "${id}" changed height by ${fmt(deltaH)}px (before height=${prev.height}, after height=${next.height}, max=${tolerancePx}px)`,
      );
    }
    const deltaW = Math.abs(next.width - prev.width);
    if (deltaW > tolerancePx) {
      failures.push(
        `sibling "${id}" changed width by ${fmt(deltaW)}px (before width=${prev.width}, after width=${next.width}, max=${tolerancePx}px)`,
      );
    }
  }
  for (const [id, prev] of Object.entries(before.actions)) {
    const next = after.actions[id];
    if (!next) {
      failures.push(`action button "${id}" disappeared after state transition`);
      continue;
    }
    const deltaW = Math.abs(next.width - prev.width);
    if (deltaW > tolerancePx) {
      failures.push(
        `action button "${id}" changed width by ${fmt(deltaW)}px (before width=${prev.width}, after width=${next.width}, max=${tolerancePx}px)`,
      );
    }
    const deltaX = Math.abs(next.x - prev.x);
    if (deltaX > tolerancePx) {
      failures.push(
        `action button "${id}" shifted horizontally by ${fmt(deltaX)}px (before x=${prev.x}, after x=${next.x}, max=${tolerancePx}px)`,
      );
    }
    const deltaY = Math.abs(next.y - prev.y);
    if (deltaY > tolerancePx) {
      failures.push(
        `action button "${id}" shifted vertically by ${fmt(deltaY)}px (before y=${prev.y}, after y=${next.y}, max=${tolerancePx}px)`,
      );
    }
    const deltaH = Math.abs(next.height - prev.height);
    if (deltaH > tolerancePx) {
      failures.push(
        `action button "${id}" changed height by ${fmt(deltaH)}px (before height=${prev.height}, after height=${next.height}, max=${tolerancePx}px)`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(`Layout shift detected:\n- ${failures.join("\n- ")}`);
  }
}

export async function assertStableAcrossTransition(
  app: LayoutQueryable,
  options: LayoutStabilityOptions,
  transition: () => void | Promise<void>,
): Promise<void> {
  const before = captureLayoutSnapshot(app, options);
  await transition();
  const after = captureLayoutSnapshot(app, options);
  assertZeroLayoutShift(before, after, options.tolerancePx ?? 1);
}
