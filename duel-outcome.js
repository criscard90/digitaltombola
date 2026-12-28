function compareTimestamps(first, second) {
    if(!first && !second) return 0;
    if(!first) return 1;
    if(!second) return -1;
    return first.seconds - second.seconds || first.nanoseconds - second.nanoseconds;
}

export function getDuelOutcome(duel, targetNumber, now = Date.now()) {
    const expiresAt = duel.expiresAt;
    const answers = Object.entries(duel.answersByUid || {});
    const correctAnswers = answers
        .filter(([, answer]) =>
            answer.answer === targetNumber &&
            answer.submittedAt &&
            compareTimestamps(answer.submittedAt, expiresAt) < 0
        )
        .sort((first, second) =>
            compareTimestamps(first[1].submittedAt, second[1].submittedAt)
            || first[0].localeCompare(second[0])
        );
    const allAnswered = (duel.participantUids || []).every(uid =>
        Object.hasOwn(duel.answersByUid || {}, uid)
    );

    if(!correctAnswers.length && !allAnswered && expiresAt.toMillis() > now) return null;

    const winnerUid = correctAnswers[0]?.[0] || null;
    return {
        winnerUid,
        status: winnerUid ? "won" : allAnswered ? "missed" : "expired"
    };
}
