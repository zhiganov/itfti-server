import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listen, FETCH_BLOCKED_PORTS } from './helpers.js';

// A stand-in for an Express app whose OS hands out the given ports in turn.
function appHanding(ports) {
  const closed = [];
  return {
    closed,
    listen(port, callback) {
      assert.equal(port, 0);
      const number = ports.shift();
      const server = {
        address: () => ({ port: number }),
        close: (done) => { closed.push(number); done?.(); },
      };
      queueMicrotask(callback);
      return server;
    },
  };
}

test('fetch refuses some ports ("bad port"), and the test helper never keeps one', async () => {
  // The cause of a flaky failure seen once in about ten full runs: listen(0) can pick 6000, 6666 and so on.
  await assert.rejects(fetch('http://127.0.0.1:6000/'), (e) => e.cause?.message === 'bad port');
  const app = appHanding([6000, 6666, 10080, 40123]);
  const server = await listen(app);
  assert.equal(server.address().port, 40123);
  assert.deepEqual(app.closed, [6000, 6666, 10080], 'blocked listeners are closed');
  for (const port of [6000, 6665, 6669, 10080, 4045, 5060]) assert.ok(FETCH_BLOCKED_PORTS.has(port), String(port));
});
