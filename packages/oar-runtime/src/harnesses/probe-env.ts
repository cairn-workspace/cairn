const BASE_PROBE_SAFE_ENV: Readonly<Record<string, string>> = Object.freeze({
  BROWSER: 'false',
  CAIRN_PROBE_NO_MCP: '1',
  MCP_DISABLED: '1',
  NO_BROWSER: '1',
});

const RUNTIME_PROBE_SAFE_ENV: Readonly<Record<string, Readonly<Record<string, string>>>> =
  Object.freeze({
    antigravity: Object.freeze({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      AGY_DISABLE_MCP: '1',
      GEMINI_CLI_NO_MCP: '1',
    }),
    claude: Object.freeze({
      CLAUDE_CODE_DISABLE_MCP: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    }),
    codebuddy: Object.freeze({
      DISABLE_MCP: '1',
    }),
    doubao: Object.freeze({
      DISABLE_MCP: '1',
    }),
  });

function hasEnvKey(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    return Object.entries(env).some(([k, v]) => k.toUpperCase() === upper && v !== undefined);
  }
  return Object.hasOwn(env, key) && env[key] !== undefined;
}

export function probeSafeEnv(
  runtime: string,
  baseEnv?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (baseEnv !== undefined) {
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value !== undefined) out[key] = value;
    }
  }
  const overrides: Record<string, string> = {
    ...BASE_PROBE_SAFE_ENV,
    ...(RUNTIME_PROBE_SAFE_ENV[runtime] ?? {}),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (!hasEnvKey(out, key, platform)) {
      out[key] = value;
    }
  }
  return out;
}
