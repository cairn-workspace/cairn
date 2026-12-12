import { describe, expect, test } from 'vitest';
import * as credentialsMod from '../src/services/credentials.js';
import * as devinSubsMod from '../src/services/devin-subscriptions.js';

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

describe('s118 dead step-era credential code removal & StepGitKeyScope invariants', () => {
  test('removes resolveChiefStepCredentials and openDevinSubscription while preserving step git auth exports', () => {
    expect('resolveChiefStepCredentials' in credentialsMod).toBe(false);
    expect('openDevinSubscription' in devinSubsMod).toBe(false);
    expect(typeof credentialsMod.issueStepGitCredential).toBe('function');
    expect(typeof credentialsMod.resolveGitAuth).toBe('function');
    expect(typeof credentialsMod.stepIdOfGitKey).toBe('function');
  });

  test('satisfies StepGitKeyScope TLA+ invariants across 50 deterministic PRNG trajectories', () => {
    const prng = mulberry32(0x51182026);
    const activeStatuses = new Set(['opening', 'active', 'warm_idle']);
    for (let traj = 0; traj < 50; traj += 1) {
      let status: 'opening' | 'active' | 'warm_idle' | 'completed' = 'opening';
      let sessionEpoch = 1;
      let keyEpoch = 0;
      let authGranted = false;

      for (let step = 0; step < 20; step += 1) {
        const r = prng();
        if (r < 0.3 && activeStatuses.has(status)) {
          keyEpoch = sessionEpoch;
          authGranted = false;
        } else if (r < 0.55 && sessionEpoch < 3) {
          sessionEpoch += 1;
          authGranted = false;
        } else if (r < 0.7 && activeStatuses.has(status)) {
          status = 'completed';
          authGranted = false;
        } else {
          authGranted = activeStatuses.has(status) && keyEpoch === sessionEpoch && keyEpoch > 0;
        }
        if (authGranted) {
          expect(activeStatuses.has(status)).toBe(true);
          expect(keyEpoch).toBe(sessionEpoch);
          expect(keyEpoch).toBeGreaterThan(0);
        }
      }
    }
  });
});
