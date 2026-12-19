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
  const retry = vi.fn(async () => job());
  const cancel = vi.fn(async () => ({
    ...job(),
    status: 'cancelled' as const,
    errorKind: 'cancelled' as const,
  }));
  const get = vi.fn((id: string) => {
    if (id !== 'job-1') throw new HttpError(404, 'bootstrap job not found');
    return job();
  });
  return { discover, start, retry, cancel, get } satisfies RunnerBootstrap;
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

  test('start, retry and cancel validate their wire bodies', async () => {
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

    const retry = await s.app.request('/api/remote/tailnet/jobs/job-1/retry', {
      method: 'POST',
      headers: { ...bearer, 'content-type': 'application/json' },
      body: JSON.stringify({ loginUser: 'runner' }),
    });
    expect(retry.status).toBe(200);
    expect(bootstrap.retry).toHaveBeenCalledWith('job-1', { loginUser: 'runner' });

    const cancel = await s.app.request('/api/remote/tailnet/jobs/job-1/cancel', {
      method: 'POST',
      headers: bearer,
    });
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toMatchObject({ status: 'cancelled' });
  });

  test('a missing bootstrap service is an honest 404', async () => {
    const s = bootServer({ authToken: TOKEN });
    const response = await s.app.request('/api/remote/tailnet/peers', { headers: bearer });
    expect(response.status).toBe(404);
  });
});
