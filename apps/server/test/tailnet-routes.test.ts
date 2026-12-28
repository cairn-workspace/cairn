import type { RunnerBootstrapJob, TailnetDiscovery } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { HttpError } from '../src/lib/errors.js';
import type { RunnerBootstrap } from '../src/services/machines/runner-bootstrap.js';
import { bootServer } from './helpers.js';

const TOKEN = 'tailnet-owner-token';
const bearer = { authorization: `Bearer ${TOKEN}` };

function job(): RunnerBootstrapJob {
  return {
    id: 'job-1',
    peerId: 'linux-node',
    peerName: 'linux-box',
    os: 'linux',
    status: 'installing',
    step: 'installing',
    errorKind: null,
    message: null,
    consentUrl: null,
    installPath: null,
    version: null,
    service: null,
    machineId: null,
    enrollmentId: null,
    loginUser: 'owner',
    createdAt: 1,
    updatedAt: 1,
  };
}

function discovery(): TailnetDiscovery {
  return {
    state: 'ready',
    peers: [
      {
        id: 'linux-node',
        name: 'linux-box',
        os: 'linux',
        online: true,
        lastSeen: 1,
        sshHostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest'],
        readiness: 'ready',
        reason: 'ready',
        enrolledMachineId: null,
      },
    ],
    jobs: [job()],
  };
}

function fakeBootstrap() {
  const discover = vi.fn(async () => discovery());
  const start = vi.fn(async () => job());
  const get = vi.fn((id: string) => {
    if (id !== 'job-1') throw new HttpError(404, 'bootstrap job not found');
    return job();
  });
  return { discover, start, get } satisfies RunnerBootstrap;
}

describe('owner-only tailnet discovery and bootstrap routes', () => {
  test('peer names and jobs require the owner session', async () => {
    const bootstrap = fakeBootstrap();
    const s = bootServer({ authToken: TOKEN, remote: { runnerBootstrap: bootstrap } });
    const response = await s.app.request('/api/remote/tailnet/peers');
    expect(response.status).toBe(401);
    expect(bootstrap.discover).not.toHaveBeenCalled();
  });

  test('returns discovery and recent jobs with no-store', async () => {
    const bootstrap = fakeBootstrap();
    const s = bootServer({ authToken: TOKEN, remote: { runnerBootstrap: bootstrap } });
    const response = await s.app.request('/api/remote/tailnet/peers', { headers: bearer });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(discovery());
  });

  test('start validates its wire body', async () => {
    const bootstrap = fakeBootstrap();
    const s = bootServer({ authToken: TOKEN, remote: { runnerBootstrap: bootstrap } });
    const start = await s.app.request('/api/remote/tailnet/jobs', {
      method: 'POST',
      headers: { ...bearer, 'content-type': 'application/json' },
      body: JSON.stringify({ peerId: 'linux-node', loginUser: 'runner' }),
    });
    expect(start.status).toBe(201);
    expect(bootstrap.start).toHaveBeenCalledWith({ peerId: 'linux-node', loginUser: 'runner' });

    const invalid = await s.app.request('/api/remote/tailnet/jobs', {
      method: 'POST',
      headers: { ...bearer, 'content-type': 'application/json' },
      body: JSON.stringify({ peerId: '' }),
    });
    expect(invalid.status).toBe(400);
  });

  test('a missing bootstrap service is an honest 404', async () => {
    const s = bootServer({ authToken: TOKEN });
    const response = await s.app.request('/api/remote/tailnet/peers', { headers: bearer });
    expect(response.status).toBe(404);
  });
});
