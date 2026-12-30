module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    {
      name: 'no-cross-app-test-imports',
      comment:
        'Tests inside apps/<app>/{test,tests,e2e}/ must not import from another app under apps/. Move cross-app tests to integration/test/ or extract shared code to packages/.',
      severity: 'error',
      from: {
        path: '^apps/([^/]+)/(?:test|tests|e2e)/',
      },
      to: {
        path: '^apps/',
        pathNot: '^apps/$1/',
      },
    },
    {
      name: 'no-browser-shared-imports-node-shared',
      severity: 'error',
      from: { path: '^packages/shared/src/(?!node/)' },
      to: { path: '^packages/shared/src/node/' },
    },
    {
      name: 'no-browser-shared-imports-node-core',
      severity: 'error',
      from: { path: '^packages/shared/src/(?!node/)' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'no-cross-state-internal-imports',
      severity: 'error',
      from: { path: '^apps/server/src/state/([^/]+)/' },
      to: {
        path: '^apps/server/src/state/[^/]+/internal/',
        pathNot: '^apps/server/src/state/$1/internal/',
      },
    },
    {
      name: 'no-nsh-platform-depends-on-ui',
      comment:
        'apps/nsh/src/lib/platform/ is a leaf OS adapter boundary and must not import UI, components, store, api, or mobile modules.',
      severity: 'error',
      from: { path: '^apps/nsh/src/lib/platform/' },
      to: { path: '^apps/nsh/src/(?:components|features|ui|store|api|mobile)/' },
    },
    {
      name: 'no-external-state-internal-imports',
      severity: 'error',
      from: { path: '^apps/server/src/(?!state/)' },
      to: { path: '^apps/server/src/state/[^/]+/internal/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules|dist|^apps/server/web/|\\.d\\.[cm]?ts$' },
    exclude: { path: '^apps/server/web/|^apps/nsh/\\.nsh/|\\.d\\.[cm]?ts$' },
    tsPreCompilationDeps: true,
    parser: 'swc',
    enhancedResolveOptions: {
      extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'],
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
  },
};
