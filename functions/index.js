import { randomInt } from "node:crypto";
import { initializeApp } from "firebase-admin/app";
import { FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import { onDocumentUpdated } from "firebase-functions/v2/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { openingDuelBalanceCents, replayDuelLedger } from "./src/duel-ledger.js";

initializeApp();

const db = getFirestore();
const DUEL_DURATION_MS = 8000;

function requireAuth(request) {
    if (!request.auth) {
        throw new HttpsError("unauthenticated", "Accedi per partecipare alla stanza.");
    }
    return request.auth;
}

function getRoomId(data) {
    const roomId = data?.roomId;
    if (typeof roomId !== "string" || !/^\d{4}$/.test(roomId)) {
        throw new HttpsError("invalid-argument", "Codice stanza non valido.");
    }
    return roomId;
}

function centsFromCurrency(amount) {
    return Math.round(Number(amount || 0) * 100);
}

function getDisplayName(auth) {
    return auth.token.name || auth.token.email || "Giocatore";
}

function chooseRandom(items, count) {
    const shuffled = [...items];
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled.slice(0, count);
}

function makeDuelEventId(drawIndex, number) {
    return `draw-${drawIndex}-${number}`;
}

function getDuelSnapshotsData(snapshot) {
    return snapshot.docs.map(document => ({ id: document.id, ...document.data() }));
}

function makeBalancesMap(balancesCents) {
    return Object.fromEntries(
        Object.entries(balancesCents).map(([uid, cents]) => [uid, cents])
    );
}

export const joinRoom = onCall(async request => {
    const auth = requireAuth(request);
    const roomId = getRoomId(request.data);
    const quantity = Number(request.data?.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 6) {
        throw new HttpsError("invalid-argument", "Scegli da 1 a 6 cartelle.");
    }

    const roomRef = db.collection("games").doc(roomId);
    return db.runTransaction(async transaction => {
        const roomSnapshot = await transaction.get(roomRef);
        if (!roomSnapshot.exists) {
            throw new HttpsError("not-found", "La stanza non esiste più.");
        }

        const game = roomSnapshot.data();
        if (game.status !== "playing") {
            throw new HttpsError("failed-precondition", "La partita non è aperta.");
        }
        if (game.host === auth.uid) {
            throw new HttpsError("failed-precondition", "L'host non può entrare come partecipante.");
        }

        const players = game.players || [];
        const existingPlayer = players.find(player => player.uid === auth.uid);
        if (existingPlayer) {
            if (!Object.hasOwn(game.duelBalances || {}, auth.uid)) {
                const balance = openingDuelBalanceCents(
                    existingPlayer,
                    game.host,
                    centsFromCurrency(game.cardCost)
                );
                const duelBalances = { ...(game.duelBalances || {}), [auth.uid]: balance };
                transaction.update(roomRef, {
                    duelBalances,
                    duelReserveCents: Object.values(duelBalances)
                        .reduce((total, entry) => total + Number(entry || 0), 0)
                });
            }
            return { alreadyJoined: true, quantity: existingPlayer.cards || 1 };
        }

        const displayName = getDisplayName(auth);
        const legacyMatches = players
            .map((player, index) => ({ player, index }))
            .filter(({ player }) => !player.uid && player.name === displayName);
        if (legacyMatches.length > 1) {
            throw new HttpsError(
                "failed-precondition",
                "Non riesco a identificare in modo univoco la tua vecchia iscrizione. Chiedi all'host di riaprire la stanza."
            );
        }
        if (legacyMatches.length === 1) {
            const { player: legacyPlayer, index } = legacyMatches[0];
            const migratedPlayer = { ...legacyPlayer, uid: auth.uid };
            const migratedPlayers = [...players];
            migratedPlayers[index] = migratedPlayer;
            const balance = openingDuelBalanceCents(
                migratedPlayer,
                game.host,
                centsFromCurrency(game.cardCost)
            );
            const duelBalances = { ...(game.duelBalances || {}), [auth.uid]: balance };
            transaction.update(roomRef, {
                players: migratedPlayers,
                duelBalances,
                duelReserveCents: Object.values(duelBalances)
                    .reduce((total, entry) => total + Number(entry || 0), 0)
            });
            return { alreadyJoined: true, quantity: migratedPlayer.cards || 1 };
        }

        const player = { uid: auth.uid, name: getDisplayName(auth), cards: quantity };
        const openingBalance = openingDuelBalanceCents(
            player,
            game.host,
            centsFromCurrency(game.cardCost)
        );
        const duelBalances = { ...(game.duelBalances || {}), [auth.uid]: openingBalance };
        const duelReserveCents = Object.values(duelBalances)
            .reduce((total, balance) => total + Number(balance || 0), 0);

        transaction.update(roomRef, {
            players: [...players, player],
            totalCardsSold: (game.totalCardsSold || 0) + quantity,
            duelBalances,
            duelReserveCents
        });

        return { alreadyJoined: false, quantity, openingBalanceCents: openingBalance };
    });
});

export const updateHostActiveBlocks = onCall(async request => {
    const auth = requireAuth(request);
    const roomId = getRoomId(request.data);
    const activeBlocks = request.data?.activeBlocks;
    if (
        !Array.isArray(activeBlocks) ||
        activeBlocks.some(index => !Number.isInteger(index) || index < 0 || index > 5) ||
        new Set(activeBlocks).size !== activeBlocks.length
    ) {
        throw new HttpsError("invalid-argument", "Selezione cartelle non valida.");
    }

    const roomRef = db.collection("games").doc(roomId);
    return db.runTransaction(async transaction => {
        const roomSnapshot = await transaction.get(roomRef);
        if (!roomSnapshot.exists) throw new HttpsError("not-found", "La stanza non esiste più.");
        const game = roomSnapshot.data();
        if (game.host !== auth.uid) {
            throw new HttpsError("permission-denied", "Solo l'host può cambiare le cartelle attive.");
        }

        const hostName = getDisplayName(auth);
        const hasHostUid = (game.players || []).some(player => player.uid === auth.uid);
        const hostEntries = (game.players || []).filter(player => hasHostUid
            ? player.uid === auth.uid
            : !player.uid && player.name === hostName
        );
        if (hostEntries.length > 1) {
            throw new HttpsError("failed-precondition", "Non riesco a identificare la cartella dell'host.");
        }
        const players = (game.players || []).map(player =>
            player.uid === auth.uid || (!hasHostUid && !player.uid && player.name === hostName)
                ? { ...player, uid: auth.uid, cards: activeBlocks.length }
                : player
        );
        if (hostEntries.length === 0) {
            players.push({ uid: auth.uid, name: hostName, cards: activeBlocks.length });
        }
        const totalParticipantCards = players.reduce((total, player) =>
            total + (player.uid === auth.uid ? 0 : (player.cards || 0)), 0
        );
        transaction.update(roomRef, {
            activeBlocks,
            players,
            totalCardsSold: activeBlocks.length + totalParticipantCards
        });

        return { totalCardsSold: activeBlocks.length + totalParticipantCards };
    });
});

export const leaveRoom = onCall(async request => {
    const auth = requireAuth(request);
    const roomId = getRoomId(request.data);
    const roomRef = db.collection("games").doc(roomId);

    return db.runTransaction(async transaction => {
        const roomSnapshot = await transaction.get(roomRef);
        if (!roomSnapshot.exists) return { alreadyLeft: true };

        const game = roomSnapshot.data();
        if (game.host === auth.uid) {
            throw new HttpsError("permission-denied", "L'host può solo chiudere la stanza.");
        }

        const players = game.players || [];
        let playerIndex = players.findIndex(entry => entry.uid === auth.uid);
        if (playerIndex === -1) {
            const name = getDisplayName(auth);
            const legacyIndexes = players
                .map((entry, index) => ({ entry, index }))
                .filter(({ entry }) => !entry.uid && entry.name === name)
                .map(({ index }) => index);
            if (legacyIndexes.length > 1) {
                throw new HttpsError("failed-precondition", "Non riesco a identificare in modo univoco il partecipante.");
            }
            if (legacyIndexes.length === 1) playerIndex = legacyIndexes[0];
        }
        const player = players[playerIndex];
        if (!player) return { alreadyLeft: true };

        const updatedPlayers = players.filter((_, index) => index !== playerIndex);
        const activeBlocks = game.activeBlocks || [];
        const hostName = players.find(entry => entry.uid === game.host)?.name
            || players.find(entry => !entry.uid)?.name;
        const totalParticipantCards = updatedPlayers.reduce((total, entry) => {
            const isHost = entry.uid === game.host || (!entry.uid && entry.name === hostName);
            return total + (isHost ? 0 : (entry.cards || 0));
        }, 0);
        const totalCardsSold = activeBlocks.length + totalParticipantCards;
        const duelsQuery = roomRef.collection("duels").orderBy("drawIndex");
        const duelSnapshot = await transaction.get(duelsQuery);
        const duels = getDuelSnapshotsData(duelSnapshot);
        const voidedDuels = player.uid
            ? duels.filter(duel => (duel.participantUids || []).includes(auth.uid))
            : [];

        const adjustedDuels = duels.map(duel => {
            if (!voidedDuels.some(voided => voided.id === duel.id)) return duel;
            return { ...duel, status: "void", winnerUid: null, transferCents: 0 };
        });

        const ledger = replayDuelLedger(
            updatedPlayers,
            game.host,
            adjustedDuels,
            centsFromCurrency(game.cardCost)
        );
        const update = {
            players: updatedPlayers,
            totalCardsSold,
            duelBalances: makeBalancesMap(ledger.balancesCents),
            duelReserveCents: ledger.reserveCents
        };
        if (voidedDuels.some(duel => duel.id === game.duelActiveId)) {
            update.duelActiveId = null;
        }
        transaction.update(roomRef, update);

        for (const duel of duels) {
            if ((duel.participantUids || []).includes(auth.uid)) {
                transaction.update(roomRef.collection("duels").doc(duel.id), {
                    status: "void",
                    winnerUid: null,
                    transferCents: 0,
                    targetNumber: null,
                    answersByUid: {},
                    voidedAt: FieldValue.serverTimestamp()
                });
                transaction.delete(roomRef.collection("duelSecrets").doc(duel.id));
                transaction.set(roomRef.collection("duelHostViews").doc(duel.id), {
                    status: "void",
                    winnerUid: null,
                    winnerName: null,
                    targetNumber: null
                }, { merge: true });
            } else if (duel.status === "won") {
                transaction.update(roomRef.collection("duels").doc(duel.id), {
                    transferCents: ledger.transferCentsByDuelId[duel.id] || 0
                });
            }
        }

        return { alreadyLeft: false, totalCardsSold, duelReserveCents: ledger.reserveCents };
    });
});

export const closeRoom = onCall(async request => {
    const auth = requireAuth(request);
    const roomId = getRoomId(request.data);
    const roomRef = db.collection("games").doc(roomId);
    const roomSnapshot = await roomRef.get();

    if (!roomSnapshot.exists) return { alreadyClosed: true };
    if (roomSnapshot.data().host !== auth.uid) {
        throw new HttpsError("permission-denied", "Solo l'host può chiudere la stanza.");
    }

    await db.recursiveDelete(roomRef);
    return { alreadyClosed: false };
});

export const onGameDrawn = onDocumentUpdated("games/{roomId}", async event => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after || after.status !== "playing") return;

    const previousDrawn = before.drawn || [];
    const currentDrawn = after.drawn || [];
    if (currentDrawn.length !== previousDrawn.length + 1) return;

    const drawnNumber = currentDrawn[currentDrawn.length - 1];
    if (!Number.isInteger(drawnNumber) || drawnNumber % 10 !== 0) return;

    const roomRef = db.collection("games").doc(event.params.roomId);
    const drawIndex = currentDrawn.length;
    const duelId = makeDuelEventId(drawIndex, drawnNumber);
    const duelRef = roomRef.collection("duels").doc(duelId);
    const secretRef = roomRef.collection("duelSecrets").doc(duelId);
    const hostViewRef = roomRef.collection("duelHostViews").doc(duelId);

    await db.runTransaction(async transaction => {
        const roomSnapshot = await transaction.get(roomRef);
        const existingDuel = await transaction.get(duelRef);
        if (existingDuel.exists || !roomSnapshot.exists) return;

        const game = roomSnapshot.data();
        if (game.status !== "playing") return;
        const now = Date.now();
        const roomUpdate = {};
        const duelBalances = { ...(game.duelBalances || {}) };
        for (const player of game.players || []) {
            if (player.uid && player.uid !== game.host && !Object.hasOwn(duelBalances, player.uid)) {
                duelBalances[player.uid] = openingDuelBalanceCents(
                    player,
                    game.host,
                    centsFromCurrency(game.cardCost)
                );
            }
        }
        const duelReserveCents = Object.values(duelBalances)
            .reduce((total, balance) => total + Number(balance || 0), 0);
        if (
            !game.duelBalances ||
            game.duelReserveCents !== duelReserveCents
        ) {
            roomUpdate.duelBalances = duelBalances;
            roomUpdate.duelReserveCents = duelReserveCents;
        }
        let activeDuel = null;
        let activeSecret = null;
        let activeHostView = null;

        if (game.duelActiveId) {
            const activeRef = roomRef.collection("duels").doc(game.duelActiveId);
            const activeSecretRef = roomRef.collection("duelSecrets").doc(game.duelActiveId);
            const activeHostRef = roomRef.collection("duelHostViews").doc(game.duelActiveId);
            const [activeSnapshot, secretSnapshot, hostSnapshot] = await Promise.all([
                transaction.get(activeRef),
                transaction.get(activeSecretRef),
                transaction.get(activeHostRef)
            ]);
            activeDuel = activeSnapshot.exists ? { ref: activeRef, ...activeSnapshot.data() } : null;
            activeSecret = secretSnapshot.exists ? secretSnapshot.data() : null;
            activeHostView = hostSnapshot.exists ? activeHostRef : null;
        }

        if (activeDuel?.status === "active" && activeDuel.expiresAt?.toMillis() > now) {
            transaction.create(duelRef, {
                drawIndex,
                drawNumber: drawnNumber,
                participantUids: [],
                participantNames: [],
                options: [],
                status: "skipped",
                skipReason: "another-duel-active",
                createdAt: FieldValue.serverTimestamp()
            });
            return;
        }

        if (activeDuel?.status === "active") {
            transaction.update(activeDuel.ref, {
                status: "expired",
                targetNumber: activeSecret?.targetNumber ?? null
            });
            if (activeHostView) {
                transaction.update(activeHostView, {
                    status: "expired",
                    targetNumber: activeSecret?.targetNumber ?? null
                });
            }
            roomUpdate.duelActiveId = null;
        } else if (game.duelActiveId) {
            roomUpdate.duelActiveId = null;
        }

        const eligiblePlayers = (game.players || []).filter(player =>
            player.uid && player.uid !== game.host && (player.cards || 0) > 0
        );
        const availableNumbers = Array.from({ length: 90 }, (_, index) => index + 1)
            .filter(number => !currentDrawn.includes(number));

        if (eligiblePlayers.length < 2 || availableNumbers.length < 3) {
            transaction.create(duelRef, {
                drawIndex,
                drawNumber: drawnNumber,
                participantUids: [],
                participantNames: [],
                options: [],
                status: "skipped",
                skipReason: eligiblePlayers.length < 2 ? "not-enough-players" : "not-enough-numbers",
                createdAt: FieldValue.serverTimestamp()
            });
            if (Object.keys(roomUpdate).length) transaction.update(roomRef, roomUpdate);
            return;
        }

        const [first, second] = chooseRandom(eligiblePlayers, 2);
        const selectedNumbers = chooseRandom(availableNumbers, 3);
        const targetNumber = selectedNumbers[randomInt(selectedNumbers.length)];
        const options = chooseRandom(selectedNumbers, selectedNumbers.length);
        const expiresAt = Timestamp.fromMillis(now + DUEL_DURATION_MS);
        const publicDuel = {
            drawIndex,
            drawNumber: drawnNumber,
            participantUids: [first.uid, second.uid],
            participantNames: [first.name, second.name],
            options,
            status: "active",
            answersByUid: {},
            createdAt: FieldValue.serverTimestamp(),
            expiresAt
        };

        transaction.create(duelRef, publicDuel);
        transaction.create(secretRef, { targetNumber });
        transaction.create(hostViewRef, {
            drawIndex,
            drawNumber: drawnNumber,
            participantNames: [first.name, second.name],
            options,
            targetNumber,
            status: "active",
            createdAt: FieldValue.serverTimestamp(),
            expiresAt
        });
        transaction.update(roomRef, { ...roomUpdate, duelActiveId: duelId });
    });
});

export const submitDuelAnswer = onCall(async request => {
    const auth = requireAuth(request);
    const roomId = getRoomId(request.data);
    const duelId = request.data?.duelId;
    const answer = Number(request.data?.answer);
    if (typeof duelId !== "string" || !/^draw-\d+-\d+$/.test(duelId)) {
        throw new HttpsError("invalid-argument", "Duello non valido.");
    }
    if (!Number.isInteger(answer) || answer < 1 || answer > 90) {
        throw new HttpsError("invalid-argument", "Risposta non valida.");
    }

    const roomRef = db.collection("games").doc(roomId);
    const duelRef = roomRef.collection("duels").doc(duelId);
    const secretRef = roomRef.collection("duelSecrets").doc(duelId);
    const hostViewRef = roomRef.collection("duelHostViews").doc(duelId);
    const duelsQuery = roomRef.collection("duels").orderBy("drawIndex");

    return db.runTransaction(async transaction => {
        const [roomSnapshot, duelSnapshot, secretSnapshot, allDuelsSnapshot] = await Promise.all([
            transaction.get(roomRef),
            transaction.get(duelRef),
            transaction.get(secretRef),
            transaction.get(duelsQuery)
        ]);
        if (!roomSnapshot.exists || !duelSnapshot.exists || !secretSnapshot.exists) {
            throw new HttpsError("not-found", "Il duello non è più disponibile.");
        }

        const game = roomSnapshot.data();
        const duel = duelSnapshot.data();
        if (!(duel.participantUids || []).includes(auth.uid)) {
            throw new HttpsError("permission-denied", "Non sei stato selezionato per questo duello.");
        }
        if (duel.status !== "active" || game.duelActiveId !== duelId) {
            return { status: duel.status };
        }
        if (duel.expiresAt.toMillis() <= Date.now()) {
            const targetNumber = secretSnapshot.data().targetNumber;
            transaction.update(duelRef, { status: "expired", targetNumber });
            transaction.set(hostViewRef, { status: "expired", targetNumber }, { merge: true });
            transaction.update(roomRef, { duelActiveId: null });
            return { status: "expired" };
        }
        if (!(duel.options || []).includes(answer)) {
            throw new HttpsError("invalid-argument", "Scegli uno dei tre numeri mostrati.");
        }

        const answersByUid = { ...(duel.answersByUid || {}) };
        if (Object.hasOwn(answersByUid, auth.uid)) {
            throw new HttpsError("already-exists", "Hai già inviato la tua risposta.");
        }
        answersByUid[auth.uid] = answer;

        const targetNumber = secretSnapshot.data().targetNumber;
        const isCorrect = answer === targetNumber;
        const bothAnswered = duel.participantUids.every(uid => Object.hasOwn(answersByUid, uid));
        const status = isCorrect ? "won" : bothAnswered ? "missed" : "active";
        const updatedDuel = {
            ...duel,
            answersByUid,
            status,
            ...(status !== "active" ? { targetNumber } : {}),
            ...(isCorrect ? { winnerUid: auth.uid } : {}),
            ...(status === "missed" ? { winnerUid: null } : {})
        };

        if (status === "active") {
            transaction.update(duelRef, { answersByUid });
            return { status, answered: true };
        }

        const allDuels = getDuelSnapshotsData(allDuelsSnapshot).map(entry =>
            entry.id === duelId ? { id: duelId, ...updatedDuel } : entry
        );
        const ledger = replayDuelLedger(
            game.players || [],
            game.host,
            allDuels,
            centsFromCurrency(game.cardCost)
        );
        for (const entry of allDuels) {
            if (entry.status === "won") {
                transaction.update(roomRef.collection("duels").doc(entry.id), {
                    ...(entry.id === duelId ? {
                        answersByUid,
                        status,
                        targetNumber,
                        winnerUid: auth.uid
                    } : {}),
                    transferCents: ledger.transferCentsByDuelId[entry.id] || 0
                });
            } else if (entry.id === duelId) {
                transaction.update(roomRef.collection("duels").doc(entry.id), {
                    answersByUid,
                    status,
                    targetNumber,
                    winnerUid: null
                });
            }
        }
        transaction.set(hostViewRef, {
            status,
            targetNumber,
            transferCents: ledger.transferCentsByDuelId[duelId] || 0,
            ...(isCorrect ? { winnerUid: auth.uid, winnerName: duel.participantNames[duel.participantUids.indexOf(auth.uid)] } : {}),
            ...(status === "missed" ? { winnerUid: null, winnerName: null } : {})
        }, { merge: true });
        transaction.update(roomRef, {
            duelActiveId: null,
            duelBalances: makeBalancesMap(ledger.balancesCents),
            duelReserveCents: ledger.reserveCents
        });

        return { status, winnerUid: isCorrect ? auth.uid : null, targetNumber };
    });
});

export const finishDuel = onCall(async request => {
    const auth = requireAuth(request);
    const roomId = getRoomId(request.data);
    const duelId = request.data?.duelId;
    if (typeof duelId !== "string" || !/^draw-\d+-\d+$/.test(duelId)) {
        throw new HttpsError("invalid-argument", "Duello non valido.");
    }

    const roomRef = db.collection("games").doc(roomId);
    const duelRef = roomRef.collection("duels").doc(duelId);
    const secretRef = roomRef.collection("duelSecrets").doc(duelId);
    const hostViewRef = roomRef.collection("duelHostViews").doc(duelId);
    const duelsQuery = roomRef.collection("duels").orderBy("drawIndex");

    return db.runTransaction(async transaction => {
        const [roomSnapshot, duelSnapshot, secretSnapshot, allDuelsSnapshot] = await Promise.all([
            transaction.get(roomRef),
            transaction.get(duelRef),
            transaction.get(secretRef),
            transaction.get(duelsQuery)
        ]);
        if (!roomSnapshot.exists || !duelSnapshot.exists || !secretSnapshot.exists) {
            throw new HttpsError("not-found", "Il duello non è più disponibile.");
        }

        const game = roomSnapshot.data();
        const duel = duelSnapshot.data();
        if (!duel.participantUids?.includes(auth.uid) && game.host !== auth.uid) {
            throw new HttpsError("permission-denied", "Non puoi chiudere questo duello.");
        }
        if (duel.status !== "active" || game.duelActiveId !== duelId) {
            return { status: duel.status };
        }
        if (duel.expiresAt.toMillis() > Date.now()) {
            return {
                status: "active",
                retryAfterMs: duel.expiresAt.toMillis() - Date.now()
            };
        }

        const targetNumber = secretSnapshot.data().targetNumber;
        transaction.update(duelRef, { status: "expired", targetNumber });
        transaction.set(hostViewRef, { status: "expired", targetNumber }, { merge: true });

        const allDuels = getDuelSnapshotsData(allDuelsSnapshot).map(entry =>
            entry.id === duelId ? { ...entry, status: "expired", targetNumber } : entry
        );
        const ledger = replayDuelLedger(
            game.players || [],
            game.host,
            allDuels,
            centsFromCurrency(game.cardCost)
        );
        transaction.update(roomRef, {
            duelActiveId: null,
            duelBalances: makeBalancesMap(ledger.balancesCents),
            duelReserveCents: ledger.reserveCents
        });

        return { status: "expired", targetNumber };
    });
});
