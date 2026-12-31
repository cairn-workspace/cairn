import { mentionsIn } from '@cairn/shared';
import { resolveTopModelRef } from '../../accounts/providers/top-models.js';
import { HttpError } from '../../lib/errors.js';
import {
  type CoordinatorMcpDeps,
  resolveDispatchTodoOrigin,
} from './oar-coordinator-mcp-validation.js';

export function modelNamedByOwner(
  deps: CoordinatorMcpDeps,
  modelArg: string | undefined,
  machineId: string | undefined,
): { provider: string; modelId: string } | null {
  const texts = (resolveDispatchTodoOrigin(deps, '').request?.segments ?? []).flatMap((segment) =>
    segment.author === 'owner' && segment.source.kind === 'chat' ? [segment.text] : [],
  );
  const named = mentionsIn(texts.join('\n'), 'model');
  if (named.length === 0) return null;
  const opts = machineId !== undefined ? { machineId } : {};
  const refOf = (raw: string) => {
    const found = resolveTopModelRef(deps.db, deps.teamId, raw, opts);
    return found === null ? raw : `${found.provider}/${found.modelId}`;
  };
  const asked = modelArg === undefined ? undefined : refOf(modelArg);
  const chosen =
    named.length === 1 ? named[0] : named.find((mention) => refOf(mention.id) === asked);
  if (chosen === undefined) {
    throw new HttpError(
      400,
      `The owner named ${named.length} models with @: ${named.map((mention) => mention.id).join(', ')}. Call dispatch_task once for each, with model set to that ID.`,
    );
  }
  const model = resolveTopModelRef(deps.db, deps.teamId, chosen.id, opts);
  if (model === null) {
    throw new HttpError(
      400,
      `The owner asked for ${chosen.label} (${chosen.id}) with @, and it cannot run now. Say so and ask which model to use instead; never pick another one yourself.`,
    );
  }
  return model;
}
