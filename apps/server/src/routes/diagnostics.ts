import { Hono } from 'hono';
import {
  DEFAULT_MAX_DIAGNOSTIC_ERRORS,
  type DiagnosticErrorLevel,
  type ErrorDiagnosticsRing,
} from '../lib/error-diagnostics.js';
import { HttpError } from '../lib/errors.js';

export const DIAGNOSTICS_ERRORS_PATH = '/api/diagnostics/errors';

function parseLimitParam(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 50;
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(400, 'Invalid limit query parameter');
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < 1 || parsed > DEFAULT_MAX_DIAGNOSTIC_ERRORS) {
    throw new HttpError(400, `limit must be between 1 and ${DEFAULT_MAX_DIAGNOSTIC_ERRORS}`);
  }
  return parsed;
}

function parseLevelParam(raw: string | undefined): DiagnosticErrorLevel | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (raw === 'error' || raw === 'warn') return raw;
  throw new HttpError(400, 'level must be error or warn');
}

export function createDiagnosticsRoutes(diagnostics: ErrorDiagnosticsRing) {
  return new Hono().get(DIAGNOSTICS_ERRORS_PATH, (c) => {
    const limit = parseLimitParam(c.req.query('limit'));
    const level = parseLevelParam(c.req.query('level'));
    return c.json(diagnostics.snapshot({ limit, ...(level !== undefined ? { level } : {}) }));
  });
}
