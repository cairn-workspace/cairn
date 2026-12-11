import assert from 'node:assert/strict';
import test from 'node:test';
import coordinatorTurnFailure from './journeys/coordinator-turn-failure.mjs';

const THREADS_URL = 'http://127.0.0.1:4321/api/teams/t1/chief/threads';

function responseFor(method, url, ok) {
  return {
    request: () => ({ method: () => method }),
    url: () => url,
    ok: () => ok,
  };
}

function makeMockWindow({ persistAfterMs, onEvent = () => {} }) {
  const timers = [];
  const reads = { variant: [], why: [], align: [], cardWaits: 0 };
  let stubUrl = '';
  let href = 'http://127.0.0.1:4321/app';
  let persisted = false;
  let visibleAfterReload = true;
  let waiter = null;

  const notify = () => {
    if (!waiter || !persisted) return;
    for (const candidate of [
      responseFor('GET', THREADS_URL, true),
      responseFor('POST', 'http://127.0.0.1:4321/api/todos', true),
      responseFor('POST', THREADS_URL, false),
    ]) {
      assert.equal(
        waiter.predicate(candidate),
        false,
        `unexpected match for ${candidate.request().method()} ${candidate.url()} ok=${candidate.ok()}`,
      );
    }
    const match = responseFor('POST', THREADS_URL, true);
    if (waiter.predicate(match)) {
      const done = waiter.resolve;
      waiter = null;
      done(match);
    }
  };

  const card = {
    waitFor: async () => {
      reads.cardWaits += 1;
    },
    getAttribute: async (name) => {
      reads.variant.push(name);
      return name === 'data-variant' ? 'card' : null;
    },
    getByTestId: (id) => {
      if (id === 'chief-turn-error-why') {
        return {
          innerText: async () => {
            reads.why.push(id);
            return 'Cairn cannot connect to Journey Gateway.';
          },
          evaluate: async (read) => {
            const original = globalThis.getComputedStyle;
            globalThis.getComputedStyle = () => ({ textAlign: 'left' });
            try {
              const value = read({});
              reads.align.push(value);
              return value;
            } finally {
              if (original === undefined) delete globalThis.getComputedStyle;
              else globalThis.getComputedStyle = original;
            }
          },
        };
      }
      if (id === 'chief-turn-retry') {
        return {
          boundingBox: async () => ({ x: 100, y: 200, width: 48, height: 24 }),
          click: async () => {
            timers.push(
              setTimeout(() => {
                void fetch(`${stubUrl}/chat/completions`, { method: 'POST', body: '{}' }).catch(
                  () => {},
                );
              }, 10),
            );
          },
        };
      }
      throw new Error(`unexpected card testId: ${id}`);
    },
    getByRole: (role) => {
      assert.equal(role, 'link');
      return {
        first: () => ({ boundingBox: async () => ({ x: 160, y: 200, width: 80, height: 24 }) }),
      };
    },
  };

  const control = (testId) => {
    if (testId === 'chief-turn-error-card') return card;
    const node = {
      waitFor: async () => {},
      innerText: async () =>
        testId === 'run-trace-inspector' ? 'Error model_error "Failed to fetch team settings"' : '',
      getAttribute: async () => 'true',
      getByText: () => ({ first: () => ({ waitFor: async () => {} }) }),
      click: async () => {
        if (testId === 'run-trace-link') {
          onEvent('trace-opened');
          href = 'http://127.0.0.1:4321/app?trace=1&run=turn-1';
        } else if (testId === 'trace-toggle') {
          onEvent('trace-opened');
          href = 'http://127.0.0.1:4321/app?trace=1';
        }
      },
      first: () => node,
    };
    return node;
  };

  const window = {
    url: () => href,
    evaluate: async (_run, arg) => {
      if (typeof arg === 'string') stubUrl = arg;
      return null;
    },
    goto: async () => {},
    getByTestId: (testId) => control(testId),
    getByText: () => ({
      first: () => ({
        waitFor: async () => {
          if (!visibleAfterReload) {
            throw new Error('optimistic message disappeared after reload before persistence');
          }
        },
      }),
    }),
    locator: () => ({
      first: () => ({ locator: () => ({ first: () => control('run-trace-row') }) }),
    }),
    waitForURL: async (pattern) => {
      assert.match(href, pattern);
    },
    waitForTimeout: (ms) => new Promise((done) => setTimeout(done, ms)),
    keyboard: {
      type: async () => {},
      press: async (key) => {
        if (key === 'Escape') {
          onEvent('trace-closed');
          href = 'http://127.0.0.1:4321/app';
          return;
        }
        assert.equal(key, 'Enter');
        timers.push(
          setTimeout(() => {
            onEvent('post-resolved');
            persisted = true;
            notify();
          }, persistAfterMs),
        );
      },
    },
    waitForResponse: (predicate) =>
      new Promise((resolve) => {
        waiter = { predicate, resolve };
        notify();
      }),
    reload: async () => {
      onEvent('reload-called');
      if (!persisted) visibleAfterReload = false;
    },
    screenshot: async () => {},
  };

  return {
    window,
    reads,
    dispose: () => {
      for (const timer of timers) clearTimeout(timer);
    },
  };
}

test('coordinatorTurnFailure walks the trace tab in place and waits for persistence before reloading', async () => {
  const events = [];
  const mock = makeMockWindow({ persistAfterMs: 40, onEvent: (event) => events.push(event) });
  try {
    await coordinatorTurnFailure({ window: mock.window, mode: 'remote-server', evidenceDir: '.' });
    assert.deepEqual(events, [
      'post-resolved',
      'reload-called',
      'trace-opened',
      'trace-closed',
      'trace-opened',
      'trace-closed',
    ]);
  } finally {
    mock.dispose();
  }
});

for (const mode of ['local-server', 'remote-server', 'browser']) {
  test(`coordinatorTurnFailure reads the composer notice card and retries in ${mode} mode`, async () => {
    const mock = makeMockWindow({ persistAfterMs: 10 });
    try {
      await coordinatorTurnFailure({ window: mock.window, mode, evidenceDir: '.' });
      assert.deepEqual(mock.reads.variant, ['data-variant']);
      assert.deepEqual(mock.reads.why, ['chief-turn-error-why']);
      assert.deepEqual(mock.reads.align, ['left']);
      assert.equal(mock.reads.cardWaits, 2, 'the card is awaited again after the retry');
    } finally {
      mock.dispose();
    }
  });
}
