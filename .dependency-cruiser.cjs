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
  ],
  options: {
    doNotFollow: { path: 'node_modules|dist|^apps/server/web/|\\.d\\.[cm]?ts$' },
    exclude: { path: '^apps/server/web/|\\.d\\.[cm]?ts$' },
    tsPreCompilationDeps: true,
    parser: 'swc',
    enhancedResolveOptions: {
      extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'],
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
  },
};
