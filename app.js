import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { getAuth, signInWithPopup, GoogleAuthProvider, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { getFirestore, doc, setDoc, getDoc, updateDoc, arrayUnion, onSnapshot, collection, query, where, limit, runTransaction, serverTimestamp, Timestamp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { calculatePrizeAmounts, PRIZE_ORDER, splitPrizeAmount } from "./prizes.js";
import { openingDuelBalanceCents, replayDuelLedger } from "./duel-ledger.js";
import { getDuelOutcome } from "./duel-outcome.js";

const firebaseConfig = {
    apiKey: "AIzaSyBKHBssfqhV1yn6R7s-I7qE9SvB2rVUmO8",
    authDomain: "tombola-e6383.firebaseapp.com",
    projectId: "tombola-e6383",
    storageBucket: "tombola-e6383.firebasestorage.app",
    messagingSenderId: "687747219606",
    appId: "1:687747219606:web:7a1d7afe65e04042c082b7",
    measurementId: "G-6LPCHK57B1"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const provider = new GoogleAuthProvider();

let currentRoom = null;
let isHost = false;
let isClosingRoom = false;
let lastDrawnLength = 0;
let lastWinnerKey = "";
let duelStartQueue = Promise.resolve();
let finalNumberSound = Promise.resolve();
let duelUnsubscribers = [];
let duelCountdownInterval = null;
let duelCloseTimeout = null;
let displayedDuelId = null;
let answeredDuelId = null;
let finishRequestedDuelId = null;
const DUEL_DURATION_MS = 8000;

const BOARD_BLOCKS = [
    [1,2,3,4,5, 11,12,13,14,15, 21,22,23,24,25],
    [6,7,8,9,10, 16,17,18,19,20, 26,27,28,29,30],
    [31,32,33,34,35, 41,42,43,44,45, 51,52,53,54,55],
    [36,37,38,39,40, 46,47,48,49,50, 56,57,58,59,60],
    [61,62,63,64,65, 71,72,73,74,75, 81,82,83,84,85],
    [66,67,68,69,70, 76,77,78,79,80, 86,87,88,89,90]
];

// --- AUTH ---
onAuthStateChanged(auth, (user) => {
    if (user) {
        document.getElementById('user-name').innerText = user.displayName.split(' ')[0];
        showScreen('screen-menu');
        listenToLobby();
        checkActiveSession();
    } else {
        showScreen('screen-auth');
    }
});

async function checkActiveSession() {
    const saved = localStorage.getItem('activeRoom');
    if (saved) {
        try {
            const snap = await getDoc(doc(db, "games", saved));
            if (snap.exists() && snap.data().status !== "finished") {
                const qty = localStorage.getItem(`cards_${saved}`) || 1;
                await joinGame(saved, parseInt(qty), true);
            } else {
                localStorage.removeItem('activeRoom');
            }
        } catch (e) { console.error(e); }
    }
}

// --- UI PREMI & ECONOMIA ---
function totalPotCents(data) {
    return Math.round((data.cardCost || 0) * 100) * (data.totalCardsSold || 0);
}

function classicPrizePot(data) {
    return Math.max(0, totalPotCents(data) - (data.duelReserveCents || 0)) / 100;
}

function updatePrizeUI(data) {
    const totalPot = totalPotCents(data) / 100;
    document.getElementById('total-pot').innerText = `€${totalPot.toFixed(2)}`;
    document.getElementById('duel-fund').innerText =
        `€${((data.duelReserveCents || 0) / 100).toFixed(2)}`;

    const container = document.getElementById('prizes-list');
    if (!container) return;
    container.innerHTML = '';

    const prizeAmounts = calculatePrizeAmounts(classicPrizePot(data));

    PRIZE_ORDER.forEach((p, i) => {
        const val = prizeAmounts[p].toFixed(2);
        const div = document.createElement('div');
        div.className = `prize-item ${data.currentPrizeIndex === i ? 'active' : ''}`;
        div.innerHTML = `<label>${p}</label><span>€${val}</span>`;
        container.appendChild(div);
    });
}

function updatePlayersList(gameData) {
    const players = gameData.players || [];
    const container = document.getElementById('players-list');
    container.innerHTML = '<h4>Giocatori:</h4>';

    const prizeAmounts = calculatePrizeAmounts(classicPrizePot(gameData));

    players.forEach(p => {
        const prizeWon = calculatePlayerTotalWon(p.name, gameData.winners || {}, prizeAmounts);
        const duelBalance = (gameData.duelBalances?.[p.uid] || 0) / 100;
        const totalWon = prizeWon + duelBalance;
        const div = document.createElement('div');
        div.className = 'player-item';
        div.innerHTML = `${p.name} <span>(${p.cards} cartelle) - Premi: €${prizeWon.toFixed(2)} · Duello: €${duelBalance.toFixed(2)} · Totale: €${totalWon.toFixed(2)}</span>`;
        container.appendChild(div);
    });
}

function calculatePlayerTotalWon(playerName, winners, prizeAmounts) {
    let total = 0;
    PRIZE_ORDER.forEach(prize => {
        const prizeWinners = winners[prize] || [];
        const winnerIndex = prizeWinners.indexOf(playerName);
        if (winnerIndex !== -1) {
            total += splitPrizeAmount(prizeAmounts[prize], prizeWinners)[winnerIndex].amount;
        }
    });
    return total;
}

// --- LOGICA DI GIOCO ---
function initBoard() {
    const grid = document.getElementById('main-board-grid');
    grid.innerHTML = '';
    BOARD_BLOCKS.forEach((blockNumbers) => {
        const blockDiv = document.createElement('div');
        blockDiv.className = 'board-card-block';
        const sortedNums = [...blockNumbers].sort((a,b) => a-b);
        sortedNums.forEach(num => {
            const cell = document.createElement('div');
            cell.className = 'b-cell';
            cell.id = `b-${num}`;
            cell.innerText = num;
            blockDiv.appendChild(cell);
        });
        grid.appendChild(blockDiv);
    });
}

function addBlockToggles(data) {
    const container = document.createElement('div');
    container.id = 'block-toggles';
    container.innerHTML = '<h4>Cartelle Attive:</h4>';
    for(let i=0; i<6; i++) {
        const label = document.createElement('label');
        label.innerHTML = `<input type="checkbox" data-block="${i}" ${data.activeBlocks.includes(i) ? 'checked' : ''}> Cartella ${i+1}`;
        container.appendChild(label);
    }
    document.getElementById('main-board-grid').after(container);
    // Add listeners
    container.querySelectorAll('input').forEach(input => {
        input.addEventListener('change', async () => {
            const activeBlocks = Array.from(container.querySelectorAll('input:checked'))
                .map(checkbox => parseInt(checkbox.getAttribute('data-block')));
            try {
                await updateHostActiveBlocks(activeBlocks);
            } catch(error) {
                input.checked = !input.checked;
                showAppError("Non è stato possibile aggiornare le cartelle attive.", error);
            }
        });
    });
}

function updateBlockToggles(activeBlocks) {
    const toggles = document.querySelectorAll('#block-toggles input');
    toggles.forEach((input, i) => {
        input.checked = activeBlocks.includes(i);
    });
}

function showAppError(message, error) {
    document.getElementById('room-error-title').textContent = "Ops, qualcosa è andato storto";
    document.getElementById('room-error-message').textContent = message;
    document.getElementById('room-error-details').textContent =
        error instanceof Error ? error.message : String(error || "Errore sconosciuto");
    document.getElementById('room-error-overlay').classList.remove('hidden');
}

function stopDuelTimers() {
    if(duelCountdownInterval) clearInterval(duelCountdownInterval);
    if(duelCloseTimeout) clearTimeout(duelCloseTimeout);
    duelCountdownInterval = null;
    duelCloseTimeout = null;
}

function getDuelId(drawIndex, drawNumber) {
    return `draw-${drawIndex}-${drawNumber}`;
}

function getDuelEntries(roomId, drawn) {
    return drawn.flatMap((number, index) => {
        if(number % 10 !== 0) return [];
        const id = getDuelId(index + 1, number);
        return [{
            id,
            drawIndex: index + 1,
            ref: doc(db, "games", roomId, "duels", id)
        }];
    });
}

function chooseRandom(items, count) {
    const shuffled = [...items];
    for(let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled.slice(0, count);
}

function makeBalancesMap(balancesCents) {
    return Object.fromEntries(
        Object.entries(balancesCents).map(([uid, cents]) => [uid, cents])
    );
}

async function joinRoom(roomId, quantity) {
    if(!Number.isInteger(quantity) || quantity < 1 || quantity > 6) {
        throw new Error("Scegli da 1 a 6 cartelle.");
    }

    const roomRef = doc(db, "games", roomId);
    return runTransaction(db, async transaction => {
        const roomSnapshot = await transaction.get(roomRef);
        if(!roomSnapshot.exists()) throw new Error("La stanza non esiste più.");

        const game = roomSnapshot.data();
        if(game.status !== "playing") throw new Error("La partita non è aperta.");
        if(game.host === auth.currentUser.uid) throw new Error("L'host non può entrare come partecipante.");

        const players = game.players || [];
        let playerIndex = players.findIndex(player => player.uid === auth.currentUser.uid);
        if(playerIndex === -1) {
            const legacyMatches = players
                .map((player, index) => ({ player, index }))
                .filter(({ player }) => !player.uid && player.name === auth.currentUser.displayName);
            if(legacyMatches.length > 1) throw new Error("Non riesco a identificare la tua vecchia iscrizione.");
            if(legacyMatches.length === 1) playerIndex = legacyMatches[0].index;
        }

        const alreadyJoined = playerIndex !== -1;
        const updatedPlayers = [...players];
        const player = alreadyJoined
            ? { ...players[playerIndex], uid: auth.currentUser.uid }
            : { uid: auth.currentUser.uid, name: auth.currentUser.displayName, cards: quantity };
        if(alreadyJoined) updatedPlayers[playerIndex] = player;
        else updatedPlayers.push(player);

        const duelBalances = { ...(game.duelBalances || {}) };
        if(!Object.hasOwn(duelBalances, auth.currentUser.uid)) {
            duelBalances[auth.currentUser.uid] = openingDuelBalanceCents(
                player,
                game.host,
                Math.round((game.cardCost || 0) * 100)
            );
        }
        const duelReserveCents = Object.values(duelBalances)
            .reduce((total, balance) => total + Number(balance || 0), 0);
        const totalCardsSold = (game.activeBlocks || []).length + updatedPlayers.reduce(
            (total, entry) => total + (entry.uid === game.host ? 0 : (entry.cards || 0)),
            0
        );

        transaction.update(roomRef, {
            players: updatedPlayers,
            totalCardsSold,
            duelBalances,
            duelReserveCents
        });
        return { alreadyJoined, quantity: player.cards || quantity };
    });
}

async function updateHostActiveBlocks(activeBlocks) {
    if(
        !Array.isArray(activeBlocks) ||
        activeBlocks.some(index => !Number.isInteger(index) || index < 0 || index > 5) ||
        new Set(activeBlocks).size !== activeBlocks.length
    ) {
        throw new Error("Selezione cartelle non valida.");
    }

    const roomRef = doc(db, "games", currentRoom);
    return runTransaction(db, async transaction => {
        const roomSnapshot = await transaction.get(roomRef);
        if(!roomSnapshot.exists()) throw new Error("La stanza non esiste più.");
        const game = roomSnapshot.data();
        if(game.host !== auth.currentUser.uid) throw new Error("Solo l'host può cambiare le cartelle attive.");

        const hostName = auth.currentUser.displayName;
        const hasHostUid = (game.players || []).some(player => player.uid === auth.currentUser.uid);
        const hostEntries = (game.players || []).filter(player => hasHostUid
            ? player.uid === auth.currentUser.uid
            : !player.uid && player.name === hostName
        );
        if(hostEntries.length > 1) throw new Error("Non riesco a identificare la cartella dell'host.");

        const players = (game.players || []).map(player =>
            player.uid === auth.currentUser.uid || (!hasHostUid && !player.uid && player.name === hostName)
                ? { ...player, uid: auth.currentUser.uid, cards: activeBlocks.length }
                : player
        );
        if(hostEntries.length === 0) {
            players.push({ uid: auth.currentUser.uid, name: hostName, cards: activeBlocks.length });
        }
        const totalCardsSold = activeBlocks.length + players.reduce(
            (total, player) => total + (player.uid === auth.currentUser.uid ? 0 : (player.cards || 0)),
            0
        );
        transaction.update(roomRef, { activeBlocks, players, totalCardsSold });
        return { totalCardsSold };
    });
}

async function leaveRoom(roomId) {
    const roomRef = doc(db, "games", roomId);
    return runTransaction(db, async transaction => {
        const roomSnapshot = await transaction.get(roomRef);
        if(!roomSnapshot.exists()) return { alreadyLeft: true };

        const game = roomSnapshot.data();
        if(game.host === auth.currentUser.uid) throw new Error("L'host può solo chiudere la stanza.");

        const players = game.players || [];
        let playerIndex = players.findIndex(player => player.uid === auth.currentUser.uid);
        if(playerIndex === -1) {
            const legacyIndexes = players
                .map((player, index) => ({ player, index }))
                .filter(({ player }) => !player.uid && player.name === auth.currentUser.displayName)
                .map(({ index }) => index);
            if(legacyIndexes.length > 1) throw new Error("Non riesco a identificare il partecipante.");
            if(legacyIndexes.length === 1) playerIndex = legacyIndexes[0];
        }
        if(playerIndex === -1) return { alreadyLeft: true };

        const player = players[playerIndex];
        const updatedPlayers = players.filter((_, index) => index !== playerIndex);
        const hostName = players.find(entry => entry.uid === game.host)?.name
            || players.find(entry => !entry.uid)?.name;
        const totalParticipantCards = updatedPlayers.reduce((total, entry) => {
            const isHost = entry.uid === game.host || (!entry.uid && entry.name === hostName);
            return total + (isHost ? 0 : (entry.cards || 0));
        }, 0);
        const duelEntries = getDuelEntries(roomId, game.drawn || []);
        const duelSnapshots = await Promise.all(duelEntries.map(entry => transaction.get(entry.ref)));
        const duels = duelSnapshots
            .map((snapshot, index) => snapshot.exists()
                ? { id: duelEntries[index].id, ref: duelEntries[index].ref, ...snapshot.data() }
                : null)
            .filter(Boolean);
        const voidedDuels = player.uid
            ? duels.filter(duel => (duel.participantUids || []).includes(auth.currentUser.uid))
            : [];
        const adjustedDuels = duels.map(duel =>
            voidedDuels.some(voided => voided.id === duel.id)
                ? { ...duel, status: "void", winnerUid: null, transferCents: 0 }
                : duel
        );
        const ledger = replayDuelLedger(
            updatedPlayers,
            game.host,
            adjustedDuels,
            Math.round((game.cardCost || 0) * 100)
        );

        transaction.update(roomRef, {
            players: updatedPlayers,
            totalCardsSold: (game.activeBlocks || []).length + totalParticipantCards,
            duelBalances: makeBalancesMap(ledger.balancesCents),
            duelReserveCents: ledger.reserveCents,
            ...(voidedDuels.some(duel => duel.id === game.duelActiveId) ? { duelActiveId: null } : {})
        });
        for(const duel of duels) {
            if((duel.participantUids || []).includes(auth.currentUser.uid)) {
                transaction.update(duel.ref, {
                    status: "void",
                    winnerUid: null,
                    transferCents: 0,
                    targetNumber: null,
                    voidedAt: serverTimestamp()
                });
                transaction.delete(doc(db, "games", roomId, "duelSecrets", duel.id));
                transaction.set(doc(db, "games", roomId, "duelHostViews", duel.id), {
                    status: "void",
                    winnerUid: null,
                    winnerName: null,
                    targetNumber: null
                }, { merge: true });
            } else if(duel.status === "won") {
                transaction.update(duel.ref, {
                    transferCents: ledger.transferCentsByDuelId[duel.id] || 0
                });
            }
        }
        return { alreadyLeft: false };
    });
}

async function closeRoom(roomId) {
    const roomRef = doc(db, "games", roomId);
    return runTransaction(db, async transaction => {
        const roomSnapshot = await transaction.get(roomRef);
        if(!roomSnapshot.exists()) return { alreadyClosed: true };
        const game = roomSnapshot.data();
        if(game.host !== auth.currentUser.uid) throw new Error("Solo l'host può chiudere la stanza.");

        for(const entry of getDuelEntries(roomId, game.drawn || [])) {
            transaction.delete(entry.ref);
            transaction.delete(doc(db, "games", roomId, "duelSecrets", entry.id));
            transaction.delete(doc(db, "games", roomId, "duelHostViews", entry.id));
        }
        transaction.delete(roomRef);
        return { alreadyClosed: false };
    });
}

async function startDuelForDraw(roomId, drawIndex, drawNumber) {
    const roomRef = doc(db, "games", roomId);
    const duelId = getDuelId(drawIndex, drawNumber);
    const duelRef = doc(db, "games", roomId, "duels", duelId);
    const secretRef = doc(db, "games", roomId, "duelSecrets", duelId);
    const hostViewRef = doc(db, "games", roomId, "duelHostViews", duelId);

    return runTransaction(db, async transaction => {
        const roomSnapshot = await transaction.get(roomRef);
        if(!roomSnapshot.exists()) return;
        const game = roomSnapshot.data();
        const drawn = game.drawn || [];
        if(
            game.host !== auth.currentUser.uid ||
            game.status !== "playing" ||
            drawn[drawIndex - 1] !== drawNumber ||
            drawNumber % 10 !== 0
        ) return;

        const duelSnapshot = await transaction.get(duelRef);
        if(duelSnapshot.exists()) return;

        let activeDuel = null;
        let activeSecret = null;
        let activeHostViewRef = null;
        if(game.duelActiveId) {
            const activeRef = doc(db, "games", roomId, "duels", game.duelActiveId);
            const activeSecretRef = doc(db, "games", roomId, "duelSecrets", game.duelActiveId);
            activeHostViewRef = doc(db, "games", roomId, "duelHostViews", game.duelActiveId);
            const [activeSnapshot, secretSnapshot] = await Promise.all([
                transaction.get(activeRef),
                transaction.get(activeSecretRef),
                transaction.get(activeHostViewRef)
            ]);
            activeDuel = activeSnapshot.exists() ? { ref: activeRef, ...activeSnapshot.data() } : null;
            activeSecret = secretSnapshot.exists() ? secretSnapshot.data() : null;
        }

        const now = Date.now();
        const duelBalances = { ...(game.duelBalances || {}) };
        for(const player of game.players || []) {
            if(player.uid && player.uid !== game.host && !Object.hasOwn(duelBalances, player.uid)) {
                duelBalances[player.uid] = openingDuelBalanceCents(
                    player,
                    game.host,
                    Math.round((game.cardCost || 0) * 100)
                );
            }
        }
        const duelReserveCents = Object.values(duelBalances)
            .reduce((total, balance) => total + Number(balance || 0), 0);
        const rootUpdate = {
            duelBalances,
            duelReserveCents
        };

        if(
            activeDuel?.status === "preparing" ||
            (activeDuel?.status === "active" && activeDuel.expiresAt?.toMillis() > now)
        ) {
            transaction.set(duelRef, {
                drawIndex,
                drawNumber,
                participantUids: [],
                participantNames: [],
                options: [],
                status: "skipped",
                skipReason: "another-duel-active",
                createdAt: serverTimestamp()
            });
            transaction.update(roomRef, rootUpdate);
            return;
        }
        if(activeDuel?.status === "active") {
            transaction.update(activeDuel.ref, {
                status: "expired",
                targetNumber: activeSecret?.targetNumber ?? null
            });
            transaction.set(activeHostViewRef, {
                status: "expired",
                targetNumber: activeSecret?.targetNumber ?? null
            }, { merge: true });
        }

        const eligiblePlayers = (game.players || []).filter(player =>
            player.uid && player.uid !== game.host && (player.cards || 0) > 0
        );
        const availableNumbers = Array.from({ length: 90 }, (_, index) => index + 1)
            .filter(number => !drawn.includes(number));
        if(eligiblePlayers.length < 2 || availableNumbers.length < 3) {
            transaction.set(duelRef, {
                drawIndex,
                drawNumber,
                participantUids: [],
                participantNames: [],
                options: [],
                status: "skipped",
                skipReason: eligiblePlayers.length < 2 ? "not-enough-players" : "not-enough-numbers",
                createdAt: serverTimestamp()
            });
            if(game.duelActiveId) rootUpdate.duelActiveId = null;
            transaction.update(roomRef, rootUpdate);
            return;
        }

        const [first, second] = chooseRandom(eligiblePlayers, 2);
        const options = chooseRandom(availableNumbers, 3);
        const targetNumber = options[Math.floor(Math.random() * options.length)];
        const duelData = {
            drawIndex,
            drawNumber,
            participantUids: [first.uid, second.uid],
            participantNames: [first.name, second.name],
            options,
            status: "preparing",
            answersByUid: {},
            createdAt: serverTimestamp()
        };
        transaction.set(duelRef, duelData);
        transaction.set(secretRef, { targetNumber, createdAt: serverTimestamp() });
        transaction.set(hostViewRef, {
            drawIndex,
            drawNumber,
            participantNames: [first.name, second.name],
            options,
            targetNumber,
            status: "preparing",
            createdAt: serverTimestamp()
        });
        transaction.update(roomRef, { ...rootUpdate, duelActiveId: duelId });
    });
}

async function activateDuel(roomId, duelId) {
    const roomRef = doc(db, "games", roomId);
    const duelRef = doc(db, "games", roomId, "duels", duelId);
    const hostViewRef = doc(db, "games", roomId, "duelHostViews", duelId);

    return runTransaction(db, async transaction => {
        const [roomSnapshot, duelSnapshot] = await Promise.all([
            transaction.get(roomRef),
            transaction.get(duelRef)
        ]);
        if(!roomSnapshot.exists() || !duelSnapshot.exists()) return false;
        if(
            roomSnapshot.data().host !== auth.currentUser.uid ||
            roomSnapshot.data().duelActiveId !== duelId ||
            duelSnapshot.data().status !== "preparing"
        ) return false;

        const expiresAt = Timestamp.fromMillis(Date.now() + DUEL_DURATION_MS);
        transaction.update(duelRef, { status: "active", expiresAt });
        transaction.update(hostViewRef, { status: "active", expiresAt });
        return true;
    });
}

async function submitDuelAnswer(duelId, answer) {
    const roomRef = doc(db, "games", currentRoom);
    const duelRef = doc(db, "games", currentRoom, "duels", duelId);
    return runTransaction(db, async transaction => {
        const [roomSnapshot, duelSnapshot] = await Promise.all([
            transaction.get(roomRef),
            transaction.get(duelRef)
        ]);
        if(!roomSnapshot.exists() || !duelSnapshot.exists()) throw new Error("Il duello non è più disponibile.");

        const game = roomSnapshot.data();
        const duel = duelSnapshot.data();
        const uid = auth.currentUser.uid;
        if(!(duel.participantUids || []).includes(uid)) throw new Error("Non sei stato selezionato per questo duello.");
        if(duel.status !== "active" || game.duelActiveId !== duelId) throw new Error("Il duello è già terminato.");
        if(duel.expiresAt.toMillis() <= Date.now()) throw new Error("Il tempo per rispondere è scaduto.");
        if(!(duel.options || []).includes(answer)) throw new Error("Risposta non valida.");
        if(Object.hasOwn(duel.answersByUid || {}, uid)) throw new Error("Hai già inviato la risposta.");

        transaction.update(duelRef, {
            answersByUid: {
                ...(duel.answersByUid || {}),
                [uid]: { answer, submittedAt: serverTimestamp() }
            }
        });
    });
}

async function resolveDuel(duelId) {
    const roomRef = doc(db, "games", currentRoom);
    const duelRef = doc(db, "games", currentRoom, "duels", duelId);
    const secretRef = doc(db, "games", currentRoom, "duelSecrets", duelId);
    const hostViewRef = doc(db, "games", currentRoom, "duelHostViews", duelId);

    return runTransaction(db, async transaction => {
        const roomSnapshot = await transaction.get(roomRef);
        if(!roomSnapshot.exists()) return false;
        const game = roomSnapshot.data();
        if(game.host !== auth.currentUser.uid) throw new Error("Solo l'host può concludere il duello.");
        const duelEntries = getDuelEntries(currentRoom, game.drawn || []);
        const duelSnapshots = await Promise.all(duelEntries.map(entry => transaction.get(entry.ref)));
        const secretSnapshot = await transaction.get(secretRef);
        const hostViewSnapshot = await transaction.get(hostViewRef);
        const currentSnapshot = duelSnapshots[duelEntries.findIndex(entry => entry.id === duelId)];
        if(!currentSnapshot?.exists() || !secretSnapshot.exists()) return false;

        const duel = currentSnapshot.data();
        if(duel.status !== "active" || game.duelActiveId !== duelId) return false;
        const targetNumber = secretSnapshot.data().targetNumber;
        const outcome = getDuelOutcome(duel, targetNumber);
        if(!outcome) return false;
        const { winnerUid, status } = outcome;
        const duels = duelSnapshots.flatMap((snapshot, index) =>
            snapshot.exists()
                ? [{ id: duelEntries[index].id, ...snapshot.data() }]
                : []
        ).map(entry => entry.id === duelId
            ? { ...entry, status, winnerUid, targetNumber }
            : entry
        );
        const ledger = replayDuelLedger(
            game.players || [],
            game.host,
            duels,
            Math.round((game.cardCost || 0) * 100)
        );
        for(const entry of duels) {
            if(entry.status === "won") {
                transaction.update(doc(db, "games", currentRoom, "duels", entry.id), {
                    ...(entry.id === duelId ? { status, winnerUid, targetNumber } : {}),
                    transferCents: ledger.transferCentsByDuelId[entry.id] || 0
                });
            } else if(entry.id === duelId) {
                transaction.update(duelRef, { status, winnerUid, targetNumber });
            }
        }

        const winnerIndex = (duel.participantUids || []).indexOf(winnerUid);
        transaction.set(hostViewRef, {
            status,
            targetNumber,
            transferCents: ledger.transferCentsByDuelId[duelId] || 0,
            winnerUid,
            winnerName: winnerUid ? duel.participantNames[winnerIndex] : null
        }, { merge: hostViewSnapshot.exists() });
        transaction.update(roomRef, {
            duelActiveId: null,
            duelBalances: makeBalancesMap(ledger.balancesCents),
            duelReserveCents: ledger.reserveCents
        });
        return true;
    });
}

async function finishDuel(duelId) {
    const finished = await resolveDuel(duelId);
    if(!finished) {
        setTimeout(() => {
            if(displayedDuelId === duelId) finishRequestedDuelId = null;
        }, 1000);
    }
}

function renderDuel(duel, hostView = false) {
    const overlay = document.getElementById('duel-overlay');
    const hostTarget = document.getElementById('duel-host-target');
    const targetNumber = document.getElementById('duel-target-number');
    const playerOptions = document.getElementById('duel-player-options');
    const optionsContainer = document.getElementById('duel-options');
    const statusElement = document.getElementById('duel-status');
    const isNewDuel = displayedDuelId !== duel.id;

    if(
        duel.status !== "active" &&
        duel.status !== "preparing" &&
        displayedDuelId !== duel.id
    ) return;
    if(isNewDuel) {
        stopDuelTimers();
        displayedDuelId = duel.id;
        answeredDuelId = null;
        finishRequestedDuelId = null;
    }

    document.getElementById('duel-title').textContent = "DUELLO DEL DECIMO";
    document.getElementById('duel-message').textContent =
        `${duel.participantNames.join(" contro ")} · estrazione ${duel.drawNumber}`;

    hostTarget.classList.toggle('hidden', !hostView);
    playerOptions.classList.toggle('hidden', hostView);
    if(hostView) {
        if(duel.status === "preparing" && isNewDuel) targetNumber.textContent = "";
        else if(duel.status !== "preparing") targetNumber.textContent = duel.targetNumber;
    } else {
        optionsContainer.replaceChildren();
        const alreadyAnswered = Object.hasOwn(duel.answersByUid || {}, auth.currentUser.uid);
        for(const number of duel.options) {
            const button = document.createElement('button');
            button.className = 'duel-option';
            button.type = 'button';
            button.textContent = number;
            button.disabled = duel.status !== "active" || alreadyAnswered || answeredDuelId === duel.id;
            button.addEventListener('click', async () => {
                if(answeredDuelId === duel.id) return;
                answeredDuelId = duel.id;
                optionsContainer.querySelectorAll('button').forEach(option => { option.disabled = true; });
                statusElement.textContent = "Risposta inviata, attendi il risultato…";
                try {
                    await submitDuelAnswer(duel.id, number);
                } catch(error) {
                    answeredDuelId = null;
                    optionsContainer.querySelectorAll('button').forEach(option => { option.disabled = false; });
                    showAppError("Non è stato possibile inviare la risposta al duello.", error);
                }
            });
            optionsContainer.appendChild(button);
        }
    }

    const countdown = document.getElementById('duel-countdown');
    if(hostView && duel.status === "preparing") {
        statusElement.textContent = "Estrazione del numero misterioso...";
        countdown.textContent = "";
        overlay.classList.remove('hidden');
        if(isNewDuel) {
            animateNumberDisplay(targetNumber, duel.targetNumber)
                .then(() => activateDuel(currentRoom, duel.id))
                .catch(error => showAppError("Non è stato possibile rivelare il numero del duello.", error));
        }
        return;
    }

    if(duel.status === "active") {
        statusElement.textContent = hostView
            ? `Sfida in corso: ${duel.participantNames.join(" e ")}`
            : Object.hasOwn(duel.answersByUid || {}, auth.currentUser.uid)
                ? "Risposta inviata, attendi l'avversario."
                : "Tocca il numero corretto il più velocemente possibile!";

        const expiresAt = duel.expiresAt?.toMillis?.() || Date.now();
        const updateCountdown = () => {
            const secondsLeft = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
            countdown.textContent = `Tempo: ${secondsLeft}`;
            if(secondsLeft === 0 && finishRequestedDuelId !== duel.id) {
                finishRequestedDuelId = duel.id;
                finishDuel(duel.id).catch(error => {
                    console.error("Errore durante la chiusura del duello:", error);
                    setTimeout(() => {
                        if(displayedDuelId === duel.id) finishRequestedDuelId = null;
                    }, 1500);
                });
            }
        };
        updateCountdown();
        if(duelCountdownInterval) clearInterval(duelCountdownInterval);
        duelCountdownInterval = setInterval(updateCountdown, 250);
        overlay.classList.remove('hidden');
        return;
    }

    countdown.textContent = "";
    if(duel.status === "won") {
        const winnerName = duel.winnerName
            || duel.participantNames[duel.participantUids.indexOf(duel.winnerUid)];
        const transfer = ((duel.transferCents || 0) / 100).toFixed(2);
        statusElement.textContent =
            `${winnerName} vince €${transfer}! Il numero era ${duel.targetNumber}.`;
    } else if(duel.status === "void") {
        statusElement.textContent = "Duello annullato: un partecipante ha abbandonato la stanza.";
    } else {
        statusElement.textContent = duel.status === "missed"
            ? `Nessuna risposta corretta. Il numero era ${duel.targetNumber}.`
            : `Tempo scaduto. Il numero era ${duel.targetNumber}.`;
    }
    if(duelCountdownInterval) clearInterval(duelCountdownInterval);
    duelCountdownInterval = null;
    overlay.classList.remove('hidden');
    if(!duelCloseTimeout) {
        duelCloseTimeout = setTimeout(() => {
            overlay.classList.add('hidden');
            displayedDuelId = null;
            duelCloseTimeout = null;
        }, 5000);
    }
}

function listenToDuels() {
    duelUnsubscribers.forEach(unsubscribe => unsubscribe());
    duelUnsubscribers = [];
    stopDuelTimers();
    displayedDuelId = null;

    if(!currentRoom) return;
    if(isHost) {
        const hostViewsUnsubscribe = onSnapshot(collection(db, "games", currentRoom, "duelHostViews"), snapshot => {
            const latest = snapshot.docs
                .map(duelSnapshot => ({ id: duelSnapshot.id, ...duelSnapshot.data() }))
                .sort((a, b) => b.drawIndex - a.drawIndex)[0];
            if(latest?.status === "active" || latest?.status === "preparing" || latest?.id === displayedDuelId) {
                renderDuel(latest, true);
            }
        }, error => showAppError("Non è stato possibile ascoltare il duello.", error));
        const duelsUnsubscribe = onSnapshot(collection(db, "games", currentRoom, "duels"), snapshot => {
            for(const duelSnapshot of snapshot.docs) {
                const duel = { id: duelSnapshot.id, ...duelSnapshot.data() };
                const hasAnswers = Object.keys(duel.answersByUid || {}).length > 0;
                const expired = duel.expiresAt?.toMillis?.() <= Date.now();
                if(duel.status === "active" && (hasAnswers || expired)) {
                    resolveDuel(duel.id).catch(error =>
                        showAppError("Non è stato possibile concludere il duello.", error)
                    );
                }
            }
        }, error => showAppError("Non è stato possibile ascoltare le risposte del duello.", error));
        duelUnsubscribers.push(hostViewsUnsubscribe, duelsUnsubscribe);
        return;
    }

    const participantQuery = query(
        collection(db, "games", currentRoom, "duels"),
        where("participantUids", "array-contains", auth.currentUser.uid)
    );
    const unsubscribe = onSnapshot(participantQuery, snapshot => {
        const latest = snapshot.docs
            .map(duelSnapshot => ({ id: duelSnapshot.id, ...duelSnapshot.data() }))
            .sort((a, b) => b.drawIndex - a.drawIndex)[0];
        if(latest?.status === "active" || latest?.id === displayedDuelId) {
            renderDuel(latest);
        }
    }, error => showAppError("Non è stato possibile ascoltare il duello.", error));
    duelUnsubscribers.push(unsubscribe);
}

function listenToGame() {
    onSnapshot(doc(db, "games", currentRoom), async (snap) => {
        const data = snap.data();
        if(!data || data.status === "finished") {
            if(!data && isHost && isClosingRoom) return;
            localStorage.removeItem('activeRoom');
            location.reload();
            return;
        }

        updatePrizeUI(data);
        document.getElementById('my-duel-balance').textContent =
            `Saldo duello: €${((data.duelBalances?.[auth.currentUser.uid] || 0) / 100).toFixed(2)}`;

        const serverDrawn = data.drawn || [];
        const lastNum = serverDrawn[serverDrawn.length - 1];

        if (serverDrawn.length > lastDrawnLength) {
            const previousDrawnLength = lastDrawnLength;
            lastDrawnLength = serverDrawn.length;
            await animateExtraction(lastNum);
            updateBoardUI(serverDrawn);
            if(isHost) {
                const roomId = currentRoom;
                for(let index = previousDrawnLength; index < serverDrawn.length; index++) {
                    if(serverDrawn[index] % 10 !== 0) continue;
                    const drawIndex = index + 1;
                    const drawNumber = serverDrawn[index];
                    duelStartQueue = duelStartQueue
                        .then(() => startDuelForDraw(roomId, drawIndex, drawNumber))
                        .catch(error => showAppError("Non è stato possibile avviare il duello.", error));
                }
            }
        } else {
            updateBoardUI(serverDrawn);
            document.getElementById('last-number').innerText = lastNum || "--";
        }

        handlePrizes(data);
        updatePlayersList(data);
        highlightActiveBlocks(data.activeBlocks || []);
    });
}

function animateExtraction(finalNumber) {
    return animateNumberDisplay(document.getElementById('last-number'), finalNumber);
}

function playNumberSound(fileName) {
    return new Promise(resolve => {
        const sound = new Audio(fileName);
        sound.addEventListener('ended', resolve, { once: true });
        sound.addEventListener('error', resolve, { once: true });
        const handleError = error => {
            console.warn(`Audio non riprodotto (${fileName}):`, error);
            resolve();
        };
        try {
            const playback = sound.play();
            if(playback?.catch) playback.catch(handleError);
        } catch(error) {
            handleError(error);
        }
    });
}

async function animateNumberDisplay(element, finalNumber) {
    if(isHost) await finalNumberSound;
    return new Promise(resolve => {
        element.classList.add('rolling');
        if(isHost) playNumberSound('extract.mp3');
        let count = 0;
        const max = 63; // 5 seconds at 80ms intervals
        const interval = setInterval(() => {
            element.innerText = Math.floor(Math.random() * 90) + 1;
            count++;
            if(count >= max) {
                clearInterval(interval);
                element.innerText = finalNumber;
                element.classList.remove('rolling');
                if(isHost) {
                    finalNumberSound = playNumberSound('final.mp3');
                }
                resolve();
            }
        }, 80);
    });
}

function updateBoardUI(drawnNumbers) {
    document.querySelectorAll('.cell-card.hit, .b-cell.drawn').forEach(el => el.classList.remove('hit', 'drawn'));
    drawnNumbers.forEach(n => {
        document.querySelectorAll(`.n-${n}`).forEach(el => el.classList.add('hit'));
        const bCell = document.getElementById(`b-${n}`);
        if(bCell) bCell.classList.add('drawn');
    });
}

async function handlePrizes(data) {
    const idx = data.currentPrizeIndex ?? 0;
    const prizeGoal = PRIZE_ORDER[idx];
    if (!prizeGoal) return;
    const winners = data.winners[prizeGoal] || [];

    const prizeAmounts = calculatePrizeAmounts(classicPrizePot(data));
    const totalPrizeVal = prizeAmounts[prizeGoal];

    let won = false;
    document.querySelectorAll('.tombola-card').forEach(c => {
        if(checkCardWin(c, prizeGoal)) won = true;
    });

    if(isHost && checkBoardWins(data.drawn || [], prizeGoal, data.activeBlocks || []) && !winners.includes(auth.currentUser.displayName)) {
        await updateDoc(doc(db, "games", currentRoom), { [`winners.${prizeGoal}`]: arrayUnion(auth.currentUser.displayName) });
    }

    if(won && !winners.includes(auth.currentUser.displayName)) {
        await updateDoc(doc(db, "games", currentRoom), { [`winners.${prizeGoal}`]: arrayUnion(auth.currentUser.displayName) });
    }

    const pAnnouncer = document.getElementById('prize-announcer');
    if (winners.length > 0) {
        pAnnouncer.innerHTML = `Vinti: €${totalPrizeVal.toFixed(2)} (${winners.join(', ')})`;
        pAnnouncer.style.background = "#10b981";
        
        showWinnerOverlay(prizeGoal, splitPrizeAmount(totalPrizeVal, winners));

        if(isHost && idx < 5) {
             setTimeout(async () => {
                 const snapCheck = await getDoc(doc(db, "games", currentRoom));
                 if(snapCheck.data().currentPrizeIndex === idx) {
                     await updateDoc(doc(db, "games", currentRoom), { currentPrizeIndex: idx + 1 });
                 }
             }, 8000);
        } else if(isHost && idx === 5 && prizeGoal === 'tombolino' && winners.length > 0) {
            // Fine partita - mostra classificone
            setTimeout(() => showFinalClassificone(data), 8000);
        }
    } else {
        pAnnouncer.innerHTML = `In palio: €${totalPrizeVal.toFixed(2)} (${prizeGoal.toUpperCase()})`;
        pAnnouncer.style.background = "";
    }
}

function showWinnerOverlay(prize, winnerShares) {
    const currentKey = `${prize}-${winnerShares.map(winner => winner.name).join('|')}`;
    if(lastWinnerKey === currentKey) return;
    lastWinnerKey = currentKey;

    if(isHost) {
        const winSound = new Audio('win.mp3');
        winSound.play();
    }

    const overlay = document.getElementById('winner-overlay');
    document.getElementById('win-title').innerText = prize.toUpperCase() + "!";
    const namesContainer = document.getElementById('win-names');
    namesContainer.replaceChildren();

    const total = winnerShares.reduce((sum, winner) => sum + winner.amount, 0);
    const totalLabel = document.createElement('div');
    totalLabel.style.cssText = "font-size: 1.5rem; font-weight: 800; margin-bottom: 10px;";
    totalLabel.textContent = `Premio totale: €${total.toFixed(2)}`;
    namesContainer.appendChild(totalLabel);

    const sharesList = document.createElement('div');
    sharesList.textContent = winnerShares
        .map(winner => `${winner.name}: €${winner.amount.toFixed(2)}`)
        .join(" · ");
    namesContainer.appendChild(sharesList);

    overlay.classList.remove('hidden');
    setTimeout(() => { overlay.classList.add('hidden'); }, 7000);
}

function showFinalClassificone(data) {
    const totalPot = totalPotCents(data) / 100;
    const prizeAmounts = calculatePrizeAmounts(classicPrizePot(data));

    // Crea lista completa dei giocatori con i totali vinti
    const players = data.players || [];
    const playerStats = players.map(p => ({
        name: p.name,
        totalWon: calculatePlayerTotalWon(p.name, data.winners || {}, prizeAmounts)
            + ((data.duelBalances?.[p.uid] || 0) / 100)
    }));

    // Ordina per importo vinto (decrescente)
    playerStats.sort((a, b) => b.totalWon - a.totalWon);

    // Crea HTML per il classificone
    let classificoneHTML = `
        <h2 style="color: #fbbf24; margin-bottom: 20px;">🏆 CLASSIFICA FINALE 🏆</h2>
        <div style="text-align: left; margin-bottom: 20px;">
    `;

    playerStats.forEach((player, index) => {
        const position = index + 1;
        const medal = position === 1 ? '🥇' : position === 2 ? '🥈' : position === 3 ? '🥉' : '🏅';
        classificoneHTML += `
            <div style="display: flex; justify-content: space-between; align-items: center; padding: 8px 0; border-bottom: 1px solid rgba(255,255,255,0.1);">
                <span>${medal} ${position}° ${player.name}</span>
                <span style="font-weight: bold; color: #fbbf24;">€${player.totalWon.toFixed(2)}</span>
            </div>
        `;
    });

    classificoneHTML += `
        </div>
        <div style="margin-top: 20px; padding-top: 20px; border-top: 1px solid rgba(255,255,255,0.2);">
            <p style="margin: 0; font-size: 0.9rem; color: #94a3b8;">Montepremi totale distribuito: €${totalPot.toFixed(2)}</p>
        </div>
    `;

    // Mostra overlay con classificone e pulsante "Chiudi"
    const overlay = document.getElementById('winner-overlay');
    document.getElementById('win-title').innerText = "PARTITA TERMINATA!";
    document.getElementById('win-names').innerHTML = classificoneHTML;

    // Cambia il pulsante per chiudere definitivamente
    const closeBtn = document.querySelector('#winner-overlay button');
    closeBtn.innerText = "Chiudi Stanza";
    closeBtn.onclick = async () => {
        try {
            await closeRoom(currentRoom);
            localStorage.removeItem('activeRoom');
            location.reload();
        } catch(error) {
            showAppError("Non è stato possibile chiudere la stanza.", error);
        }
    };

    overlay.classList.remove('hidden');
    // Non auto-hide per il classificone
}

// --- CARTELLE ---
function renderPlayerCards(cardsData) {
    const container = document.getElementById('my-cards-container');
    container.innerHTML = '';
    cardsData.forEach(data => {
        const cardEl = document.createElement('div');
        cardEl.className = 'tombola-card';
        data.forEach(n => {
            const c = document.createElement('div');
            c.className = n ? `cell-card n-${n}` : 'cell-card empty';
            c.innerText = n || '';
            cardEl.appendChild(c);
        });
        container.appendChild(cardEl);
    });
}

function checkCardWin(card, targetPrize) {
    const cells = Array.from(card.querySelectorAll('.cell-card'));
    const rows = [cells.slice(0,9), cells.slice(9,18), cells.slice(18,27)];
    let maxHitsInRow = 0;
    let totalHits = 0;
    rows.forEach(r => {
        let h = r.filter(c => c.classList.contains('hit')).length;
        if(h > maxHitsInRow) maxHitsInRow = h;
        totalHits += h;
    });
    if (targetPrize === 'tombola') return totalHits === 15;
    const targets = { ambo: 2, terna: 3, quaterna: 4, cinquina: 5 };
    return maxHitsInRow >= targets[targetPrize];
}

function checkBoardWins(drawn, targetPrize, activeBlocks) {
    if (targetPrize === 'tombolino') {
        // Per tombolino, controlla se almeno 2 cartelle sono complete (tombola)
        let completeCards = 0;
        for(let idx of activeBlocks) {
            const block = BOARD_BLOCKS[idx];
            if(!block) continue;
            const hits = block.filter(n => drawn.includes(n)).length;
            if (hits === 15) completeCards++;
        }
        return completeCards >= 2;
    }

    // Per altri premi, controlla se almeno una cartella soddisfa la condizione
    for(let idx of activeBlocks) {
        const block = BOARD_BLOCKS[idx];
        if(!block) continue;
        const hits = block.filter(n => drawn.includes(n)).length;
        const rows = [block.slice(0,5), block.slice(5,10), block.slice(10,15)];
        let maxR = 0;
        rows.forEach(r => {
            const h = r.filter(n => drawn.includes(n)).length;
            if(h > maxR) maxR = h;
        });
        if (targetPrize === 'tombola' && hits === 15) return true;
        const targets = { ambo: 2, terna: 3, quaterna: 4, cinquina: 5 };
        if (maxR >= targets[targetPrize]) return true;
    }
    return false;
}

// --- AZIONI ---
document.getElementById('btn-create').addEventListener('click', () => {
    const cost = parseFloat(document.getElementById('input-cost').value) || 1.0;
    showBlockSelectionModal(cost);
});

async function showBlockSelectionModal(cost) {
    const modal = document.createElement('div');
    modal.id = 'block-selection-modal';
    modal.innerHTML = `
        <div class="modal-content">
            <h3>Seleziona le cartelle attive</h3>
            <div id="block-checks">
                ${BOARD_BLOCKS.map((block, i) => `
                    <div class="block-preview">
                        <label>
                            <input type="checkbox" data-block="${i}" checked>
                            <span>Cartella ${i+1}</span>
                        </label>
                        <div class="mini-board">
                            ${block.map(num => `<div class="mini-cell">${num}</div>`).join('')}
                        </div>
                    </div>
                `).join('')}
            </div>
            <button id="btn-start-game">Inizia Partita</button>
        </div>
    `;
    document.body.appendChild(modal);
    modal.classList.add('modal-overlay');
    modal.style.display = 'flex';

    document.getElementById('btn-start-game').addEventListener('click', async () => {
        const activeBlocks = Array.from(document.querySelectorAll('#block-checks input:checked')).map(cb => parseInt(cb.getAttribute('data-block')));
        const rID = Math.floor(1000 + Math.random() * 9000).toString();
        await setDoc(doc(db, "games", rID), {
            host: auth.currentUser.uid, drawn: [], status: "playing",
            winners: { ambo:[], terna:[], quaterna:[], cinquina:[], tombola:[], tombolino:[] },
            currentPrizeIndex: 0, cardCost: cost, activeBlocks, totalCardsSold: activeBlocks.length,
            players: [{uid: auth.currentUser.uid, name: auth.currentUser.displayName, cards: activeBlocks.length}],
            duelReserveCents: 0, duelBalances: {}, duelActiveId: null
        });
        modal.remove();
        await joinGame(rID, 0);
    });
}

async function joinGame(rID, qty, isResume = false) {
    if(!rID) return;
    const snap = await getDoc(doc(db, "games", rID));
    if(!snap.exists()) return;

    currentRoom = rID;
    isHost = snap.data().host === auth.currentUser.uid;
    if(!isHost && (!Number.isInteger(qty) || qty < 1 || qty > 6)) {
        showAppError("Scegli da 1 a 6 cartelle.", "Numero di cartelle non valido.");
        return;
    }

    // Check if already joined this room
    const storedCardsData = localStorage.getItem(`cardsData_${rID}`);
    if(!isHost && !isResume && storedCardsData) {
        isResume = true;
        qty = parseInt(localStorage.getItem(`cards_${rID}`)) || 1;
    }

    if(!isHost) {
        let cardsData = null;
        try {
            cardsData = storedCardsData ? JSON.parse(storedCardsData) : null;
        } catch(error) {
            console.warn("Cartelle salvate localmente non valide; ne genero di nuove.", error);
            cardsData = null;
        }

        if(!Array.isArray(cardsData)) cardsData = generatePlayerCards(qty);
        let joinResult;
        try {
            joinResult = await joinRoom(rID, qty);
        } catch(error) {
            showAppError("Non è stato possibile entrare nella stanza.", error);
            return;
        }
        const joinedQuantity = joinResult.quantity;
        if(joinedQuantity !== qty || cardsData.length !== joinedQuantity) {
            qty = joinedQuantity;
            cardsData = generatePlayerCards(qty);
        }
        localStorage.setItem(`cards_${rID}`, qty);
        localStorage.setItem(`cardsData_${rID}`, JSON.stringify(cardsData));
        renderPlayerCards(cardsData);
    }

    localStorage.setItem('activeRoom', rID);
    if(isHost) {
        document.getElementById('btn-leave').classList.add('hidden');
        document.getElementById('player-area').classList.add('hidden');
        document.getElementById('host-controls').classList.remove('hidden');
        document.getElementById('btn-terminate').classList.remove('hidden');
    } else {
        document.getElementById('btn-leave').classList.remove('hidden');
        document.getElementById('btn-terminate').classList.add('hidden');
        document.getElementById('player-area').classList.remove('hidden');
        document.getElementById('board-area').classList.add('hidden');
        document.getElementById('extraction-area').classList.add('hidden'); // Players see only their cards
        // Already rendered above
    }

    initBoard();
    document.getElementById('display-room').innerText = rID;
    showScreen('screen-game');
    listenToGame();
    listenToDuels();
}

function generatePlayerCards(quantity) {
    const cardsData = [];
    for(let i = 0; i < quantity; i++) {
        const cardData = Array(27).fill(null);
        const used = new Set();
        for(let row = 0; row < 3; row++) {
            const positions = [];
            while(positions.length < 5) {
                const position = Math.floor(Math.random() * 9);
                if(!positions.includes(position)) positions.push(position);
            }
            positions.sort().forEach(position => {
                const min = position === 0 ? 1 : position * 10;
                const max = position === 8 ? 90 : position * 10 + 9;
                let number;
                do {
                    number = Math.floor(Math.random() * (max - min + 1)) + min;
                } while(used.has(number));
                used.add(number);
                cardData[row * 9 + position] = number;
            });
        }
        cardsData.push(cardData);
    }
    return cardsData;
}

function highlightActiveBlocks(activeBlocks) {
    document.querySelectorAll('.board-card-block').forEach((block, i) => {
        if(activeBlocks.includes(i)) {
            block.classList.add('active');
        } else {
            block.classList.remove('active');
        }
    });
}

document.getElementById('btn-login').addEventListener('click', () => signInWithPopup(auth, provider));
document.getElementById('btn-logout').addEventListener('click', () => signOut(auth).then(() => location.reload()));

document.getElementById('btn-extract').addEventListener('click', async () => {
    const btn = document.getElementById('btn-extract');
    if(btn.disabled) return;
    btn.disabled = true;
    const snap = await getDoc(doc(db, "games", currentRoom));
    const drawn = snap.data().drawn || [];
    if(drawn.length >= 90) return;
    let n; do { n = Math.floor(Math.random()*90)+1; } while(drawn.includes(n));
    await updateDoc(doc(db, "games", currentRoom), { drawn: arrayUnion(n) });
    setTimeout(() => btn.disabled = false, 2000);
});

document.getElementById('btn-leave').addEventListener('click', async () => {
    if(isHost || !currentRoom) return;

    const roomId = currentRoom;
    try {
        await leaveRoom(roomId);
    } catch(error) {
        showAppError("Non è stato possibile abbandonare la stanza.", error);
        return;
    }

    localStorage.removeItem('activeRoom');
    localStorage.removeItem(`cards_${roomId}`);
    localStorage.removeItem(`cardsData_${roomId}`);
    location.reload();
});

document.getElementById('btn-close-room-error').addEventListener('click', () => {
    document.getElementById('room-error-overlay').classList.add('hidden');
});

document.getElementById('btn-terminate').addEventListener('click', async () => {
    if(isHost && currentRoom && confirm("Chiudere e cancellare la stanza per tutti?")) {
        const btn = document.getElementById('btn-terminate');
        const roomId = currentRoom;
        btn.disabled = true;
        isClosingRoom = true;
        try {
            await closeRoom(roomId);
            localStorage.removeItem('activeRoom');
            location.reload();
        } catch(error) {
            isClosingRoom = false;
            btn.disabled = false;
            console.error("Errore durante la chiusura della stanza:", error);
            showAppError("Non siamo riusciti a chiudere la stanza. Controlla la connessione e le regole Firebase, poi riprova.", error);
        }
    }
});

function listenToLobby() {
    onSnapshot(query(collection(db, "games"), where("status", "==", "playing"), limit(5)), (snap) => {
        const list = document.getElementById('lobby-list');
        list.innerHTML = '';
        if (snap.empty) {
            list.innerHTML = '<div class="empty-msg">Nessuna partita pubblica.</div>';
            return;
        }
        snap.forEach(d => {
            const div = document.createElement('div');
            div.className = 'lobby-item';
            div.innerHTML = `<span>Stanza <b>${d.id}</b> (${d.data().cardCost}€)</span>
                             <button data-room="${d.id}">Entra</button>`;
            list.appendChild(div);
        });
        // Add event listeners after rendering
        document.querySelectorAll('[data-room]').forEach(btn => {
            btn.addEventListener('click', () => openJoinModal(btn.getAttribute('data-room')));
        });
    });
}

function openJoinModal(roomId) {
    const storedCardsData = localStorage.getItem(`cardsData_${roomId}`);
    if(storedCardsData) {
        // Already joined, resume
        const qty = parseInt(localStorage.getItem(`cards_${roomId}`)) || 1;
        joinGame(roomId, qty, true).catch(error =>
            showAppError("Non è stato possibile rientrare nella stanza.", error)
        );
    } else {
        // Show modal to choose qty
        document.getElementById('modal-room-code').innerText = roomId;
        document.getElementById('join-modal').classList.remove('hidden');
    }
}

window.openJoinModal = openJoinModal;

document.getElementById('btn-confirm-join').addEventListener('click', async () => {
    const qty = parseInt(document.getElementById('modal-qty').value) || 1;
    try {
        await joinGame(document.getElementById('modal-room-code').innerText, qty);
        document.getElementById('join-modal').classList.add('hidden');
    } catch(error) {
        showAppError("Non è stato possibile entrare nella stanza.", error);
    }
});

document.getElementById('btn-cancel-join').addEventListener('click', () => {
    document.getElementById('join-modal').classList.add('hidden');
});

function showScreen(id) {
    document.querySelectorAll('section').forEach(s => s.classList.add('hidden'));
    document.getElementById(id).classList.remove('hidden');
}
