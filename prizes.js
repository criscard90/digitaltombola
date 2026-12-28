export const PRIZE_ORDER = ['ambo', 'terna', 'quaterna', 'cinquina', 'tombola', 'tombolino'];
export const PRIZE_PERCENTAGES = {
    ambo: 0.08,
    terna: 0.12,
    quaterna: 0.16,
    cinquina: 0.20,
    tombola: 0.24,
    tombolino: 0.2
};

export function calculatePrizeAmounts(totalPot) {
    const amounts = {};
    const totalCents = Math.max(0, Math.round(totalPot * 100));
    let remainingCents = totalCents;

    for (let i = 0; i < PRIZE_ORDER.length - 1; i++) {
        const prize = PRIZE_ORDER[i];
        const theoreticalCents = totalCents * PRIZE_PERCENTAGES[prize];
        const roundedCents = Math.round(theoreticalCents / 5) * 5;
        const amountCents = Math.min(remainingCents, roundedCents);
        amounts[prize] = amountCents / 100;
        remainingCents -= amountCents;
    }

    amounts[PRIZE_ORDER[PRIZE_ORDER.length - 1]] = remainingCents / 100;
    return amounts;
}

export function splitPrizeAmount(amount, winners) {
    if (!winners.length) return [];

    const totalUnits = Math.round(amount * 100 / 5);
    const baseUnits = Math.floor(totalUnits / winners.length);
    const remainderUnits = totalUnits % winners.length;

    return winners.map((name, index) => ({
        name,
        amount: (baseUnits + (index < remainderUnits ? 1 : 0)) * 5 / 100
    }));
}
