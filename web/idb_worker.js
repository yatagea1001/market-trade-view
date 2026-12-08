// ════════════════════════════════════════════════════════════════
// 🚀 IDB Worker — Background IndexedDB writer (anti FPS drop)
//
// Konsep:
//   Main thread (WASM render loop) kirim candle ke Worker via postMessage
//   Worker save ke IDB di background (gak block main thread)
//   Result: 60fps stabil, gak drop saat IDB write
// ════════════════════════════════════════════════════════════════

// 🔥 FIX V28.2: Samakan dengan main thread (websocket.js)!
//   DULU: worker nulis ke 'MarketTradeDB' store 'candles', padahal app baca
//   dari 'TradingAppDB' store 'multi_candles' → SEMUA background save worker
//   TIDAK PERNAH terbaca app (bukti: rebuild lazy load dapat 20.134 bar,
//   padahal engine punya 7.382 + part 20.000 = 27.382 — 7.250 candle hasil
//   save worker hilang → gap 18 hari di tengah chart).
//   Fix: worker & main thread pakai DB + store + index yang SAMA.
const DB_NAME = 'TradingAppDB';
const STORE   = 'multi_candles';
const CHUNK_SIZE = 5000;

let db = null;

// Buka IDB connection di worker (worker punya akses IDB sendiri)
function openDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            // 🔥 FIX: schema disamakan persis dengan main thread (websocket.js):
            //   keyPath ['symbol','time'] + index 'symbol_idx' (bukan 'symbol').
            //   Kalau DB sudah ada di versi 2, event ini gak fire — aman.
            if (!db.objectStoreNames.contains(STORE)) {
                const store = db.createObjectStore(STORE, { keyPath: ['symbol', 'time'] });
                store.createIndex('symbol_idx', 'symbol', { unique: false });
                store.createIndex('time', 'time', { unique: false });
            }
            // Bersih-bersih store warisan kalau ada (sama kayak upgrade main thread)
            if (db.objectStoreNames.contains('candles')) db.deleteObjectStore('candles');
        };
    });
}

async function saveChunked(symbol, candles) {
    if (!db) db = await openDB();
    if (!db) return 0;

    const totalChunks = Math.ceil(candles.length / CHUNK_SIZE);
    let savedCount = 0;

    for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
        const start = chunkIdx * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, candles.length);
        const chunk = candles.slice(start, end);

        // Prepare data
        const data = chunk.map(c => ({
            symbol,
            time: c.time,
            o: c.o, h: c.h, l: c.l, c: c.c,
            v: c.v || 1
        }));

        // Single transaction per chunk
        try {
            await new Promise((resolve, reject) => {
                const tx = db.transaction([STORE], 'readwrite');
                const store = tx.objectStore(STORE);
                for (const item of data) {
                    store.put(item);
                }
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
            });
            savedCount += chunk.length;

            // Report progress ke main thread (optional, untuk debug)
            if ((chunkIdx + 1) % 5 === 0 || chunkIdx === totalChunks - 1) {
                self.postMessage({
                    type: 'progress',
                    symbol,
                    saved: savedCount,
                    total: candles.length,
                    chunk: chunkIdx + 1,
                    totalChunks
                });
            }
        } catch (e) {
            self.postMessage({
                type: 'error',
                symbol,
                error: `Chunk ${chunkIdx + 1}/${totalChunks} error: ${e.message}`,
                savedCount
            });
            // Continue ke chunk berikutnya (gak fatal)
        }
    }

    return savedCount;
}

// Listen for messages dari main thread
self.onmessage = async function(e) {
    const { type, symbol, candles } = e.data;

    if (type === 'save') {
        try {
            const saved = await saveChunked(symbol, candles);
            self.postMessage({
                type: 'done',
                symbol,
                saved,
                total: candles.length
            });
        } catch (err) {
            self.postMessage({
                type: 'error',
                symbol,
                error: err.message,
                savedCount: 0
            });
        }
    } else if (type === 'init') {
        // Pre-open DB supaya siap pakai
        try {
            db = await openDB();
            self.postMessage({ type: 'ready' });
        } catch (e) {
            self.postMessage({ type: 'error', error: `Init error: ${e.message}` });
        }
    } else if (type === 'clear-all') {
        // 🔥 V29.2.2: PURGE candles store saat binary update terdeteksi
        // (websocket.js kirim saat BINARY_DATA_VERSION beda dgn localStorage).
        // Tanpa ini, IDB simpan candle part lama → range-check skip di lazy
        // load → 12.750 candle di part 11 baru (20.000) tidak akan masuk chart.
        // Clear-all: mulai dari nol, IDB re-populate dari binary fresh.
        try {
            if (!db) db = await openDB();
            const tx = db.transaction(STORE, 'readwrite');
            const store = tx.objectStore(STORE);
            await new Promise((resolve, reject) => {
                const req = store.clear();
                req.onsuccess = () => resolve();
                req.onerror   = () => reject(req.error);
            });
            self.postMessage({ type: 'cleared' });
        } catch (e) {
            self.postMessage({ type: 'error', error: `clear-all error: ${e.message}` });
        }
    }
};

console.log('[IDB Worker] Background writer ready');
