import { afterAll, describe, expect, it, mock, spyOn } from 'bun:test';
import fs from 'node:fs';
import type { Server } from 'node:net';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import type { Project } from '../../src/project.js';
import { computePreferredPort, ensurePort, getEnsuredPort } from '../../src/utils/port.js';
import * as processUtils from '../../src/utils/process.js';

spyOn(processUtils, 'killPortProcessImmediatelyAndOnExit').mockResolvedValue(undefined);

const AUTO_PORT_RANGE_START = 20_000;
const AUTO_PORT_RANGE_END_EXCLUSIVE = 32_768;

// A real directory is required because ensurePort publishes the resolved URL under `<rootDirPath>/.wb`.
const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-port-selection-test-'));
afterAll(() => {
  mock.restore();
  fs.rmSync(dirPath, { force: true, recursive: true });
});

function createFakeProject(env: Record<string, string | undefined> = {}): Project {
  return {
    name: 'wb-port-selection-test',
    dirPath,
    rootDirPath: dirPath,
    env: { WB_ENV: 'test', ...env },
  } as unknown as Project;
}

/** A listener on the port, or undefined where the host lacks the address (e.g. no IPv6 loopback). */
async function occupyPort(port: number, host = '127.0.0.1'): Promise<Server | undefined> {
  const server = createServer();
  const listening = await new Promise<boolean>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL') resolve(false);
      else reject(error);
    });
    server.listen(port, host, () => resolve(true));
  });
  return listening ? server : undefined;
}

describe('ensurePort', () => {
  it('respects an explicitly configured PORT and derives NEXT_PUBLIC_BASE_URL from it', async () => {
    const project = createFakeProject({ PORT: '3456' });
    expect(await ensurePort(project)).toBe(3456);
    expect(project.env.NEXT_PUBLIC_BASE_URL).toBe('http://localhost:3456');
  });

  it('auto-selects a deterministic free port and derives NEXT_PUBLIC_BASE_URL', async () => {
    const project = createFakeProject();
    const port = await ensurePort(project);
    expect(port).toBeGreaterThanOrEqual(AUTO_PORT_RANGE_START);
    expect(port).toBeLessThan(AUTO_PORT_RANGE_END_EXCLUSIVE);
    expect(project.env.PORT).toBe(String(port));
    expect(project.env.NEXT_PUBLIC_BASE_URL).toBe(`http://localhost:${port}`);
    expect(getEnsuredPort(project)).toBe(String(port));

    expect(await ensurePort(createFakeProject())).toBe(port);
  });

  it('fails fast on a NEXT_PUBLIC_BASE_URL pinning its port without a matching PORT', async () => {
    const pinnedBaseUrls = [
      'http://localhost:1234',
      'http://localhost-exercode.willbooster.net:3000',
      // `URL#port` hides an explicitly written default port; the raw authority must be inspected.
      'http://localhost:80',
      'https://example.willbooster.com:443',
      // A portless loopback URL pins the scheme's default port.
      'http://localhost',
      'http://127.0.0.1',
    ];
    for (const baseUrl of pinnedBaseUrls) {
      const project = createFakeProject({ NEXT_PUBLIC_BASE_URL: baseUrl });
      // oxlint-disable-next-line typescript/await-thenable -- Bun's async matcher has a synchronous type.
      await expect(ensurePort(project)).rejects.toThrow('pins its port while PORT is undefined');
    }
  });

  it('keeps a non-loopback NEXT_PUBLIC_BASE_URL', async () => {
    const project = createFakeProject({ NEXT_PUBLIC_BASE_URL: 'https://example.willbooster.com' });
    await ensurePort(project);
    expect(project.env.NEXT_PUBLIC_BASE_URL).toBe('https://example.willbooster.com');
  });

  // On macOS a probe of one address misses a listener on another, so each loopback-reachable one counts.
  it.each(['127.0.0.1', '0.0.0.0', '::', '::1'])(
    'searches another in-range port when the preferred port is occupied on %s',
    async (host) => {
      const preferredPort = await ensurePort(createFakeProject());
      const server = await occupyPort(preferredPort, host);
      // Vacuous where the host lacks the address; any other bind failure rejects above.
      if (!server) return;
      try {
        const fallbackPort = await ensurePort(createFakeProject());
        expect(fallbackPort).not.toBe(preferredPort);
        expect(fallbackPort).toBeGreaterThanOrEqual(AUTO_PORT_RANGE_START);
        expect(fallbackPort).toBeLessThan(AUTO_PORT_RANGE_END_EXCLUSIVE);
      } finally {
        server.close();
      }
    }
  );

  it('refuses, without reclaiming it, a selected port another process took before a later phase', async () => {
    const project = createFakeProject();
    const port = await ensurePort(project);
    const server = await occupyPort(port);
    try {
      // oxlint-disable-next-line typescript/await-thenable -- Bun's async matcher has a synchronous type.
      await expect(ensurePort(project)).rejects.toThrow(
        `PORT ${port}, selected as free (WB_SELECTED_PORT), is now in use`
      );
      expect(processUtils.killPortProcessImmediatelyAndOnExit).not.toHaveBeenCalledWith(port, project);
    } finally {
      server?.close();
    }
  });

  it('refuses, without reclaiming either, a PORT that resolved away from WB_SELECTED_PORT', async () => {
    const server = await occupyPort(0);
    const address = server?.address();
    if (!address || typeof address === 'string') throw new Error('The fixture server has no port.');
    const port = address.port;
    // A forced mode's fnox profile replaces the exported PORT but leaves WB_SELECTED_PORT as exported.
    const project = createFakeProject({ PORT: String(port), WB_SELECTED_PORT: String(port + 1) });
    try {
      // oxlint-disable-next-line typescript/await-thenable -- Bun's async matcher has a synchronous type.
      await expect(ensurePort(project)).rejects.toThrow(`PORT ${port} differs from WB_SELECTED_PORT ${port + 1}`);
      expect(processUtils.killPortProcessImmediatelyAndOnExit).not.toHaveBeenCalledWith(port, project);
    } finally {
      server?.close();
    }
  });

  it('keeps wrapped fallback probes inside the range at the top edge', async () => {
    // `pkg-3620` in the test environment hashes to the range's last port, 32767.
    const project = { name: 'pkg-3620', dirPath, rootDirPath: dirPath, env: { WB_ENV: 'test' } } as unknown as Project;
    expect(computePreferredPort(project)).toBe(32_767);
    const server = await occupyPort(32_767);
    try {
      const fallbackPort = await ensurePort(project);
      expect(fallbackPort).toBeGreaterThanOrEqual(AUTO_PORT_RANGE_START);
      expect(fallbackPort).toBeLessThan(AUTO_PORT_RANGE_END_EXCLUSIVE);
    } finally {
      server?.close();
    }
  });

  it('selects distinct preferred ports per WB_ENV', async () => {
    const developmentPort = await ensurePort(createFakeProject({ WB_ENV: 'development' }));
    const testPort = await ensurePort(createFakeProject({ WB_ENV: 'test' }));
    expect(developmentPort).not.toBe(testPort);
  });
});

describe('getEnsuredPort', () => {
  it('fails fast when the port is not resolved yet', () => {
    expect(() => getEnsuredPort(createFakeProject())).toThrow('ensurePort');
  });
});
