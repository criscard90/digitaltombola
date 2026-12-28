import test from "node:test";
import assert from "node:assert/strict";
import { calculatePrizeAmounts, PRIZE_ORDER, splitPrizeAmount } from "../prizes.js";

test("keeps all prize amounts on five-cent increments and preserves the exact pot", () => {
    const prizes = calculatePrizeAmounts(137.4);
    const totalCents = Object.values(prizes).reduce((sum, amount) => sum + Math.round(amount * 100), 0);

    assert.ok(Object.values(prizes).every(amount => Math.round(amount * 100) % 5 === 0));
    assert.equal(totalCents, 13740);
    assert.deepEqual(Object.keys(prizes), PRIZE_ORDER);
});

test("splits a prize into five-cent shares without changing its total", () => {
    const shares = splitPrizeAmount(1, ["uno", "due", "tre"]);

    assert.deepEqual(shares.map(share => share.amount), [0.35, 0.35, 0.3]);
    assert.equal(shares.reduce((sum, share) => sum + share.amount, 0), 1);
});
