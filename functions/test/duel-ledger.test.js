import test from "node:test";
import assert from "node:assert/strict";
import { openingDuelBalanceCents, replayDuelLedger, roundToFiveCents } from "../src/duel-ledger.js";

test("rounds balances and transfers to five-cent increments", () => {
    assert.equal(roundToFiveCents(12), 10);
    assert.equal(roundToFiveCents(13), 15);
});

test("assigns ten percent of participant card costs and excludes the host", () => {
    const host = { uid: "host", cards: 6 };
    const participant = { uid: "player", cards: 2 };

    assert.equal(openingDuelBalanceCents(host, "host", 100), 0);
    assert.equal(openingDuelBalanceCents(participant, "host", 100), 20);
});

test("moves a rounded percentage between players without changing the reserve", () => {
    const players = [
        { uid: "host", cards: 1 },
        { uid: "a", cards: 40 },
        { uid: "b", cards: 40 }
    ];
    const duels = [{
        id: "duel-10",
        drawIndex: 10,
        status: "won",
        participantUids: ["a", "b"],
        winnerUid: "a",
        targetNumber: 45
    }];

    const ledger = replayDuelLedger(players, "host", duels, 100);

    assert.equal(ledger.balancesCents.a, 580);
    assert.equal(ledger.balancesCents.b, 220);
    assert.equal(ledger.reserveCents, 800);
    assert.equal(ledger.transferCentsByDuelId["duel-10"], 180);
});

test("voids a departing player's duels and replays the remaining ledger", () => {
    const players = [
        { uid: "host", cards: 1 },
        { uid: "a", cards: 40 },
        { uid: "b", cards: 40 },
        { uid: "c", cards: 40 },
        { uid: "d", cards: 40 }
    ];
    const duels = [
        {
            id: "duel-10",
            drawIndex: 10,
            status: "won",
            participantUids: ["a", "b"],
            winnerUid: "a",
            targetNumber: 45
        },
        {
            id: "duel-20",
            drawIndex: 20,
            status: "won",
            participantUids: ["c", "d"],
            winnerUid: "c",
            targetNumber: 30
        },
        {
            id: "duel-30",
            drawIndex: 30,
            status: "won",
            participantUids: ["a", "c"],
            winnerUid: "c",
            targetNumber: 20
        }
    ];

    const ledger = replayDuelLedger(
        players.filter(player => player.uid !== "a"),
        "host",
        duels,
        100
    );

    assert.deepEqual(ledger.balancesCents, { b: 400, c: 520, d: 280 });
    assert.equal(ledger.reserveCents, 1200);
    assert.deepEqual(ledger.transferCentsByDuelId, { "duel-20": 120 });
});
