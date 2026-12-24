export interface TestTempRun {
  runId: string;
  env: { CAIRN_TEST_RUN_ID: string };
  allocate(prefix?: string): string;
  release(path: string): boolean;
  releaseMany(paths: Iterable<string>): void;
  cleanup(): void;
}
export function createTestTempRun(options?: { runId?: string }): TestTempRun;
export const testTempRunId: string;
export const makeTestTempDir: TestTempRun['allocate'];
export const releaseTestTempDir: TestTempRun['release'];
export const releaseTestTempDirs: TestTempRun['releaseMany'];
export const cleanupTestTempDirs: TestTempRun['cleanup'];
export function testTempRoot(): string;
export function testTempPrefix(runId: string): string;
