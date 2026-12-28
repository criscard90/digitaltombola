import test from "node:test";
import assert from "node:assert/strict";
import { getDuelOutcome } from "../duel-outcome.js";

const expiresAt = {
    seconds: 100,
    nanoseconds: 0,
    toMillis: () => 100000
};

function answer(answer, seconds, nanoseconds = 0) {
    return { answer, submittedAt: { seconds, nanoseconds } };
}

test("chooses the earliest correct answer by server timestamp", () => {
    const outcome = getDuelOutcome({
        participantUids: ["a", "b"],
        expiresAt,
        answersByUid: {
            a: answer(45, 99, 900000000),
            b: answer(45, 99, 100000000)
        }
    }, 45, 99000);

    assert.deepEqual(outcome, { status: "won", winnerUid: "b" });
});

test("ends with no winner after both wrong answers", () => {
    const outcome = getDuelOutcome({
        participantUids: ["a", "b"],
        expiresAt,
        answersByUid: {
            a: answer(12, 99),
            b: answer(34, 99)
        }
    }, 45, 99000);

    assert.deepEqual(outcome, { status: "missed", winnerUid: null });
});

test("does not resolve a single wrong answer before timeout", () => {
    const outcome = getDuelOutcome({
        participantUids: ["a", "b"],
        expiresAt,
        answersByUid: { a: answer(12, 99) }
    }, 45, 99000);

    assert.equal(outcome, null);
});

test("ends without a winner when the timer expires", () => {
    const outcome = getDuelOutcome({
        participantUids: ["a", "b"],
        expiresAt,
        answersByUid: { a: answer(12, 99) }
    }, 45, 100000);

    assert.deepEqual(outcome, { status: "expired", winnerUid: null });
});
