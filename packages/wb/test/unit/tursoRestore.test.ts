import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { spawnAsync } from '@willbooster/shared-lib-node/src';

import { getTursoDumpUrl, isTursoDatabaseUrl, restoreTursoDatabase } from '../../src/scripts/tursoRestore.js';

const temporaryPaths: string[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(async (server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
  await Promise.all(
    temporaryPaths.splice(0).map(async (temporaryPath) => fs.promises.rm(temporaryPath, { recursive: true }))
  );
});

describe('isTursoDatabaseUrl', () => {
  it('recognizes remote Turso database URLs', () => {
    expect(isTursoDatabaseUrl('libsql://database.example.com')).toBe(true);
    expect(isTursoDatabaseUrl('turso://database.example.com')).toBe(true);
    expect(isTursoDatabaseUrl('file:./db.sqlite3')).toBe(false);
    expect(isTursoDatabaseUrl('postgresql://database.example.com/app')).toBe(false);
  });
});

describe('getTursoDumpUrl', () => {
  it('converts Turso schemes to https and appends /dump', () => {
    expect(getTursoDumpUrl('libsql://database.example.com').href).toBe('https://database.example.com/dump');
    expect(getTursoDumpUrl('turso://database.example.com/').href).toBe('https://database.example.com/dump');
    expect(getTursoDumpUrl('http://127.0.0.1:8080?token=x#frag').href).toBe('http://127.0.0.1:8080/dump');
  });

  it('rejects non-Turso protocols', () => {
    expect(() => getTursoDumpUrl('postgresql://database.example.com/app')).toThrow('Unsupported');
  });
});

describe('restoreTursoDatabase', () => {
  it('restores a dump using the database token', async () => {
    const authToken = 'test-database-token';
    const server = await startDumpServer((request, response) => {
      expect(request.url).toBe('/dump');
      expect(request.headers.authorization).toBe(`Bearer ${authToken}`);
      response.end(`PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE messages (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
INSERT INTO messages VALUES(1, 'restored');
COMMIT;
`);
    });
    const outputPath = await createOutputPath();
    await Promise.all(
      ['-journal', '-wal', '-shm'].map(async (suffix) => fs.promises.writeFile(`${outputPath}${suffix}`, 'stale'))
    );

    await restoreTursoDatabase({
      authToken,
      databaseUrl: getServerUrl(server),
      outputPath,
    });

    const result = await spawnAsync('sqlite3', [outputPath, 'SELECT body FROM messages;'], { stdio: 'pipe' });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('restored');
    await Promise.all(
      ['-journal', '-wal', '-shm'].map(async (suffix) =>
        expect(fs.promises.stat(`${outputPath}${suffix}`)).rejects.toMatchObject({ code: 'ENOENT' })
      )
    );
  });

  it('keeps the previous database when importing the dump fails', async () => {
    const server = await startDumpServer((_request, response) => response.end('INVALID SQL;'));
    const outputPath = await createOutputPath();
    await fs.promises.writeFile(outputPath, 'previous database');

    // oxlint-disable-next-line typescript/await-thenable -- Bun's async matcher has a synchronous type.
    await expect(
      restoreTursoDatabase({
        authToken: 'test-database-token',
        databaseUrl: getServerUrl(server),
        outputPath,
      })
    ).rejects.toThrow('sqlite3 failed to import the Turso dump');

    expect(await fs.promises.readFile(outputPath, 'utf8')).toBe('previous database');
    const outputDirectoryEntries = await fs.promises.readdir(path.dirname(outputPath));
    expect(outputDirectoryEntries.filter((name) => name.includes('.tmp'))).toEqual([]);
  });
});

async function startDumpServer(handler: http.RequestListener): Promise<http.Server> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function getServerUrl(server: http.Server): string {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server has no TCP address.');
  return `http://127.0.0.1:${address.port}`;
}

async function createOutputPath(): Promise<string> {
  const directoryPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wb-turso-restore-'));
  temporaryPaths.push(directoryPath);
  return path.join(directoryPath, 'restored.sqlite3');
}
