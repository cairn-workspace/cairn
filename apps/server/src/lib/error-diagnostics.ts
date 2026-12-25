import { redactSecrets } from '@cairn/shared';

export const DEFAULT_MAX_DIAGNOSTIC_ERRORS = 200;
export const DEFAULT_MAX_DIAGNOSTIC_BREADCRUMBS = 200;
export const DEFAULT_ERROR_BREADCRUMB_WINDOW = 20;

export type DiagnosticErrorLevel = 'error' | 'warn';
export type DiagnosticErrorSource = 'http' | 'logger' | 'server';
export type DiagnosticBreadcrumbCategory = 'http' | 'action';

export interface DiagnosticBreadcrumb {
  id: string;
  at: string;
  category: DiagnosticBreadcrumbCategory;
  method?: string;
  path?: string;
  status?: number;
  durationMs?: number;
  message?: string;
}

export interface DiagnosticBreadcrumbInput {
  at?: string;
  category: DiagnosticBreadcrumbCategory;
  method?: string;
  path?: string;
  status?: number;
  durationMs?: number;
  message?: string;
}

export interface DiagnosticErrorEntry {
  id: string;
  at: string;
  source: DiagnosticErrorSource;
  level: DiagnosticErrorLevel;
  message: string;
  stack?: string;
  method?: string;
  path?: string;
  status?: number;
  component?: string;
  breadcrumbs: DiagnosticBreadcrumb[];
}

export interface DiagnosticErrorInput {
  at?: string;
  source: DiagnosticErrorSource;
  level: DiagnosticErrorLevel;
  message: string;
  stack?: string;
  method?: string;
  path?: string;
  status?: number;
  component?: string;
}

export interface DiagnosticErrorsSnapshot {
  errors: DiagnosticErrorEntry[];
  breadcrumbs: DiagnosticBreadcrumb[];
  capacity: {
    errors: number;
    breadcrumbs: number;
  };
  totalRecorded: number;
}

export interface ErrorDiagnosticsRing {
  recordBreadcrumb(input: DiagnosticBreadcrumbInput): DiagnosticBreadcrumb;
  recordError(input: DiagnosticErrorInput): DiagnosticErrorEntry;
  snapshot(opts?: { limit?: number; level?: DiagnosticErrorLevel }): DiagnosticErrorsSnapshot;
  clear(): void;
}

export interface ErrorDiagnosticsRingOptions {
  maxErrors?: number;
  maxBreadcrumbs?: number;
  breadcrumbWindow?: number;
  secrets?: readonly string[];
}

function redactText(value: string, secrets: readonly string[], maxLen: number): string {
  const redacted = redactSecrets(value, secrets).value;
  const text = typeof redacted === 'string' ? redacted : value;
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

export function createErrorDiagnosticsRing(
  opts: ErrorDiagnosticsRingOptions = {},
): ErrorDiagnosticsRing {
  const maxErrors = Math.max(1, opts.maxErrors ?? DEFAULT_MAX_DIAGNOSTIC_ERRORS);
  const maxBreadcrumbs = Math.max(1, opts.maxBreadcrumbs ?? DEFAULT_MAX_DIAGNOSTIC_BREADCRUMBS);
  const breadcrumbWindow = Math.max(0, opts.breadcrumbWindow ?? DEFAULT_ERROR_BREADCRUMB_WINDOW);
  const secrets = opts.secrets ?? [];

  const errors: DiagnosticErrorEntry[] = [];
  const breadcrumbs: DiagnosticBreadcrumb[] = [];
  let errorSeq = 0;
  let breadcrumbSeq = 0;
  let totalRecorded = 0;

  return {
    recordBreadcrumb(input) {
      breadcrumbSeq += 1;
      const entry: DiagnosticBreadcrumb = {
        id: `bc_${breadcrumbSeq}`,
        at: input.at ?? new Date().toISOString(),
        category: input.category,
        ...(input.method !== undefined ? { method: input.method } : {}),
        ...(input.path !== undefined ? { path: redactText(input.path, secrets, 300) } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.durationMs !== undefined ? { durationMs: Math.round(input.durationMs) } : {}),
        ...(input.message !== undefined
          ? { message: redactText(input.message, secrets, 400) }
          : {}),
      };
      breadcrumbs.push(entry);
      if (breadcrumbs.length > maxBreadcrumbs) {
        breadcrumbs.splice(0, breadcrumbs.length - maxBreadcrumbs);
      }
      return entry;
    },

    recordError(input) {
      errorSeq += 1;
      totalRecorded += 1;
      const recentBreadcrumbs =
        breadcrumbWindow > 0
          ? breadcrumbs.slice(-breadcrumbWindow).map((item) => ({ ...item }))
          : [];
      const entry: DiagnosticErrorEntry = {
        id: `err_${errorSeq}`,
        at: input.at ?? new Date().toISOString(),
        source: input.source,
        level: input.level,
        message: redactText(input.message, secrets, 1200),
        ...(input.stack !== undefined ? { stack: redactText(input.stack, secrets, 2400) } : {}),
        ...(input.method !== undefined ? { method: input.method } : {}),
        ...(input.path !== undefined ? { path: redactText(input.path, secrets, 300) } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.component !== undefined
          ? { component: redactText(input.component, secrets, 120) }
          : {}),
        breadcrumbs: recentBreadcrumbs,
      };
      errors.push(entry);
      if (errors.length > maxErrors) {
        errors.splice(0, errors.length - maxErrors);
      }
      return entry;
    },

    snapshot(snapshotOpts = {}) {
      const limit = Math.max(1, Math.min(maxErrors, snapshotOpts.limit ?? 50));
      const filtered =
        snapshotOpts.level !== undefined
          ? errors.filter((entry) => entry.level === snapshotOpts.level)
          : errors;
      const latestFirst = filtered
        .slice(-limit)
        .reverse()
        .map((entry) => ({
          ...entry,
          breadcrumbs: entry.breadcrumbs.map((crumb) => ({ ...crumb })),
        }));
      return {
        errors: latestFirst,
        breadcrumbs: breadcrumbs.map((crumb) => ({ ...crumb })),
        capacity: {
          errors: maxErrors,
          breadcrumbs: maxBreadcrumbs,
        },
        totalRecorded,
      };
    },

    clear() {
      errors.length = 0;
      breadcrumbs.length = 0;
      totalRecorded = 0;
    },
  };
}
