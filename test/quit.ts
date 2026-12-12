import type { ElectronApplication } from "@playwright/test";

/**
 * End the app the way a kill would, and wait until its process is really gone: the next test
 * starts another copy, and one starting while the last is still dying has crashed the test worker.
 */
export async function quit(app: ElectronApplication): Promise<void> {
  const proc = app.process();
  const gone = proc.exitCode !== null ? Promise.resolve() : new Promise<void>((done) => proc.once("exit", () => done()));
  await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  await gone;
}
