import net from 'node:net';
import { setTimeout } from 'node:timers/promises';

import { defineCommand } from '@willbooster/args';
import { getErrorMessage } from '@willbooster/shared-lib/src';

import { sharedOptions } from '../sharedOptions.js';
import { colorize } from '../utils/colorize.js';

const httpRequestTimeoutMs = 5000;

const options = {
  timeout: {
    alias: 't',
    description: 'Maximum time to wait in milliseconds',
    type: 'number',
  },
  interval: {
    alias: 'i',
    default: 250,
    description: 'Polling interval in milliseconds',
    type: 'number',
  },
} as const;

const positionals = {
  resource: {
    description: 'HTTP(S) URL or tcp:<host>:<port> resource',
    required: true,
    // A URL can carry a token, which no error message, including those below, must print.
    secret: true,
    type: 'string',
  },
} as const;

export const waitOnCommand = defineCommand({
  name: 'wait-on',
  description: 'Wait for an HTTP(S) URL or TCP port',
  options: { ...sharedOptions, ...options },
  positionals,
  async run(argv) {
    try {
      if (!argv.resource) throw new Error('A resource is required.');
      await waitOn(argv.resource, { interval: argv.interval, timeout: argv.timeout });
    } catch (error) {
      console.error(colorize('red', getErrorMessage(error)));
      process.exit(1);
    }
  },
});

export async function waitOn(
  resource: string,
  { interval, timeout }: { interval: number; timeout?: number }
): Promise<void> {
  if (!Number.isInteger(interval) || interval < 0) throw new Error(`Invalid interval: ${interval}`);
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 0)) {
    throw new Error(`Invalid timeout: ${timeout}`);
  }

  const checkResource = buildResourceCheck(resource, interval);
  const deadline = timeout === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeout;
  while (!(await checkResource(deadline))) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Timed out waiting for: ${resource.startsWith('tcp:') ? resource : new URL(resource).host}`);
    }
    await setTimeout(Math.min(interval, remainingMs));
  }
}

function buildResourceCheck(resource: string, interval: number): (deadline: number) => Promise<boolean> {
  if (resource.startsWith('tcp:')) {
    const match = /^tcp:(?:(?<host>[^:]+):)?(?<port>\d+)$/u.exec(resource);
    const host = match?.groups?.host ?? 'localhost';
    const port = Number(match?.groups?.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      throw new Error('Invalid TCP resource. Expected tcp:<host>:<port>.');
    }
    return (deadline) => isTcpPortListening(host, port, deadline);
  }

  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    throw new Error('Unsupported resource. Expected an HTTP(S) URL or tcp:<host>:<port>.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Unsupported resource. Expected an HTTP(S) URL or tcp:<host>:<port>.');
  }
  return (deadline) => isHttpResponding(url, deadline, interval);
}

function isTcpPortListening(host: string, port: number, deadline: number): Promise<boolean> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return Promise.resolve(false);

  return new Promise((resolve) => {
    const socket = net.createConnection({ autoSelectFamily: true, host, port });
    let settled = false;
    const finish = (listening: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(Math.min(300, remainingMs), () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function isHttpResponding(url: URL, deadline: number, interval: number): Promise<boolean> {
  try {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    const attemptTimeoutMs = Math.min(remainingMs, Math.max(interval, httpRequestTimeoutMs));
    const response = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(
        Number.isFinite(attemptTimeoutMs) ? Math.max(1, attemptTimeoutMs) : httpRequestTimeoutMs
      ),
    });
    return response.ok;
  } catch {
    return false;
  }
}
