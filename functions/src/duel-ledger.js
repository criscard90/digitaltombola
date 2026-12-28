export const DUEL_RESERVE_PERCENT = 10;

export function roundToFiveCents(cents) {
    return Math.max(0, Math.round(cents / 5) * 5);
}

export function openingDuelBalanceCents(player, hostUid, cardCostCents) {
    if (!player.uid || player.uid === hostUid) return 0;
    const rawCents = cardCostCents * (player.cards || 0) * DUEL_RESERVE_PERCENT / 100;
    return roundToFiveCents(rawCents);
}

export function replayDuelLedger(players, hostUid, duels, cardCostCents) {
    const activeUids = new Set(players.filter(player => player.uid && player.uid !== hostUid).map(player => player.uid));
    const balancesCents = {};

    for (const player of players) {
        if (activeUids.has(player.uid)) {
            balancesCents[player.uid] = openingDuelBalanceCents(player, hostUid, cardCostCents);
        }
    }

    const orderedDuels = [...duels].sort((a, b) => (a.drawIndex || 0) - (b.drawIndex || 0));
    const transferCentsByDuelId = {};

    for (const duel of orderedDuels) {
        const [firstUid, secondUid] = duel.participantUids || [];
        if (
            duel.status !== "won" ||
            !firstUid ||
            !secondUid ||
            !activeUids.has(firstUid) ||
            !activeUids.has(secondUid) ||
            ![firstUid, secondUid].includes(duel.winnerUid)
        ) {
            continue;
        }

        const loserUid = duel.winnerUid === firstUid ? secondUid : firstUid;
        const targetNumber = Number(duel.targetNumber);
        if (!Number.isInteger(targetNumber) || targetNumber < 1 || targetNumber > 90) continue;

        const transferCents = Math.min(
            balancesCents[loserUid],
            roundToFiveCents(balancesCents[loserUid] * targetNumber / 100)
        );

        balancesCents[loserUid] -= transferCents;
        balancesCents[duel.winnerUid] += transferCents;
        if (duel.id) transferCentsByDuelId[duel.id] = transferCents;
    }

    return {
        balancesCents,
        reserveCents: Object.values(balancesCents).reduce((total, balance) => total + balance, 0),
        transferCentsByDuelId
    };
}
