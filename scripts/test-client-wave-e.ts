import assert from "node:assert/strict";
import { backoffDelayMs, levelToPct, shouldUpdateLevel, withNonce } from "../src/lib/client-resilience";

const noJ = { jitter: 0 };
assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 10].map((a) => backoffDelayMs(a, noJ)), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
for (let a = 0; a < 12; a++) {
  for (const r of [0, 0.5, 0.999]) {
    const d = backoffDelayMs(a, { rand: () => r });
    assert.ok(d >= 0 && d <= 30000, `delay ${d}`);
  }
}
assert.ok(backoffDelayMs(1, { rand: () => 0 }) < backoffDelayMs(1, { rand: () => 0.99 }));
assert.equal(backoffDelayMs(Number.NaN, noJ), 1000);
assert.equal(backoffDelayMs(-5, noJ), 1000);

assert.equal(levelToPct(0), 0);
assert.equal(levelToPct(1), 100);
assert.ok(Math.abs(levelToPct(0.1) - (40 / 60) * 100) < 1e-9);

assert.equal(shouldUpdateLevel(10, 50, 1000, 990), false); // moc brzy
assert.equal(shouldUpdateLevel(10, 10.5, 1000, 0), false); // pod prahem
assert.equal(shouldUpdateLevel(10, 20, 1000, 0), true);
assert.equal(shouldUpdateLevel(0.5, 0, 1000, 0), true); // vždy dojet na nulu

assert.equal(withNonce("/a?station=x", 1), "/a?station=x&_=1");
assert.equal(withNonce("/a", 1), "/a?_=1");
console.log("client-wave-e: OK");
