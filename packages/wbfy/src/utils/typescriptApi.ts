import type { SourceFile } from 'typescript/ast';
import { API } from 'typescript/async';

let api: API | undefined;

/**
 * Parses a source file into a TypeScript AST using the bundled native compiler.
 * Returns `undefined` when the compiler cannot load the file (e.g. it is missing
 * or unparsable) so callers can fall back to conservative behavior.
 */
export async function parseSourceFile(filePath: string): Promise<SourceFile | undefined> {
  try {
    api ??= new API({ cwd: process.cwd() });
    // Fixers need syntax only. Opening a project snapshot for a tsconfig makes the
    // native compiler discover nested projects and can crash its config registry.
    // API.close() releases the retained source files when the run finishes.
    const retained = await api.createSourceFileFromFile(filePath);
    return retained.sourceFile;
  } catch {
    return undefined;
  }
}

/**
 * Shuts down the spawned compiler server. The server keeps an open IPC channel
 * that would otherwise keep the runtime event loop alive, so wbfy must call this
 * once its run finishes for the process to exit.
 */
export async function disposeTypeScriptApi(): Promise<void> {
  await api?.close();
  api = undefined;
}
