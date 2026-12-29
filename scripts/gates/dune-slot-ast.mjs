import { parseSync } from 'oxc-parser';

const DUNE_ROLE_LITERALS = new Set(['coordinator', 'worker', 'helper', 'side_chat', 'oneshot']);

export const SINGLE_WRITER_OWNERS = {
  'todo.phase': 'apps/server/src/services/tasks/todo-writers.ts',
  'session.status': 'apps/server/src/services/oar/session-writers.ts',
  'chief.watches': 'apps/server/src/services/coordinator/watch-store.ts',
  plannedScopes: 'apps/server/src/services/oar/worker-scope-leases.ts',
  deleteTodo: 'apps/server/src/services/tasks/todo-writers.ts',
  deleteProject: 'apps/server/src/services/projects/projects.ts',
};

function walkAst(node, visit, ancestors = []) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit, ancestors);
    return;
  }
  if (typeof node.type === 'string') {
    visit(node, ancestors);
    ancestors.push(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      walkAst(node[key], visit, ancestors);
    }
    ancestors.pop();
  }
}

function collectTableAliases(program) {
  const aliases = new Map();
  const canonical = new Set(['todo', 'project', 'chiefWatch', 'session']);
  walkAst(program, (node) => {
    if (node.type === 'ImportDeclaration' && Array.isArray(node.specifiers)) {
      for (const spec of node.specifiers) {
        if (spec.type === 'ImportSpecifier' && spec.imported?.name && spec.local?.name) {
          if (canonical.has(spec.imported.name)) aliases.set(spec.local.name, spec.imported.name);
        }
      }
    }
    if (
      node.type === 'VariableDeclarator' &&
      node.id?.type === 'Identifier' &&
      node.init?.type === 'Identifier'
    ) {
      const target =
        aliases.get(node.init.name) ?? (canonical.has(node.init.name) ? node.init.name : null);
      if (target) aliases.set(node.id.name, target);
    }
  });
  for (const name of canonical) {
    if (!aliases.has(name)) aliases.set(name, name);
  }
  return aliases;
}

function objectExpressionHasProp(node, propName) {
  if (node?.type !== 'ObjectExpression' || !Array.isArray(node.properties)) return false;
  for (const prop of node.properties) {
    if (prop.type !== 'Property' || prop.computed) continue;
    const keyName = prop.key?.type === 'Identifier' ? prop.key.name : prop.key?.value;
    if (keyName === propName) return true;
  }
  return false;
}

function resolveTableArg(callNode, aliases) {
  const first = callNode.arguments?.[0];
  if (!first) return null;
  if (first.type === 'Identifier') return aliases.get(first.name) ?? null;
  if (
    first.type === 'MemberExpression' &&
    !first.computed &&
    first.property?.type === 'Identifier'
  ) {
    return aliases.get(first.property.name) ?? null;
  }
  return null;
}

function isRolePropertyExpr(node) {
  if (!node) return false;
  if (node.type === 'Identifier') return node.name === 'kind' || node.name === 'role';
  if (node.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier') {
    return node.property.name === 'kind' || node.property.name === 'role';
  }
  return false;
}

function stringLiteralValue(node) {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
}

function isEngineRoleScope(relPath) {
  return (
    relPath.startsWith('packages/oar-runtime/src/') ||
    relPath.startsWith('apps/server/src/services/oar/')
  );
}

export function analyzeSourceForDuneViolations(relPath, source) {
  const normalized = relPath.replaceAll('\\', '/');
  const findings = [];
  const parsed = parseSync(normalized, source);
  const program = parsed.program;
  const aliases = collectTableAliases(program);
  const checkWriters = normalized.startsWith('apps/server/src/');
  const checkRoles = isEngineRoleScope(normalized);

  walkAst(program, (node, ancestors) => {
    if (
      checkWriters &&
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      !node.callee.computed &&
      node.callee.property?.type === 'Identifier'
    ) {
      const method = node.callee.property.name;
      if (method === 'set' && node.callee.object?.type === 'CallExpression') {
        const inner = node.callee.object;
        const innerMethod =
          inner.callee?.type === 'MemberExpression' &&
          !inner.callee.computed &&
          inner.callee.property?.type === 'Identifier'
            ? inner.callee.property.name
            : null;
        if (innerMethod === 'update') {
          const tbl = resolveTableArg(inner, aliases);
          const payload = node.arguments?.[0];
          if (tbl === 'todo' && objectExpressionHasProp(payload, 'phase')) {
            if (normalized !== SINGLE_WRITER_OWNERS['todo.phase']) {
              findings.push({
                rule: 'single-writer:todo.phase',
                filePath: normalized,
                offset: node.start ?? 0,
              });
            }
          }
          if (tbl === 'session' && objectExpressionHasProp(payload, 'status')) {
            if (normalized !== SINGLE_WRITER_OWNERS['session.status']) {
              findings.push({
                rule: 'single-writer:session.status',
                filePath: normalized,
                offset: node.start ?? 0,
              });
            }
          }
          if (tbl === 'todo' && objectExpressionHasProp(payload, 'plannedScopes')) {
            if (normalized !== SINGLE_WRITER_OWNERS.plannedScopes) {
              findings.push({
                rule: 'single-writer:plannedScopes',
                filePath: normalized,
                offset: node.start ?? 0,
              });
            }
          }
          if (tbl === 'chiefWatch' && normalized !== SINGLE_WRITER_OWNERS['chief.watches']) {
            findings.push({
              rule: 'single-writer:chief.watches',
              filePath: normalized,
              offset: node.start ?? 0,
            });
          }
        }
      }
      if (method === 'delete') {
        const tbl = resolveTableArg(node, aliases);
        if (tbl === 'todo' && normalized !== SINGLE_WRITER_OWNERS.deleteTodo) {
          findings.push({
            rule: 'single-writer:deleteTodo',
            filePath: normalized,
            offset: node.start ?? 0,
          });
        }
        if (tbl === 'project' && normalized !== SINGLE_WRITER_OWNERS.deleteProject) {
          findings.push({
            rule: 'single-writer:deleteProject',
            filePath: normalized,
            offset: node.start ?? 0,
          });
        }
        if (tbl === 'chiefWatch' && normalized !== SINGLE_WRITER_OWNERS['chief.watches']) {
          findings.push({
            rule: 'single-writer:chief.watches',
            filePath: normalized,
            offset: node.start ?? 0,
          });
        }
      }
      if (method === 'insert') {
        const tbl = resolveTableArg(node, aliases);
        if (tbl === 'chiefWatch' && normalized !== SINGLE_WRITER_OWNERS['chief.watches']) {
          findings.push({
            rule: 'single-writer:chief.watches',
            filePath: normalized,
            offset: node.start ?? 0,
          });
        }
      }
    }

    if (
      checkRoles &&
      node.type === 'BinaryExpression' &&
      (node.operator === '===' ||
        node.operator === '!==' ||
        node.operator === '==' ||
        node.operator === '!=')
    ) {
      const leftLit = stringLiteralValue(node.left);
      const rightLit = stringLiteralValue(node.right);
      const matches =
        (isRolePropertyExpr(node.left) && rightLit !== null && DUNE_ROLE_LITERALS.has(rightLit)) ||
        (isRolePropertyExpr(node.right) && leftLit !== null && DUNE_ROLE_LITERALS.has(leftLit));
      if (
        matches &&
        ancestors.some(
          (a) =>
            a.type === 'IfStatement' ||
            a.type === 'ConditionalExpression' ||
            a.type === 'SwitchCase',
        )
      ) {
        findings.push({ rule: 'role-bypass', filePath: normalized, offset: node.start ?? 0 });
      }
    }
  });

  return findings;
}
