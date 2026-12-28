import test from "node:test";
import assert from "node:assert/strict";
import { calculatePrizeAmounts, PRIZE_ORDER, splitPrizeAmount } from "../../prizes.js";

test("keeps all prize amounts on five-cent increments and preserves the exact pot", () => {
    for (let totalCents = 0; totalCents <= 20000; totalCents += 5) {
        const total = totalCents / 100;
        const prizes = calculatePrizeAmounts(total);
        const amountsCents = PRIZE_ORDER.map(prize => Math.round(prizes[prize] * 100));

        assert.ok(amountsCents.every(amount => amount % 5 === 0));
        assert.equal(amountsCents.reduce((sum, amount) => sum + amount, 0), totalCents);
    }
});

test("splits a prize into five-cent shares without changing its total", () => {
    const shares = splitPrizeAmount(1, ["A", "B", "C"]);
    const amountsCents = shares.map(share => Math.round(share.amount * 100));

    assert.deepEqual(amountsCents, [35, 35, 30]);
    assert.ok(amountsCents.every(amount => amount % 5 === 0));
    assert.equal(amountsCents.reduce((sum, amount) => sum + amount, 0), 100);
});
