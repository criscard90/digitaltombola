import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { getAuth, signInWithPopup, GoogleAuthProvider, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { getFirestore, doc, setDoc, getDoc, updateDoc, arrayUnion, onSnapshot, collection, query, where, limit } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-functions.js";
import { calculatePrizeAmounts, PRIZE_ORDER, splitPrizeAmount } from "./prizes.js";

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
const functions = getFunctions(app);
const provider = new GoogleAuthProvider();

let currentRoom = null;
let isHost = false;
let isClosingRoom = false;
let lastDrawnLength = 0;
let lastWinnerKey = "";
let duelUnsubscribers = [];
let duelCountdownInterval = null;
let duelCloseTimeout = null;
let displayedDuelId = null;
let answeredDuelId = null;
let finishRequestedDuelId = null;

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
                await httpsCallable(functions, 'updateHostActiveBlocks')({
                    roomId: currentRoom,
                    activeBlocks
                });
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

function renderDuel(duel, hostView = false) {
    const overlay = document.getElementById('duel-overlay');
    const hostTarget = document.getElementById('duel-host-target');
    const playerOptions = document.getElementById('duel-player-options');
    const optionsContainer = document.getElementById('duel-options');
    const statusElement = document.getElementById('duel-status');

    if(duel.status !== "active" && displayedDuelId !== duel.id) return;
    if(displayedDuelId !== duel.id) {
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
        document.getElementById('duel-target-number').textContent = duel.targetNumber;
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
                    await httpsCallable(functions, 'submitDuelAnswer')({
                        roomId: currentRoom,
                        duelId: duel.id,
                        answer: number
                    });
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
                httpsCallable(functions, 'finishDuel')({ roomId: currentRoom, duelId: duel.id })
                    .then(result => {
                        if(result.data.status === "active") {
                            setTimeout(() => {
                                if(displayedDuelId === duel.id) finishRequestedDuelId = null;
                            }, Math.max(250, result.data.retryAfterMs || 1000));
                        }
                    })
                    .catch(error => {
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
        const unsubscribe = onSnapshot(collection(db, "games", currentRoom, "duelHostViews"), snapshot => {
            const latest = snapshot.docs
                .map(duelSnapshot => ({ id: duelSnapshot.id, ...duelSnapshot.data() }))
                .sort((a, b) => b.drawIndex - a.drawIndex)[0];
            if(latest?.status === "active" || latest?.id === displayedDuelId) {
                renderDuel(latest, true);
            }
        }, error => showAppError("Non è stato possibile ascoltare il duello.", error));
        duelUnsubscribers.push(unsubscribe);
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
            lastDrawnLength = serverDrawn.length;
            await animateExtraction(lastNum);
            updateBoardUI(serverDrawn);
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
    return new Promise(resolve => {
        const el = document.getElementById('last-number');
        el.classList.add('rolling');
        if(isHost) {
            const extractSound = new Audio('extract.mp3');
            extractSound.play();
        }
        let count = 0;
        const max = 63; // 5 seconds at 80ms intervals
        const interval = setInterval(() => {
            el.innerText = Math.floor(Math.random() * 90) + 1;
            count++;
            if(count >= max) {
                clearInterval(interval);
                el.innerText = finalNumber;
                el.classList.remove('rolling');
                if(isHost) {
                    const finalSound = new Audio('final.mp3');
                    finalSound.play();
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
            await httpsCallable(functions, 'closeRoom')({ roomId: currentRoom });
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
            joinResult = await httpsCallable(functions, 'joinRoom')({ roomId: rID, quantity: qty });
        } catch(error) {
            showAppError("Non è stato possibile entrare nella stanza.", error);
            return;
        }
        const joinedQuantity = joinResult.data.quantity;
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
        await httpsCallable(functions, 'leaveRoom')({ roomId });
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
            await httpsCallable(functions, 'closeRoom')({ roomId });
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
