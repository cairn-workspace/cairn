import { resolveCuaDriverBinary } from '../machine/desktop/desktop-stream.js';

type ProgramResolver = (runnerHome: string | undefined) => string | null;

const CAIRN_MANAGED_PROGRAMS: Readonly<Record<string, ProgramResolver>> = {
  'cua-driver': (runnerHome) =>
    resolveCuaDriverBinary({
      env: process.env,
      ...(runnerHome !== undefined ? { cairnHome: runnerHome } : {}),
    }),
};

function programKey(command: string): string {
  return (command.split(/[\\/]/).at(-1) ?? command).toLowerCase().replace(/\.exe$/, '');
}

export function withRunnerProgram<T extends { readonly command: string }>(
  spec: T,
  runnerHome: string | undefined,
): T {
  const resolve = CAIRN_MANAGED_PROGRAMS[programKey(spec.command)];
  if (resolve === undefined) return spec;
  return { ...spec, command: resolve(runnerHome) ?? programKey(spec.command) };
}
