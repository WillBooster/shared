import fs from 'node:fs';
import path from 'node:path';

import { createConcurrencyLimiter } from '@willbooster/shared-lib/src';

import { findPackageShipping } from './shippedFiles.js';

let realRootDirPath: string | undefined;

/** Generators run at the same time, and npm-packlist fails when a file it has just listed disappears. */
const limitRemoval = createConcurrencyLimiter(1);

export const fsUtil = {
  /** Confines generateFile writes to the repository rooted at rootDirPath (undefined disables it). */
  setRootDirPath(rootDirPath: string | undefined): void {
    realRootDirPath = rootDirPath === undefined ? undefined : fs.realpathSync(rootDirPath);
  },
  /**
   * Returns undefined only when the file does not exist. Other failures (e.g. permissions) are
   * rethrown so callers regenerating config files never overwrite content they could not read.
   */
  async readFileIfExists(filePath: string, decoder?: TextDecoder): Promise<string | undefined> {
    try {
      if (decoder) {
        const bytes = await fs.promises.readFile(filePath);
        try {
          return decoder.decode(bytes);
        } catch (error) {
          throw new Error(`Could not decode ${filePath}: ${String(error)}`);
        }
      }
      return await fs.promises.readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  },
  /** Tells whether a write to filePath would pass the symlink/repository-containment guards. */
  async isConfinedWritablePath(filePath: string): Promise<boolean> {
    return await isConfinedWritablePath(filePath);
  },
  /**
   * Reads a source file, returning undefined when the file does not exist OR when it
   * resolves outside the repository — a committed symlink pointing outside the repository must
   * not get its target's content copied into a tracked file. A symlink whose resolved target
   * stays inside the repository is legitimate (e.g. `.node-version -> .nvmrc`) and is read.
   */
  async readFileConfinedIfExists(filePath: string): Promise<string | undefined> {
    const stats = await fs.promises.lstat(filePath).catch(() => {});
    if (!stats) return undefined;
    if (stats.isSymbolicLink()) {
      let realFilePath: string;
      try {
        realFilePath = await fs.promises.realpath(filePath);
      } catch {
        console.warn(`Skipped reading ${filePath} because it is a dangling symbolic link.`);
        return undefined;
      }
      if (
        realRootDirPath !== undefined &&
        realFilePath !== realRootDirPath &&
        !realFilePath.startsWith(realRootDirPath + path.sep)
      ) {
        console.warn(`Skipped reading ${filePath} because it resolves outside the repository.`);
        return undefined;
      }
      return await fsUtil.readFileIfExists(filePath);
    }
    if (!(await hasConfinedParent(filePath))) {
      console.warn(`Skipped reading ${filePath} because it resolves outside the repository.`);
      return undefined;
    }
    return await fsUtil.readFileIfExists(filePath);
  },
  /** Renames a file unless a public package ships it under its old name. Returns whether the rename was performed. */
  async renameUnlessShipped(oldFilePath: string, newFilePath: string): Promise<boolean> {
    return await limitRemoval(async () => {
      if (await isKeptAsShipped(oldFilePath)) return false;
      await fs.promises.rename(oldFilePath, newFilePath);
      return true;
    });
  },
  /**
   * Removes filePath (force, optionally recursive) only when its PARENT directory resolves inside
   * the repository, so a symlinked directory (e.g. a committed .github/workflows link) can never
   * make cleanup delete files outside the repository. Removing a symlink entry itself is allowed:
   * that deletes only the link, never its target. A file that a public package ships stays, because the
   * next release would publish the package without it. Returns whether the removal was performed.
   */
  async removeConfined(filePath: string, options?: { recursive?: boolean }): Promise<boolean> {
    if (!(await hasConfinedParent(filePath))) {
      console.warn(`Skipped removing ${filePath} because it resolves outside the repository.`);
      return false;
    }
    return await limitRemoval(async () => {
      if (await isKeptAsShipped(filePath)) return false;
      await fs.promises.rm(filePath, { force: true, recursive: options?.recursive ?? false });
      return true;
    });
  },
  /** Writes content verbatim, applying the same symlink/repository-containment guards as generateFile. */
  async writeFileConfined(filePath: string, content: string): Promise<boolean> {
    if (!(await isConfinedWritablePath(filePath))) return false;
    await fs.promises.writeFile(filePath, content);
    return true;
  },
  /** Returns whether the file was actually generated (false when the confinement guards skip it). */
  async generateFile(filePath: string, content: string, lineEnding: '\n' | '\r\n' = '\n'): Promise<boolean> {
    if (!(await isConfinedWritablePath(filePath))) return false;
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    // `trim` treats a BOM as whitespace, so it is reattached at position 0: dropping it would
    // rewrite the encoding marker of a file the generator was only asked to update.
    const byteOrderMark = content.startsWith('﻿') ? '﻿' : '';
    let normalizedContent = content.trim();
    if (normalizedContent) {
      normalizedContent = `${byteOrderMark}${normalizedContent}${lineEnding}`;
    }
    await fs.promises.writeFile(filePath, normalizedContent);
    console.log(`Generated/Updated ${filePath}`);
    return true;
  },
};

/** Tells, also in the output, whether a file must stay where it is because a public package ships it. */
async function isKeptAsShipped(filePath: string): Promise<boolean> {
  const packageName = fs.existsSync(filePath) ? await findPackageShipping(filePath) : undefined;
  if (packageName === undefined) return false;
  console.warn(`Kept ${filePath} because the public package ${packageName} ships it.`);
  return true;
}

async function isConfinedWritablePath(filePath: string): Promise<boolean> {
  // Never write through a symlink: a (possibly dangling) link committed in the target repository
  // could redirect the write outside it.
  const stats = await fs.promises.lstat(filePath).catch(() => {});
  if (stats?.isSymbolicLink()) {
    console.warn(`Skipped writing ${filePath} because it is a symbolic link.`);
    return false;
  }
  if (!(await hasConfinedParent(filePath))) {
    console.warn(`Skipped writing ${filePath} because it resolves outside the repository.`);
    return false;
  }
  return true;
}

// A symlinked parent directory would redirect reads, writes, and removals outside the repository,
// so require the closest existing ancestor to resolve inside the root set by the CLI entry point.
async function hasConfinedParent(filePath: string): Promise<boolean> {
  if (realRootDirPath === undefined) return true;
  let ancestorPath = path.dirname(filePath);
  while (!fs.existsSync(ancestorPath)) {
    ancestorPath = path.dirname(ancestorPath);
  }
  const realAncestorPath = await fs.promises.realpath(ancestorPath);
  return realAncestorPath === realRootDirPath || realAncestorPath.startsWith(realRootDirPath + path.sep);
}
