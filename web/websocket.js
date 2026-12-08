console.log("%c[JS] V21 HYBRID — RAM-First + IDB Lazy Background", "color: #FF8C00; font-weight:bold; background: #0B0E11; padding: 4px;");

// ═══════════════════════════════════════════════════════════════
// websocket6.js V21 HYBRID — RAM-First + IDB Lazy Background
//
// ARSITEKTUR HYBRID MODE (perbedaan dari websocket5.js V20):
//   1. FIRST LOAD: Render instant dari RAM (skip IDB blocking write)
//      IDB save jalan di background (chunked, gak block UI)
//   2. RELOAD: Cek IDB → cache hit instant (tetap pakai IDB)
//   3. LAZY LOAD: Cek IDB dulu → cache hit instant
//   4. GAP FILL: Render instant, IDB save di background
//   5. IDB EVICTION: Auto-delete candle > 30 hari (hemat storage)
//
// PERFORMANCE GAIN (vs websocket5.js V20):
//   - First load: 20-40s → 10-15s (skip IDB blocking write)
//   - Reload: tetap 2-5s (IDB cache hit)
//   - Lazy load: tetap 0.5-1s (IDB cache hit)
//   - UI responsiveness: smooth (gak block saat IDB write)
//
// CARA PAKAI:
//   1. Backup websocket5.js (rename jadi websocket5_backup.js)
//   2. Rename websocket6.js jadi websocket5.js (atau include websocket6.js di app.html)
//   3. Build WASM (tidak perlu rebuild — JS aja yang berubah)
//   4. Refresh browser → V21 HYBRID aktif
//
// BANDINGKAN HASIL:
//   - websocket5.js V20: IDB write blocking (chart beku 5-10s saat first load)
//   - websocket6.js V21 HYBRID: IDB write background (chart langsung muncul)
// ═══════════════════════════════════════════════════════════════

// =========================================================
// 1. STATE
// =========================================================

const SYMBOLS_FOREX  = ["XAUUSD","EURUSD","GBPUSD"];
const SYMBOLS_CRYPTO = ["BTCUSDT","ETHUSDT"];
// ALL_SYMBOLS sudah didefinisikan di config.js

let CURRENT_SYMBOL = "";
let lastWasmTime   = 0;

var isWasmReady   = false;
// isWSConnected tidak diperlukan lagi (HL WS manage sendiri)

let isDownloading      = false;
let isRendering        = false;
let pendingSymbolSwitch = null;
let downloadedSymbols  = new Set();
let downloadedCandles  = [];
let candleBuffer       = [];

// 🔒 REBUILD MUTEX
let g_rebuildInProgress = false;

// 🔒 INITIAL LOAD GUARD
let g_initialLoadDone = true;

// 🔥 HL WebSocket reference
let hlWS = null;
let hlSubscribedCoin = null; // coin yang sedang di-subscribe candle stream
let hlLastCandleTime = {};   // coin → last candle open time (untuk deteksi bar close)

// 💹 Finnhub WebSocket reference
let fhWS = null;
let fhSubscribedCoin = null;

// 🔥 Binance WebSocket reference
let bnWS = null;
let bnSubscribedStreams = new Set();
let bnValidSymbols = null;       // Set of valid Binance Futures symbols (from exchangeInfo)
let bnValidUISymbols = [];       // UI symbols yang valid di Binance (filtered BN_SYMBOLS)
let bnInvalidUISymbols = [];     // UI symbols yang TIDAK valid di Binance (untuk forex-poll)

// 🔥 FIX: Throttle counter untuk BN-WS reconnect (max 5 retry).
//   Tanpa declare ini, onclose handler crash: "g_bnReconnectCount is not defined".
let g_bnReconnectCount = 0;

// Reset counter saat berhasil connect (di onopen)
function _resetBnReconnect() { g_bnReconnectCount = 0; }

// 💱 Forex Polling state (untuk EURUSD/GBPUSD yang tidak ada di Binance)
let forexPollInterval = null;
let forexPollSymbols = [];       // symbols yang di-poll dari free API

function logInfo(m) { console.log ("%c" + m, "color:#0af"); }
function logGood(m) { console.log ("%c" + m, "color:#0f0;font-weight:bold"); }
function logWarn(m) { console.warn("%c" + m, "color:orange;font-weight:bold"); }
function logErr (m) { console.error("%c"+ m, "color:red;font-weight:bold"); }

// =========================================================
// 1b. SERVER MODE — Auto-detect localhost vs Serverless
// =========================================================

// Flag mode aktif: 'server' atau 'serverless'
let g_serverMode = 'serverless';
// Reference ke server WebSocket (ws://localhost:8765)
let serverWS = null;
// 🔥 FIX RACE CONDITION: Pending symbol untuk dikirim saat serverWS.onopen
let g_pendingServerSync = null;

/**
 * Cek apakah server Python (candle_server_v18max6.py) aktif di localhost.
 * Coba buka WebSocket ke WS_SERVER_URL.
 * Jika berhasil connect dalam WS_DETECT_TIMEOUT_MS ms → return 'server'
 * Jika timeout / error → return 'serverless'
 */
async function detectServerMode() {
    const mode = PLATFORM.MODE || 'auto';

    // Mode dipaksa (bukan auto)
    if (mode === 'server')      { logGood('[MODE] Forced: server (localhost)');    return 'server'; }
    if (mode === 'serverless')  { logGood('[MODE] Forced: serverless (internet)'); return 'serverless'; }

    // MODE === 'auto': coba konek ke localhost server
    logInfo(`[MODE] Auto-detect: coba ${PLATFORM.WS_SERVER_URL}...`);

    return new Promise((resolve) => {
        let resolved = false;
        const timeout = setTimeout(() => {
            if (resolved) return;
            resolved = true;
            logWarn(`[MODE] ⚠️ Timeout ${PLATFORM.WS_DETECT_TIMEOUT_MS}ms → Serverless mode`);
            try { testWS.close(); } catch(e) {}
            resolve('serverless');
        }, PLATFORM.WS_DETECT_TIMEOUT_MS);

        const testWS = new WebSocket(PLATFORM.WS_SERVER_URL);

        testWS.onopen = () => {
            if (resolved) return;
            resolved = true;
            clearTimeout(timeout);
            testWS.close();
            logGood('[MODE] ✅ Server detected → Server mode (localhost)');
            resolve('server');
        };
        testWS.onerror = () => {
            if (resolved) return;
            resolved = true;
            clearTimeout(timeout);
            logWarn('[MODE] ❌ Server tidak ada → Serverless mode (Hyperliquid/Binance)');
            resolve('serverless');
        };
    });
}

/**
 * Badge indikator mode — dinonaktifkan (silent detection only).
 */
function updateServerModeBadge(mode) {
    // Badge disembunyikan — mode tetap terdeteksi di background
    // logGood(`[MODE] Active: ${mode}`);
}

/**
 * Connect ke server Python WebSocket (ws://localhost:8765).
 * Menerima: history, candle_page, gap_data, bar, tick, footprint_data.
 * Auto-reconnect setiap 5 detik jika putus.
 */
function connectServerWS() {
    if (serverWS && serverWS.readyState === WebSocket.OPEN) return;
    logInfo(`[SERVER-WS] Connecting ${PLATFORM.WS_SERVER_URL}...`);

    serverWS = new WebSocket(PLATFORM.WS_SERVER_URL);

    serverWS.onopen = () => {
        logGood('[SERVER-WS] ✅ Connected to localhost server!');
        // 🔥 FIX: Flush g_pendingServerSync (dikirim sebelum WS open → race condition)
        //   Priority: pending > CURRENT_SYMBOL (keduanya harusnya sama)
        const toSync = g_pendingServerSync || CURRENT_SYMBOL;
        if (toSync) {
            g_pendingServerSync = null;
            showLoadingOverlay(`Loading ${toSync}...`, 10);
            serverWS.send(JSON.stringify({ type: 'request_sync', symbol: toSync }));
            logInfo(`[SERVER-WS] ✅ onopen → request_sync → ${toSync}`);
        }
    };

    serverWS.onmessage = (evt) => {
        try {
            const msg = JSON.parse(evt.data);
            handleServerMessage(msg);
        } catch(e) { logErr('[SERVER-WS] Parse error: ' + e.message); }
    };

    serverWS.onerror = (e) => { logErr('[SERVER-WS] Error'); };

    serverWS.onclose = (e) => {
        logWarn(`[SERVER-WS] Disconnected (${e.code}) → reconnect 5s...`);
        serverWS = null;
        if (g_serverMode === 'server') setTimeout(connectServerWS, 5000);
    };
}

/**
 * Handle semua pesan dari server Python (candle_server_v18max6.py).
 * Format sama persis dengan yang dikirim server.
 */
function handleServerMessage(msg) {
    const type = msg.type;

    // ── Welcome / ack ────────────────────────────────────────
    if (type === 'welcome') {
        logGood(`[SERVER-WS] ${msg.msg}`);
        return;
    }

    // ── History (initial load) ────────────────────────────────
    if (type === 'history') {
        const sym = msg.symbol;
        const candles = (msg.candles || []).map(c => ({
            time: c.time, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 1
        }));
        if (!candles.length) return;
        logGood(`[SERVER-WS] History: ${candles.length} candles for ${sym}`);
        hideLoadingOverlay();
        pushCandlesDirectToWASM(sym, candles);
        return;
    }

    // ── Candle page (lazy scroll kiri) ───────────────────────
    if (type === 'candle_page') {
        const sym     = msg.symbol;
        const candles = (msg.candles || []).map(c => ({
            time: c.time, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 1
        }));
        if (candles.length) {
            if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(1);
            for (const c of candles) notifyWASM_candle(c.o, c.h, c.l, c.c, c.time, c.v);
            if (Module._wasm_rebuild_all_htfs)  Module._wasm_rebuild_all_htfs();
            if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(0);
            logGood(`[SERVER-WS] Page: +${candles.length} older candles for ${sym}`);
        }
        return;
    }

    // ── Gap fill (reconnect / tab switch) ────────────────────
    if (type === 'gap_data') {
        const sym     = msg.symbol;
        const candles = (msg.candles || []).map(c => ({
            time: c.time, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 1
        }));
        if (candles.length) {
            for (const c of candles) notifyWASM_candle(c.o, c.h, c.l, c.c, c.time, c.v);
            if (Module._wasm_rebuild_all_htfs) Module._wasm_rebuild_all_htfs();
            logGood(`[SERVER-WS] Gap fill: +${candles.length} candles for ${sym}`);
        }
        return;
    }

    // ── Live bar close ────────────────────────────────────────
    if (type === 'bar') {
        notifyWASM_candle(msg.open, msg.high, msg.low, msg.close, msg.time, msg.v || 1);
        sendTickToWasm(msg.symbol, msg.close, msg.v || 1, msg.time);
        return;
    }

    // ── Live tick (harga bergerak) ───────────────────────────
    if (type === 'tick') {
        sendTickToWasm(msg.symbol, msg.price, msg.v || 1, msg.time);
        notifyWASM_candle(msg.price, msg.h || msg.price, msg.l || msg.price, msg.price, msg.bar_time || msg.time, msg.v || 1);
        return;
    }

    // ── Footprint data ───────────────────────────────────────
    if (type === 'footprint_data') {
        const sym = msg.symbol;
        for (const bar of (msg.data || [])) {
            for (const lvl of (bar.levels || [])) {
                notifyWASM_footprint(sym, bar.time, lvl.p, lvl.b, lvl.s);
            }
        }
        return;
    }
}

/**
 * Minta history / sync ulang ke server WS untuk symbol tertentu.
 * Dipanggil saat user ganti symbol di server mode.
 */
function serverRequestSync(symbol) {
    if (!serverWS || serverWS.readyState !== WebSocket.OPEN) {
        // 🔥 FIX: WS belum open → queue, bukan silent return!
        logWarn(`[SERVER-WS] serverRequestSync(${symbol}) — WS belum open, queued`);
        g_pendingServerSync = symbol;
        return;
    }
    g_pendingServerSync = null;
    showLoadingOverlay(`Loading ${symbol}...`, 10);
    serverWS.send(JSON.stringify({ type: 'request_sync', symbol }));
    logInfo(`[SERVER-WS] request_sync → ${symbol}`);
}

/**
 * Minta candle lebih lama (lazy load / scroll kiri) dari server.
 */
function serverRequestPage(symbol, beforeTime, limit = 5000) {
    if (!serverWS || serverWS.readyState !== WebSocket.OPEN) return;
    serverWS.send(JSON.stringify({
        type: 'request_candles',
        symbol,
        before_time: beforeTime,
        limit
    }));
}

/**
 * connectWS — Entry point saat WASM siap.
 * Dipanggil dari app.html: if (typeof connectWS === 'function') connectWS();
 *
 * Alur:
 *   1. detectServerMode() → tunggu hasilnya
 *   2. Kalau 'server' → connectServerWS() (ambil data dari Python)
 *   3. Kalau 'serverless' → connectHLWebSocket() + Binance WS (ambil langsung internet)
 */
async function connectWS() {
    // ── GUARD: Pastikan hanya berjalan sekali ──────────────────────
    if (window._connectWSCalled) {
        logWarn('[CONN] connectWS() already called — skip duplicate');
        return;
    }
    window._connectWSCalled = true;
    // ──────────────────────────────────────────────────────────────

    logInfo('[CONN] Starting connection...');

    await initIndexedDB();
    evictOldIDBCandles(30);   // hapus candle > 30 hari di background
    initIDBWorker();

    // 1. Tentukan mode
    g_serverMode = await detectServerMode();
    updateServerModeBadge(g_serverMode);

    if (g_serverMode === 'server') {
        // ── SERVER MODE: Semua data dari Python localhost ────────
        logGood('[CONN] 🟢 SERVER MODE — data dari localhost VPS Python');
        connectServerWS();
        // Hyperliquid WS tetap connect untuk footprint & live tick (opsional)
        // Komentari baris di bawah jika ingin PURE server mode:
        // connectHLWebSocket();
    } else {
        // ── SERVERLESS MODE: Hyperliquid + Binance langsung ─────
        logGood('[CONN] 🔵 SERVERLESS MODE — data dari Hyperliquid + Binance');
        connectHLWebSocket();
        connectBinanceWebSocket();
        startForexPolling();
    }

    isWasmReady = true;
    logGood(`[CONN] ✅ connectWS() done — mode: ${g_serverMode}`);
}



// =========================================================
// 1c. HELPERS
// =========================================================
function isCryptoSymbol(sym) {
    return SYMBOLS_CRYPTO.includes(sym) || sym.includes("USDT") || sym === "BTC" || sym === "ETH";
}

// =========================================================
// 2. WASM BRIDGE
// =========================================================
function sendTickToWasm(symbol, price, vol, time) {
    if (!isWasmReady || !Module || !Module.ccall) return;
    // 🔥 V30 GAP-SENSOR: tick utk CURRENT_SYMBOL DITAHAN saat gap fill jalan
    //   (wasm_push_tick bisa bikin M1 bar live → nempel SEBELUM gap candle → array kacau)
    //   Market Watch (registry di bawah) tetap jalan normal.
    const holdTick = (typeof g_gapSensor !== 'undefined' && g_gapSensor.holdLive && symbol === CURRENT_SYMBOL);
    if (!holdTick) {
        Module.ccall('wasm_push_tick', null,
            ['string', 'number', 'number', 'number'],
            [symbol,   price,    vol,      time]);
    }

    // 🔥 TAHAP 2: Simpan harga terbaru ke global registry untuk ticker bar
    if (!window.g_tickerPrices) window.g_tickerPrices = {};
    const prev = window.g_tickerPrices[symbol];
    window.g_tickerPrices[symbol] = {
        price: price,
        prevPrice: prev ? prev.price : price,   // untuk hitung change
        time: Date.now()
    };
}

function notifyWASM_candle(o, h, l, c, t, v) {
    if (!isWasmReady || !Module || !Module.ccall) return;
    if (Module._wasm_get_replay_gate && Module._wasm_get_replay_gate() === 1) return;
    Module.ccall('wasm_push_candle', null,
        ['number','number','number','number','number','number'],
        [o, h, l, c, t, v]);
}

function notifyWASM_footprint(symbol, time, price, buy_vol, sell_vol, fromIDB = 0) {
    if (!isWasmReady || !Module || !Module.ccall) return;
    Module.ccall('wasm_push_footprint', null,
        ['string', 'number', 'number', 'number', 'number', 'number'],
        [symbol, time, price, buy_vol, sell_vol, fromIDB]);
}

// =========================================================
// 3. PROGRESS UI
// =========================================================
function showLoadingOverlay(msg, pct = 0) {
    let ov = document.getElementById('data-loading-overlay');
    if (!ov) {
        ov = document.createElement('div');
        ov.id = 'data-loading-overlay';
        ov.style.cssText = `
            position:fixed;top:0;left:0;width:100%;height:100%;
            background:rgba(0,0,0,.85);z-index:9998;
            display:flex;flex-direction:column;align-items:center;justify-content:center;
            color:#0af;font-family:'Segoe UI',sans-serif;pointer-events:none;`;
        ov.innerHTML = `
            <style>
            @keyframes ov_spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
            .ov-spinner { border: 4px solid rgba(0, 170, 255, 0.2); border-top: 4px solid #0af; border-radius: 50%; width: 40px; height: 40px; animation: ov_spin 1s linear infinite; margin: 0 auto 15px auto; }
            </style>
            <div style="text-align:center">
              <div class="ov-spinner"></div>
              <div id="ov-msg"  style="font-size:18px;font-weight:bold;margin-bottom:20px;letter-spacing:1px">Synchronizing...</div>
              <div style="width:320px;height:8px;background:#222;border-radius:4px;overflow:hidden;margin-bottom:10px">
                <div id="ov-bar" style="width:0%;height:100%;background:linear-gradient(90deg,#0af,#0f0);transition:width .3s"></div>
              </div>
              <div id="ov-detail" style="font-size:13px;color:#888">Preparing...</div>
            </div>`;
        document.body.appendChild(ov);
    }
    ov.style.display = 'flex';
    document.getElementById('ov-msg').innerText    = msg;
    document.getElementById('ov-bar').style.width  = pct + '%';
    document.getElementById('ov-detail').innerText = Math.round(pct) + '%';
}

function hideLoadingOverlay() {
    const ov = document.getElementById('data-loading-overlay');
    if (ov) ov.style.display = 'none';
}

// ── CORNER SPINNER ──────────────────────────────────────────
(function() {
    const style = document.createElement('style');
    style.textContent = `
        @keyframes _yt_dot { 0%,80%,100%{opacity:.15} 40%{opacity:1} }
        #_yt_spinner { position:fixed;bottom:14px;right:14px;z-index:9997;
            display:none;align-items:center;gap:4px;pointer-events:none; }
        #_yt_spinner span { width:6px;height:6px;border-radius:50%;
            background:#4af;display:block;
            animation:_yt_dot 1.2s ease-in-out infinite; }
        #_yt_spinner span:nth-child(1){animation-delay:0s}
        #_yt_spinner span:nth-child(2){animation-delay:.2s}
        #_yt_spinner span:nth-child(3){animation-delay:.4s}
    `;
    document.head.appendChild(style);
    const el = document.createElement('div');
    el.id = '_yt_spinner';
    el.innerHTML = '<span></span><span></span><span></span>';
    document.body.appendChild(el);
    let _count = 0;
    window._spinnerShow = function() { _count++; el.style.display = 'flex'; };
    window._spinnerHide = function() { _count = Math.max(0, _count - 1); if (_count === 0) el.style.display = 'none'; };
})();

function updateProgress(current, total, phase) {
    const pct = total > 0 ? (current / total) * 100 : 0;
    const bar = document.getElementById('ov-bar');
    const msg = document.getElementById('ov-msg');
    const det = document.getElementById('ov-detail');
    if (bar) bar.style.width  = pct + '%';
    if (msg) msg.innerText    = `${phase} ${CURRENT_SYMBOL}`;
    if (det) det.innerText    = `${current.toLocaleString()} / ${total.toLocaleString()} candles`;
}

// =========================================================
// 4. INDEXEDDB (TIDAK BERUBAH dari V17)
// =========================================================
let db = null;
const DB_NAME = 'TradingAppDB';
const DB_VER  = 2;
const STORE   = 'multi_candles';

async function initIndexedDB() {
    return new Promise((res, rej) => {
        const r = indexedDB.open(DB_NAME, DB_VER);
        r.onerror = () => { logErr('[DB] Open failed'); rej(); };
        r.onupgradeneeded = e => {
            db = e.target.result;
            if (db.objectStoreNames.contains('candles')) db.deleteObjectStore('candles');
            if (!db.objectStoreNames.contains(STORE)) {
                const s = db.createObjectStore(STORE, { keyPath: ['symbol', 'time'] });
                s.createIndex('symbol_idx', 'symbol', { unique: false });
            }
            logGood('[DB] Upgraded to V2');
        };
        r.onsuccess = e => { db = e.target.result; res(); };
    });
}

async function getAllCandlesFromDB(symbol) {
    if (!db) return [];
    return new Promise(res => {
        const t = db.transaction([STORE], 'readonly');
        const r = t.objectStore(STORE).index('symbol_idx').getAll(IDBKeyRange.only(symbol));
        r.onsuccess = () => res(r.result || []);
        r.onerror   = () => res([]);
    });
}

async function getAllSymbolsInDB() {
    if (!db) return [];
    return new Promise(res => {
        const t = db.transaction([STORE], 'readonly');
        const r = t.objectStore(STORE).index('symbol_idx').openKeyCursor(null, 'nextunique');
        const syms = [];
        r.onsuccess = e => {
            const cursor = e.target.result;
            if (cursor) { syms.push(cursor.key); cursor.continue(); }
            else res(syms);
        };
        r.onerror = () => res([]);
    });
}

async function saveBufferToDB(data) {
    if (!db || !data.length) return;
    // 🔥 FIX: Hapus spinner show/hide — background write gak perlu visual indicator.
    //   Spinner (3 dots animation infinite + z-index 9997 compositing layer) bikin FPS drop
    //   saat paralel dengan CPU-heavy task (prepend, IDB upgrade).
    //   Chart sudah muncul, user gak perlu tau ada background save.
    const BATCH = 3000;
    for (let i = 0; i < data.length; i += BATCH) {
        const chunk = data.slice(i, i + BATCH);
        await new Promise((res, rej) => {
            const t = db.transaction([STORE], 'readwrite');
            const s = t.objectStore(STORE);
            chunk.forEach(item => s.put(item));
            t.oncomplete = () => res();
            t.onerror    = e  => { console.error('[DB] Save error:', e); res(); };
        });
        if (i + BATCH < data.length)
            await new Promise(r => setTimeout(r, 0));
    }
}

function addToBuffer(symbol, candles) {
    if (!candles || !candles.length) return;
    candleBuffer.push(...candles.map(c => ({
        symbol,
        time: c.time || c.t,
        o: c.o || c.open,  h: c.h || c.high,
        l: c.l || c.low,   c: c.c || c.close,
        v: c.v || c.volume || 1
    })));
}

async function flushBuffer() {
    if (!candleBuffer.length) return;
    const tmp = [...candleBuffer];
    candleBuffer = [];
    await saveBufferToDB(tmp);
}

/**
 * TURBO MODE: Push candle langsung ke WASM tanpa lewat IndexedDB.
 * Chart langsung muncul tanpa menunggu IDB selesai menyimpan.
 * Data sudah harus terurut (oldest → newest).
 */
function pushCandlesDirectToWASM(symbol, candles) {
    if (!isWasmReady || !candles.length) return;

    // 🔥 HYBRID V21: Render instant dulu, IDB save di background
    logGood(`[HYBRID-TURBO] ${candles.length.toLocaleString()} bars → WASM (instant render)...`);
    isRendering = true;
    if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(1);

    for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        notifyWASM_candle(
            c.o || c.open,  c.h || c.high,
            c.l || c.low,   c.c || c.close,
            c.time,         c.v || c.volume || 1
        );
        if (c.time > lastWasmTime) lastWasmTime = c.time;
    }

    if (Module._wasm_rebuild_all_htfs) Module._wasm_rebuild_all_htfs();
    if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(0);
    isRendering = false;
    downloadedSymbols.add(symbol);

    logGood(`[HYBRID-TURBO] ✅ ${symbol}: ${candles.length.toLocaleString()} bars rendered!`);

    // 🔥 HYBRID V21: IDB save di BACKGROUND (non-blocking)
    setTimeout(() => {
        saveToIDBBackgroundChunked(symbol, candles).then(() => {
            logGood(`[HYBRID-IDB-BG] ✅ ${symbol}: ${candles.length.toLocaleString()} bars saved to IDB`);
        }).catch(e => {
            logWarn(`[HYBRID-IDB-BG] Save error: ${e.message}`);
        });
    }, 0);
}

/**
 * Background IDB Save: Simpan candle ke IndexedDB tanpa blocking UI.
 * Dipanggil SETELAH chart sudah muncul, jadi user tidak perlu menunggu.
 * Menggunakan batch besar (5000) dan setTimeout(0) agar tidak mengganggu rendering.
 */
async function saveToIDBBackground(symbol, candles) {
    if (!db || !candles.length) return;

    // 🔥 HYBRID V21: Redirect ke versi chunked (lebih optimal + yield ke UI)
    return await saveToIDBBackgroundChunked(symbol, candles);
}

async function getOlderCandlesFromDB(symbol, beforeTime, limit = 10000) {
    if (!db) return [];
    return new Promise(res => {
        // 🔥 FIX: Cursor 'prev' + stop setelah `limit` record (bukan getAll SEMUA lalu sort+slice).
        //   Konteks ON-DEMAND: IDB bisa punya 200k+ candle lebih tua dari beforeTime.
        //   getAll(200k) + sort di main thread = jank besar TIAP kali mesin minta data lama.
        //   Cursor descending: mulai persis dari candle sebelum beforeTime, ambil
        //   `limit` record saja (5k) → lazy load mulus, baca 5k bukan 200k.
        const t = db.transaction([STORE], 'readonly');
        const range = IDBKeyRange.bound([symbol, 0], [symbol, beforeTime], false, true);
        const req = t.objectStore(STORE).openCursor(range, 'prev');
        const out = [];
        req.onsuccess = () => {
            const cursor = req.result;
            if (cursor && out.length < limit) {
                out.push(cursor.value);
                cursor.continue();
            } else {
                // Cursor 'prev' = urutan baru→lama; chart butuh lama→baru → reverse
                out.reverse();
                res(out);
            }
        };
        req.onerror = () => res([]);
    });
}

// =========================================================
// 5. REBUILD FROM DB (TIDAK BERUBAH dari V17)
// =========================================================
async function rebuildTabFromDB(tabId, symbol) {
    let candles = await getAllCandlesFromDB(symbol);
    if (!candles.length) {
        logWarn(`[REBUILD TAB${tabId}] Tidak ada data IDB untuk ${symbol}`);
        return;
    }
    candles.sort((a, b) => a.time - b.time);
    if (Module._wasm_clear_tab) Module._wasm_clear_tab(tabId);
    for (const c of candles) {
        Module.ccall('wasm_push_candle_for_tab', null,
            ['number','number','number','number','number','number','number'],
            [tabId, c.o, c.h, c.l, c.c, c.time, c.v || 1]);
    }
    if (Module._wasm_rebuild_htfs_for_tab)
        Module.ccall('wasm_rebuild_htfs_for_tab', null, ['number'], [tabId]);
    logGood(`[REBUILD TAB${tabId}] ✅ ${symbol}: ${candles.length} bars OK`);
}

/**
 * 🔥 OPTIMASI: Push candles langsung ke WASM tanpa baca IDB ulang.
 * Dipakai saat data sudah ada di memori (dari getAllCandlesFromDB sebelumnya).
 * Menghindari double IDB read yang memakan 50-300ms extra.
 */
function pushCandlesToWASMDirect(symbol, candles) {
    if (!isWasmReady || !candles.length) return;

    // 🔥 HYBRID V21: IDB Sanitizer — sama kayak V20 tapi pakai variable baru
    // Gak block UI karena filter cuma pakai in-memory array (cepat, ~10ms untuk 100K)
    if (candles.length > 10) {
        const recent = candles.slice(-Math.max(100, Math.floor(candles.length * 0.5)));
        const closes = recent.map(c => c.c).sort((a, b) => a - b);
        const median = closes[Math.floor(closes.length / 2)];
        if (median > 0) {
            const hiLim = median * 5.0;
            const loLim = median * 0.2;
            const before = candles.length;
            candles = candles.filter(c =>
                c.c >= loLim && c.c <= hiLim &&
                c.h > 0 && c.l > 0
            );
            if (candles.length < before) {
                logWarn(`[HYBRID-DIRECT] Sanitizer: removed ${before - candles.length} corrupt candles`);
            }
        }
    }

    candles.sort((a, b) => a.time - b.time);

    // 🔥 DOUBLE BUFFER: Begin swap mode (candle push masuk ke staging buffer)
    if (Module._wasm_begin_swap) {
        Module._wasm_begin_swap();
        logInfo(`[SWAP] Begin swap mode — staging ${candles.length} candles`);
    }

    // 🔥 HYBRID V21: Render LANGSUNG ke WASM — INSTANT (gak tunggu IDB write)
    logGood(`[HYBRID-DIRECT] ${candles.length} bars → push WASM (instant render)...`);
    isRendering = true;
    if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(1);

    for (const c of candles) {
        notifyWASM_candle(c.o, c.h, c.l, c.c, c.time, c.v || c.volume || 1);
        if (c.time > lastWasmTime) lastWasmTime = c.time;
    }

    // 🔥 DOUBLE BUFFER: Commit swap (atomic replace g_allCandles["M1"])
    if (Module._wasm_commit_swap) {
        Module._wasm_commit_swap(0);  // 0 = skip HTF rebuild di commit (kita rebuild di bawah)
        logGood(`[SWAP] ✅ Atomic swap committed`);
    }

    if (Module._wasm_rebuild_all_htfs) Module._wasm_rebuild_all_htfs();
    if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
    if (Module._wasm_trigger_goto_live) Module._wasm_trigger_goto_live();
    if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(0);
    isRendering = false;
    downloadedSymbols.add(symbol);
    logGood(`[HYBRID-DIRECT] ✅ ${symbol}: ${candles.length} bars rendered!`);

    // 🔥 HYBRID V21: IDB save di BACKGROUND (gak block UI)
    // Pakai setTimeout(0) supaya yield ke event loop — chart render duluan
    setTimeout(() => {
        saveToIDBBackgroundChunked(symbol, candles).then(() => {
            logGood(`[HYBRID-IDB-BG] ✅ ${symbol}: ${candles.length} bars saved to IDB (background)`);
        }).catch(e => {
            logWarn(`[HYBRID-IDB-BG] Save error: ${e.message}`);
        });
    }, 0);
}

// ════════════════════════════════════════════════════════════════
// 🔥 HYBRID V21: saveToIDBBackgroundChunked
// Save candle ke IDB dengan chunking (5000 per transaction)
// + yield ke UI tiap chunk supaya gak block
// ════════════════════════════════════════════════════════════════
let idbWorker = null;

// 🔥 Init Web Worker untuk IDB background write (anti FPS drop)
function initIDBWorker() {
    if (idbWorker) return;
    try {
        idbWorker = new Worker('web/idb_worker.js');
        idbWorker.onmessage = function(e) {
            const msg = e.data;
            if (msg.type === 'ready') {
                logGood('[IDB-WORKER] ✅ Background writer ready (anti FPS drop)');
            } else if (msg.type === 'progress') {
                logInfo(`[IDB-WORKER] ${msg.symbol}: ${msg.saved}/${msg.total} (chunk ${msg.chunk}/${msg.totalChunks})`);
            } else if (msg.type === 'done') {
                logGood(`[IDB-WORKER] ✅ ${msg.symbol}: ${msg.saved} candles saved (background, non-blocking)`);
            } else if (msg.type === 'error') {
                logWarn(`[IDB-WORKER] ${msg.symbol || ''} error: ${msg.error}`);
            }
        };
        idbWorker.onerror = function(e) {
            logWarn(`[IDB-WORKER] Worker error: ${e.message}`);
            idbWorker = null;  // Fallback ke main thread
        };
        // Init DB di worker
        idbWorker.postMessage({ type: 'init' });
        logInfo('[IDB-WORKER] Spawning background writer...');
    } catch (e) {
        logWarn(`[IDB-WORKER] Failed to spawn worker: ${e.message} → fallback to main thread`);
        idbWorker = null;
    }
}

async function saveToIDBBackgroundChunked(symbol, candles) {
    if (!candles.length) return 0;

    // 🔥 PRIORITY 1: Pakai Web Worker (TRUE background, gak block render loop)
    if (idbWorker) {
        return new Promise((resolve) => {
            const handler = (e) => {
                if (e.data.type === 'done' || e.data.type === 'error') {
                    if (e.data.symbol === symbol) {
                        idbWorker.removeEventListener('message', handler);
                        resolve(e.data.saved || 0);
                    }
                }
            };
            idbWorker.addEventListener('message', handler);
            idbWorker.postMessage({ type: 'save', symbol, candles });
        });
    }

    // 🔥 FALLBACK: Main thread chunked (kalau worker gak available)
    if (!db) return 0;
    const CHUNK_SIZE = 5000;
    const totalChunks = Math.ceil(candles.length / CHUNK_SIZE);
    let savedCount = 0;

    for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
        const start = chunkIdx * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, candles.length);
        const chunk = candles.slice(start, end);

        const data = chunk.map(c => ({
            symbol,
            time: c.time,
            o: c.o, h: c.h, l: c.l, c: c.c,
            v: c.v || c.volume || 1,
            footprint: c.footprint || null
        }));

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
            await new Promise(r => setTimeout(r, 0));
        } catch (e) {
            logWarn(`[IDB-BG] Chunk ${chunkIdx + 1}/${totalChunks} error: ${e.message}`);
        }
    }
    return savedCount;
}

// ════════════════════════════════════════════════════════════════
// 🔥 HYBRID V21: evictOldIDBCandles
// Auto-delete candle yang time-nya lebih lama dari X hari
// Dipanggil sekali saat startup supaya storage gak bengkak
// ════════════════════════════════════════════════════════════════
async function evictOldIDBCandles(maxAgeDays = 30) {
    if (!db) return;
    const cutoffTime = Math.floor(Date.now() / 1000) - (maxAgeDays * 86400);
    let deletedCount = 0;

    try {
        // 🔥 FIX: Cek apakah object store + index 'time' ada dulu
        // Tanpa ini: "The operation failed because the requested database object could not be found"
        const storeNames = Array.from(db.objectStoreNames);
        if (!storeNames.includes(STORE)) {
            logInfo(`[HYBRID-EVICT] Store '${STORE}' belum ada → skip eviction`);
            return;
        }

        const tx = db.transaction([STORE], 'readwrite');
        const store = tx.objectStore(STORE);

        // Cek apakah index 'time' ada
        if (!store.indexNames.contains('time')) {
            logInfo(`[HYBRID-EVICT] Index 'time' belum ada → skip eviction (IDB schema lama)`);
            return;
        }

        const idx = store.index('time');
        const range = IDBKeyRange.upperBound(cutoffTime);

        await new Promise((resolve, reject) => {
            const cursorReq = idx.openCursor(range);
            cursorReq.onsuccess = (e) => {
                const cursor = e.target.result;
                if (cursor) {
                    cursor.delete();
                    deletedCount++;
                    cursor.continue();
                } else {
                    resolve();
                }
            };
            cursorReq.onerror = () => reject(cursorReq.error);
        });

        if (deletedCount > 0) {
            logGood(`[HYBRID-EVICT] 🗑️ Deleted ${deletedCount} candles older than ${maxAgeDays} days`);
        }
    } catch (e) {
        logWarn(`[HYBRID-EVICT] Eviction skipped: ${e.message}`);
    }
}

async function rebuildFullFromDB(symbol) {
    if (!isWasmReady) { console.log('[REBUILD] WASM not ready'); return; }
    if (g_rebuildInProgress) {
        logWarn(`[REBUILD] Skipped (rebuild already in progress) for ${symbol}`);
        return;
    }
    g_rebuildInProgress = true;

    let candles = await getAllCandlesFromDB(symbol);
    if (!candles.length) { logWarn(`[REBUILD] No data for ${symbol}`); g_rebuildInProgress = false; return; }
    candles.sort((a, b) => a.time - b.time);

    // 🛡️ IDB SANITIZER: Hapus candle corrupt
    // 🔥 HYBRID V21: Pindah deletion ke background (gak block UI)
    let corruptTimes = [];
    if (candles.length > 10) {
        const recent = candles.slice(-Math.max(100, Math.floor(candles.length * 0.5)));
        const closes = recent.map(c => c.c).sort((a, b) => a - b);
        const median = closes[Math.floor(closes.length / 2)];
        if (median > 0) {
            const hiLim = median * 5.0;
            const loLim = median * 0.2;
            const before = candles.length;
            for (const c of candles) {
                if (!(c.c >= loLim && c.c <= hiLim && c.h > 0 && c.l > 0)) {
                    corruptTimes.push(c.time);
                }
            }
            candles = candles.filter(c =>
                c.c >= loLim && c.c <= hiLim &&
                c.h > 0 && c.l > 0
            );
            const removed = before - candles.length;
            if (removed > 0) {
                logWarn(`[HYBRID-REBUILD] 🛡️ ${removed} corrupt filtered (median=${median.toFixed(2)})`);
            }
        }
    }

    // 🔥 HYBRID V21: Push ke WASM DULU (instant render)
    logGood(`[HYBRID-REBUILD] ${candles.length} bars → push WASM (instant)...`);
    isRendering = true;
    if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(1);

    for (const c of candles) {
        notifyWASM_candle(c.o, c.h, c.l, c.c, c.time, c.v);
        if (c.time > lastWasmTime) lastWasmTime = c.time;
    }

    if (Module._wasm_rebuild_all_htfs) Module._wasm_rebuild_all_htfs();
    if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(0);
    isRendering = false;
    downloadedSymbols.add(symbol);
    hideLoadingOverlay();
    logGood(`[HYBRID-REBUILD] ✅ ${symbol}: ${candles.length} bars rendered!`);
    g_rebuildInProgress = false;

    // 🔥 HYBRID V21: Delete corrupt di BACKGROUND (gak block UI)
    if (corruptTimes.length > 0) {
        setTimeout(() => {
            try {
                const tx = db.transaction([STORE], 'readwrite');
                const store = tx.objectStore(STORE);
                for (const t of corruptTimes) {
                    store.delete([symbol, t]);
                }
                tx.oncomplete = () => {
                    logGood(`[HYBRID-IDB-BG] 🗑️ ${corruptTimes.length} corrupt deleted from IDB (bg)`);
                };
                tx.onerror = () => {
                    logWarn('[HYBRID-IDB-BG] Failed to delete corrupt from IDB');
                };
            } catch (e) {
                console.warn('[HYBRID-IDB-BG] Delete corrupt error:', e);
            }
        }, 0);
    }
}

// 🔥 NEW: Helper untuk save snapshot + trigger IDBFS sync ke IndexedDB.
//   Dipakai di 3 tempat: binary TURBO path, snapshot gap path, REST fallback path.
//   Snapshot di-save ke /data/ (IDBFS) di main.cpp, tapi perlu FS.syncfs(false)
//   untuk flush ke IndexedDB. Tanpa ini, snapshot hilang saat reload.
function saveSnapshotWithSync(symbol, label = '') {
    if (!Module._wasm_save_snapshot) return;
    try {
        const cnt = Module._wasm_save_snapshot(symbol);
        if (cnt > 0) {
            logGood(`[SNAPSHOT] 💾 Saved ${cnt} candles ${label ? '(' + label + ')' : ''} — instant reload ready!`);
            // Trigger IDBFS sync ke IndexedDB
            if (Module.FS && Module.FS.syncfs) {
                Module.FS.syncfs(false, (err) => {
                    if (!err) {
                        logGood(`[SNAPSHOT] ✅ Synced to IndexedDB — snapshot persist!`);
                    } else {
                        logWarn(`[SNAPSHOT] Sync error: ${err}`);
                    }
                });
            }
        }
    } catch(e) {
        logWarn(`[SNAPSHOT] Save error: ${e.message}`);
    }
}

// =========================================================
// 6. HYPERLIQUID REST ADAPTER (BARU)
// =========================================================

async function fetchFinnhubCandles(uiSymbol, startMs, endMs) {
    const coin = PLATFORM.SYMBOL_MAP[uiSymbol].coin; // misal "OANDA:XAU_USD"
    const startSec = Math.floor(startMs / 1000);
    const endSec = Math.floor(endMs / 1000);
    const apiKey = PLATFORM.FINNHUB_API_KEY;

    if (!apiKey) {
        logErr(`[FH-REST] API Key kosong, tidak bisa fetch history untuk ${uiSymbol}`);
        return [];
    }

    logInfo(`[FH-REST] Fetching ${coin} (${uiSymbol}) candles: ${new Date(startMs).toISOString().slice(0,16)} → ${new Date(endMs).toISOString().slice(0,16)}`);

    try {
        const url = `https://finnhub.io/api/v1/forex/candle?symbol=${coin}&resolution=1&from=${startSec}&to=${endSec}&token=${apiKey}`;
        const resp = await fetch(url);

        if (!resp.ok) {
            logErr(`[FH-REST] HTTP ${resp.status} for ${coin}`);
            return [];
        }

        const data = await resp.json();
        
        // Finnhub mengembalikan status "no_data" jika tidak ada candle di range tsb
        if (data.s !== "ok" || !data.t) {
            logWarn(`[FH-REST] No data/Unexpected response for ${coin}: ${data.s}`);
            return [];
        }

        const count = data.t.length;
        const candles = new Array(count);
        for (let i = 0; i < count; i++) {
            candles[i] = {
                time: data.t[i],          // Finnhub sudah dalam seconds
                o: parseFloat(data.o[i]),
                h: parseFloat(data.h[i]),
                l: parseFloat(data.l[i]),
                c: parseFloat(data.c[i]),
                v: parseFloat(data.v[i]) || 1
            };
        }

        logGood(`[FH-REST] ✅ ${coin}: ${candles.length} candles fetched`);
        return candles;

    } catch (e) {
        logErr(`[FH-REST] Fetch error for ${coin}: ${e.message}`);
        return [];
    }
}

/**
 * Fetch candle history dari Hyperliquid (atau dialihkan ke Finnhub) REST API
 * @param {string} uiSymbol - nama UI (misal "BTCUSDT")
 * @param {number} startMs  - Unix timestamp milliseconds (inclusive)
 * @param {number} endMs    - Unix timestamp milliseconds (inclusive)
 * @returns {Array} candles dalam format {time, o, h, l, c, v}
 */
async function fetchCandlesFromHL(uiSymbol, startMs, endMs) {
    const provider = PLATFORM.SYMBOL_MAP[uiSymbol] ? PLATFORM.SYMBOL_MAP[uiSymbol].provider : "hyperliquid";

    // ── Route ke Binance ─────────────────────────────────────
    if (provider === "binance") {
        // Kalau fetchBinanceCandles ada di config.js, pakai itu
        if (typeof fetchBinanceCandles === "function") {
            return await fetchBinanceCandles(uiSymbol, startMs, endMs);
        }
        // Fallback: inline fetch (kalau config.js belum loaded)
        return await _fetchBinanceCandlesInline(uiSymbol, startMs, endMs);
    }

    // ── Route ke Forex-Poll ─────────────────────────────────
    if (provider === "forex-poll") {
        // Forex-poll tidak punya candle history — hanya live price via polling
        logWarn(`[FOREX-POLL] ${uiSymbol} — no candle history (polling-only provider)`);
        return [];
    }

    // ── Route ke Finnhub ─────────────────────────────────────
    if (provider === "finnhub") {
        return await fetchFinnhubCandles(uiSymbol, startMs, endMs);
    }

    // ── Default: Hyperliquid ─────────────────────────────────
    const coin = getHLCoin(uiSymbol);
    logInfo(`[HL-REST] Fetching ${coin} (${uiSymbol}) candles: ${new Date(startMs).toISOString().slice(0,16)} → ${new Date(endMs).toISOString().slice(0,16)}`);

    try {
        const resp = await fetch(PLATFORM.HL_REST_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                type: "candleSnapshot",
                req: {
                    coin: coin,
                    interval: "1m",
                    startTime: startMs,
                    endTime: endMs
                }
            })
        });

        if (!resp.ok) {
            logErr(`[HL-REST] HTTP ${resp.status} for ${coin}`);
            return [];
        }

        const data = await resp.json();
        if (!Array.isArray(data)) {
            logWarn(`[HL-REST] Unexpected response for ${coin}`);
            return [];
        }

        const candles = data.map(c => ({
            time: Math.floor(c.t / 1000),   // HL pakai ms → kita pakai seconds
            o: parseFloat(c.o),
            h: parseFloat(c.h),
            l: parseFloat(c.l),
            c: parseFloat(c.c),
            v: parseFloat(c.v) || 1
        }));

        logGood(`[HL-REST] ✅ ${coin}: ${candles.length} candles fetched`);
        return candles;

    } catch (e) {
        logErr(`[HL-REST] Fetch error for ${coin}: ${e.message}`);
        return [];
    }
}

/**
 * Inline Binance candle fetch (fallback kalau config.js fetchBinanceCandles belum loaded)
 */
async function _fetchBinanceCandlesInline(uiSymbol, startMs, endMs) {
    const entry = PLATFORM.SYMBOL_MAP[uiSymbol];
    const coin = entry ? entry.coin : uiSymbol + "USDT";
    const interval = "1m";
    const limit = 1500;
    let allCandles = [];
    let currentEnd = endMs;

    logInfo(`[BN-REST] Fetching ${coin} (${uiSymbol})...`);

    try {
        while (true) {
            const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${coin}&interval=${interval}&endTime=${currentEnd}&limit=${limit}`;
            const resp = await fetch(url);
            if (!resp.ok) { logErr(`[BN-REST] HTTP ${resp.status} for ${coin}`); break; }

            const data = await resp.json();
            if (!Array.isArray(data) || data.length === 0) break;

            const batch = data.map(c => ({
                time: Math.floor(c[0] / 1000),
                o: parseFloat(c[1]), h: parseFloat(c[2]), l: parseFloat(c[3]),
                c: parseFloat(c[4]), v: parseFloat(c[5]) || 1
            }));

            allCandles = [...batch, ...allCandles];
            if (batch[0].time * 1000 <= startMs) break;
            currentEnd = batch[0].time * 1000 - 1;
            await new Promise(r => setTimeout(r, 80));
        }

        allCandles = allCandles.filter(c => c.time * 1000 >= startMs && c.time * 1000 <= endMs);
        const seen = new Set();
        allCandles = allCandles.filter(c => { if (seen.has(c.time)) return false; seen.add(c.time); return true; });
        allCandles.sort((a, b) => a.time - b.time);

        logGood(`[BN-REST] ✅ ${coin}: ${allCandles.length} candles`);
        return allCandles;
    } catch (e) {
        logErr(`[BN-REST] Error: ${e.message}`);
        return [];
    }
}

/**
 * Fetch historical candles dengan PAGINATION otomatis
 * Hyperliquid limit ~5000 candle per request. Fungsi ini fetch berulang
 * sampai tercapai targetBars atau data habis.
 *
 * @param {string} uiSymbol   - nama UI
 * @param {number} targetBars - jumlah bar yang diinginkan
 * @param {number} endMs      - waktu akhir (default: sekarang)
 * @returns {Array} all candles sorted oldest→newest
 */
async function fetchHistoryPaginated(uiSymbol, targetBars, endMs = Date.now()) {
    const PAGE_SIZE = 5000;
    let allCandles = [];
    let currentEnd = endMs;
    let pages = 0;
    const maxPages = Math.ceil(targetBars / PAGE_SIZE) + 1;

    while (allCandles.length < targetBars && pages < maxPages) {
        // Hitung start: targetBars sisa × 60 detik per bar × 1000 ms
        const remaining = targetBars - allCandles.length;
        const barsToFetch = Math.min(remaining, PAGE_SIZE);
        const startMs = currentEnd - (barsToFetch * 60 * 1000);

        const pct = Math.round((allCandles.length / targetBars) * 100);
        updateProgress(allCandles.length, targetBars, "Downloading");

        const batch = await fetchCandlesFromHL(uiSymbol, startMs, currentEnd);
        if (!batch.length) {
            logInfo(`[HL-REST] No more history for ${uiSymbol} (page ${pages+1})`);
            break;
        }

        allCandles = [...batch, ...allCandles]; // prepend (batch lebih lama)
        pages++;

        // Geser window ke belakang
        const oldestInBatch = batch[0].time * 1000;
        currentEnd = oldestInBatch - 1; // -1 ms agar tidak overlap

        logInfo(`[HL-REST] Page ${pages}: +${batch.length} | total: ${allCandles.length}/${targetBars}`);

        // Yield sedikit agar UI tidak freeze
        await new Promise(r => setTimeout(r, 100));
    }

    // Deduplicate by time
    const seen = new Set();
    allCandles = allCandles.filter(c => {
        if (seen.has(c.time)) return false;
        seen.add(c.time);
        return true;
    });

    allCandles.sort((a, b) => a.time - b.time);
    logGood(`[HL-REST] ✅ Pagination done: ${allCandles.length} unique candles (${pages} pages)`);
    return allCandles;
}

/**
 * Gap fill: fetch candle dari fromTime sampai sekarang
 */
async function fetchGapCandles(uiSymbol, fromTimeSec) {
    const startMs = (fromTimeSec + 60) * 1000; // +60s agar tidak overlap candle terakhir
    const endMs   = Date.now();
    const gapMinutes = Math.floor((endMs - startMs) / 60000);
    logInfo(`[GAP] ${uiSymbol}: fetching ${gapMinutes}m gap...`);
    return await fetchCandlesFromHL(uiSymbol, startMs, endMs);
}

// ═══════════════════════════════════════════════════════════════════
// 🔥 V30 GAP SENSOR — sensor "chart belum lengkap sampai sekarang?"
// (merge ke base ON-DEMAND V29: lazy load tetap engine-driven, TANPA
//  background preload semua part — preload hanya kalau PLATFORM.BIN_PRELOAD=true)
//
// MASALAH (log 2026-10-31, first visit lewat picker):
//   binary part11 render 7.250 candle (OK) → BIN-GAP-BG fire-and-forget
//   fetch gap 850m → HL REST 504 (network) → TIDAK ADA YANG CEK ULANG
//   → chart stale 14 jam sampai user reload. Reload "kok benar"?
//   Karena reload me-run ulang seluruh alur load → gap fill percobaan
//   ke-2 berhasil. Bukan karena ada sensor yang cek.
//
// SENSOR (blok ini):
//   Loop 5 detik: kalau candle terakhir chart (lastWasmTime) masih
//   > 3 menit dari now → fill gap (auto-route provider) → gagal?
//   retry backoff 2s→5s→10s→20s→40s→60s sampai fresh.
//   First visit jadi sama benarnya dengan reload — TANPA perlu reload.
//
//   + holdLive: candle/tick live DITAHAN di buffer selama gap fill jalan
//     (cegah race KASUS 3A: gap candle push_back SETELAH candle live
//     → array nggak urut → HTF/render kacau). Setelah gap masuk, buffer
//     di-flush urut → array selalu sorted.
// ═══════════════════════════════════════════════════════════════════
const g_gapSensor = {
    timer:        null,
    inFlight:     false,     // shared: sensor + BIN-GAP-BG + SNAPSHOT-GAP (jangan dobel fetch)
    holdLive:     false,     // true → tahan push candle/tick live utk CURRENT_SYMBOL
    liveBuffer:   new Map(), // time(sec) → {time,o,h,l,c,v} (revisi terakhir per menit menang)
    attempt:      0,
    nextTryAt:    0,
    staleSec:     180,       // candle terakhir harus <= 3 menit dari now (crypto/gold 24/7)
    pollMs:       5000,
    maxBackoffMs: 60000
};

function gapSensorShouldSkip() {
    // Forex/ECB poll: tidak ada candle history — stale itu normal, JANGAN fill
    try {
        if (typeof getProvider === 'function' && getProvider(CURRENT_SYMBOL) === 'forex-poll') return true;
    } catch (_) {}
    // Replay aktif: live feed memang diputus (gate) — jangan buang fetch
    try {
        if (typeof Module !== 'undefined' && Module && Module._wasm_get_replay_gate
            && Module._wasm_get_replay_gate() === 1) return true;
    } catch (_) {}
    return false;
}

function gapSensorBackoffMs() {
    // 2s → 5s → 10s → 20s → 40s → 60s (max)
    const ladder = [2000, 5000, 10000, 20000, 40000, 60000];
    return ladder[Math.min(Math.max(g_gapSensor.attempt - 1, 0), ladder.length - 1)];
}

function gapSensorFlushLive() {
    if (g_gapSensor.liveBuffer.size === 0) return;
    const arr = [...g_gapSensor.liveBuffer.values()].sort((a, b) => a.time - b.time);
    g_gapSensor.liveBuffer.clear();
    for (const c of arr) {
        notifyWASM_candle(c.o, c.h, c.l, c.c, c.time, c.v || 1);
        if (c.time > lastWasmTime) lastWasmTime = c.time;
    }
    logInfo(`[GAP-SENSOR] ⏩ +${arr.length} live candle (yang tertahan) di-flush urut`);
}

function gapSensorCheck() {
    if (!g_initialLoadDone || isDownloading || isRendering) return;
    if (g_gapSensor.inFlight) return;
    if (Date.now() < g_gapSensor.nextTryAt) return;
    if (gapSensorShouldSkip()) return;

    const lastT = lastWasmTime;
    if (lastT <= 0) return; // belum ada data sama sekali
    const nowT = Math.floor(Date.now() / 1000);
    if (nowT - lastT <= g_gapSensor.staleSec) { // fresh ✅
        if (g_gapSensor.attempt > 0)
            logGood(`[GAP-SENSOR] ✅ ${CURRENT_SYMBOL} fresh lagi (lag ${nowT - lastT}s) — reset backoff`);
        g_gapSensor.attempt = 0;
        return;
    }

    const lagMin = Math.floor((nowT - lastT) / 60);
    logInfo(`[GAP-SENSOR] 👁️ ${CURRENT_SYMBOL}: candle terakhir ${lagMin}m lalu → belum lengkap → fill (attempt ${g_gapSensor.attempt + 1})`);
    gapFillUnified(lastT, `SENSOR#${g_gapSensor.attempt + 1}`);
}

async function gapFillUnified(fromTimeSec, tag) {
    if (g_gapSensor.inFlight) return;
    const sym = CURRENT_SYMBOL; // 🔥 capture — kalau user ganti symbol mid-fetch, jangan push candle simbol lama ke chart baru
    g_gapSensor.inFlight = true;
    g_gapSensor.holdLive  = true;
    try {
        const gapMin = Math.max(1, Math.floor((Date.now() / 1000 - fromTimeSec) / 60));
        let candles;
        if (gapMin > 4500) {
            // Gap gede (>3 hari) → pagination (alur lama BIN-GAP-BG)
            candles = await fetchHistoryPaginated(sym, gapMin);
        } else if (typeof fetchCandles === 'function') {
            // 🔥 Auto-route provider: Gold→Binance | Crypto→Hyperliquid | Forex→[] (skip)
            candles = await fetchCandles(sym, (fromTimeSec + 60) * 1000, Date.now());
        } else {
            candles = await fetchGapCandles(sym, fromTimeSec);
        }

        // Symbol berubah saat fetch jalan → hasil tidak valid lagi → drop
        if (sym !== CURRENT_SYMBOL) {
            g_gapSensor.liveBuffer.clear();
            logWarn(`[GAP-SENSOR] ⏭️ ${tag}: symbol ganti mid-fill (${sym}→${CURRENT_SYMBOL}) → buang hasil`);
            return;
        }

        if (candles && candles.length > 0) {
            if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(1);
            isRendering = true;

            // Sort oldest→newest (supaya KASUS 1 jalan di wasm_push_candle)
            candles.sort((a, b) => a.time - b.time);

            for (const c of candles) {
                notifyWASM_candle(c.o, c.h, c.l, c.c, c.time, c.v || 1);
                if (c.time > lastWasmTime) lastWasmTime = c.time;
            }

            // 🔥 Live candle yang tertahan masuk SETELAH gap (urut waktu — race KASUS 3A aman)
            gapSensorFlushLive();

            if (Module._wasm_rebuild_all_htfs) Module._wasm_rebuild_all_htfs();
            if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
            if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(0);
            isRendering = false;
            if (Module._wasm_trigger_goto_live) Module._wasm_trigger_goto_live();

            // Simpan ke IDB background
            addToBuffer(sym, candles);
            flushBuffer();

            g_gapSensor.attempt = 0;
            logGood(`[GAP-SENSOR] ✅ ${tag}: +${candles.length.toLocaleString()} candle — chart fresh sampai sekarang!`);
        } else {
            // Response kosong (provider gak punya data / pasar sepi) → backoff ringan, jangan spam
            g_gapSensor.attempt++;
            const backoff = gapSensorBackoffMs();
            g_gapSensor.nextTryAt = Date.now() + backoff;
            logWarn(`[GAP-SENSOR] ${tag}: response kosong → cek lagi ${Math.round(backoff / 1000)}s`);
            if (sym === CURRENT_SYMBOL) gapSensorFlushLive();
        }
    } catch (e) {
        g_gapSensor.attempt++;
        const backoff = gapSensorBackoffMs();
        g_gapSensor.nextTryAt = Date.now() + backoff;
        logWarn(`[GAP-SENSOR] ❌ ${tag}: ${e.message} → retry ${Math.round(backoff / 1000)}s (attempt ${g_gapSensor.attempt})`);
        // Jangan tahan live terlalu lama — flush dulu (symbol masih sama = aman)
        if (sym === CURRENT_SYMBOL) gapSensorFlushLive();
        if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(0);
        isRendering = false;
    } finally {
        g_gapSensor.holdLive = false;
        g_gapSensor.inFlight = false;
    }
}

function startGapSensor() {
    if (g_gapSensor.timer) clearInterval(g_gapSensor.timer);
    g_gapSensor.attempt = 0;
    g_gapSensor.nextTryAt = 0;
    g_gapSensor.liveBuffer.clear();
    g_gapSensor.timer = setInterval(gapSensorCheck, g_gapSensor.pollMs);
    logInfo(`[GAP-SENSOR] 👁️ aktif utk ${CURRENT_SYMBOL} — pantau right-edge tiap ${g_gapSensor.pollMs / 1000}s`);
}

/**
 * Lazy load: fetch candle lebih lama dari beforeTime
 */
async function fetchOlderCandles(uiSymbol, beforeTimeSec, limitBars) {
    const endMs   = beforeTimeSec * 1000;
    const startMs = endMs - (limitBars * 60 * 1000);
    logInfo(`[LAZY] ${uiSymbol}: fetching ${limitBars} older candles...`);
    return await fetchCandlesFromHL(uiSymbol, startMs, endMs);
}

/**
 * Download dan parse binary candle file (.bin) dari folder data/
 * Format MTVC: Header(12 bytes) + Body(N × 24 bytes)
 *   Header: Magic"MTVC"(4) + Version uint32(4) + Count uint32(4)
 *   Candle: time uint32(4) + open float32(4) + high float32(4)
 *           + low float32(4) + close float32(4) + vol float32(4)
 *
 * File ini di-generate dari candles.db via export_candles_binary.py
 * dan di-upload ke GitHub bersama project.
 * Hanya dipakai saat user pertama kali buka (IndexedDB kosong).
 */
async function downloadBinaryHistory(uiSymbol) {
    const url = `data/${uiSymbol}.bin`;
    logInfo(`[BIN] ⬇️ Syncing ${url}...`);
    showLoadingOverlay(`Synchronizing ${uiSymbol}...`, 5);

    try {
        const resp = await fetch(url);
        if (!resp.ok) {
            logWarn(`[BIN] ${url} not found (HTTP ${resp.status}) → fallback HL REST`);
            return null;
        }

        const contentLength = resp.headers.get('content-length');
        const totalBytes = contentLength ? parseInt(contentLength) : 0;

        // Stream download dengan progress
        let buffer;
        if (totalBytes > 0 && resp.body && resp.body.getReader) {
            const reader = resp.body.getReader();
            const chunks = [];
            let received = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                chunks.push(value);
                received += value.length;
                const pct = Math.round((received / totalBytes) * 40); // 0-40%
                showLoadingOverlay(`Synchronizing ${uiSymbol}`, pct);
            }
            // Gabungkan chunks
            const merged = new Uint8Array(received);
            let pos = 0;
            for (const chunk of chunks) {
                merged.set(chunk, pos);
                pos += chunk.length;
            }
            buffer = merged.buffer;
        } else {
            buffer = await resp.arrayBuffer();
        }

        const view = new DataView(buffer);

        // Parse header (12 bytes)
        if (buffer.byteLength < 12) {
            logErr(`[BIN] File terlalu kecil: ${buffer.byteLength} bytes`);
            return null;
        }
        const magic = String.fromCharCode(
            view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)
        );
        if (magic !== 'MTVC') {
            logErr(`[BIN] Invalid magic: "${magic}" (expected MTVC)`);
            return null;
        }

        const version = view.getUint32(4, true);  // little-endian
        const count   = view.getUint32(8, true);

        logInfo(`[BIN] Format MTVC v${version} — ${count.toLocaleString()} candles`);

        // Parse body
        const HEADER  = 12;
        const CANDLE  = 24;  // 6 × float32/uint32
        const expectedSize = HEADER + (count * CANDLE);
        if (buffer.byteLength < expectedSize) {
            logErr(`[BIN] Ukuran file tidak sesuai: ${buffer.byteLength} < ${expectedSize}`);
            return null;
        }

        showLoadingOverlay(`Processing Data...`, 45);

        const candles = new Array(count);
        for (let i = 0; i < count; i++) {
            const off = HEADER + (i * CANDLE);
            candles[i] = {
                time: view.getUint32(off,      true),
                o:    view.getFloat32(off + 4,  true),
                h:    view.getFloat32(off + 8,  true),
                l:    view.getFloat32(off + 12, true),
                c:    view.getFloat32(off + 16, true),
                v:    view.getFloat32(off + 20, true)
            };
        }

        logGood(`[BIN] ✅ ${candles.length.toLocaleString()} candles parsed dari ${uiSymbol}.bin`);
        return candles;

    } catch (e) {
        logErr(`[BIN] Download error: ${e.message}`);
        return null;
    }
}

// =========================================================
// 6b. BINARY CHUNK STREAMING SYSTEM
// =========================================================
// Memuat history dari file .bin yang dipecah per 50k candle:
//   data/BTCUSDT_index.json  → metadata (parts, range)
//   data/BTCUSDT_part1.bin   → 50k candle terlama
//   data/BTCUSDT_part2.bin   → 50k candle berikutnya
//   data/BTCUSDT_part3.bin   → candle terbaru (load pertama)
//
// Alur saat simbol dipilih:
//   1. loadBinaryChunkNewest() → ambil part terbaru
//   2. Chart muncul instan, gap fill via API di background
//   3. User scroll kiri → loadBinaryChunkOlder() → part lebih tua
// =========================================================

// State per-symbol: part mana yang sudah di-load
const g_binChunkState = {};

// 🔥 NEW: In-memory cache untuk parsed binary chunks.
// Map<symbol, Map<partNum, Array<candle>>>
// Tujuan: lazy load INSTANT (skip network + parse) saat user scroll kiri.
// Preload berjalan di background setelah initial render selesai.
const g_binChunkCache = new Map();

function binCacheGet(symbol, partNum) {
    const symMap = g_binChunkCache.get(symbol);
    if (!symMap) return null;
    return symMap.get(partNum) || null;
}

function binCacheSet(symbol, partNum, candles) {
    if (!g_binChunkCache.has(symbol)) g_binChunkCache.set(symbol, new Map());
    g_binChunkCache.get(symbol).set(partNum, candles);
}

function binCacheClearSymbol(symbol) {
    g_binChunkCache.delete(symbol);
}

// ═══════════════════════════════════════════════════════════════
// 🔥 V29.2.2 — BINARY DATA VERSION GUARD (separate from WASM build)
//   Deteksi binary update (candle baru) via window.BINARY_DATA_VERSION.
//   Script bump_binary_version.py hash data/*_index.json → stamp versi
//   ke app.html. Saat versi beda dgn localStorage.MTV_binDataVer:
//     1. Purge SW BINARY_CACHE (postMessage ke sw.js)
//     2. Purge IDB candles store (postMessage ke idb_worker)
//     3. Reset g_binChunkState SEMUA symbol (loadedParts → mulai dari 0)
//     4. Reset localStorage MTV_binChunkMeta_v1 (loadedParts semua symbol)
//     5. Simpan MTV_binDataVer = versi baru
//   Hasil: chart mulai fresh — fetch binary baru dari server, IDB kosong.
// ═══════════════════════════════════════════════════════════════
const BIN_DATA_VER_KEY = 'MTV_binDataVer';

async function purgeAllBinaryState(reason) {
    logWarn(`[BIN-VER] 🔄 Binary update detected → purge all binary state (${reason})`);

    // 1. Purge SW BINARY_CACHE (.bin files) supaya fetch berikutnya dapat fresh
    try {
        if (navigator.serviceWorker?.controller) {
            navigator.serviceWorker.controller.postMessage({ type: 'PURGE_BINARY_CACHE' });
            logInfo('[BIN-VER] → SW PURGE_BINARY_CACHE dispatched');
        }
    } catch (e) { logWarn(`[BIN-VER] SW purge skip: ${e.message}`); }

    // 2. Purge IDB candles store (background worker) supaya lazy load fresh
    try {
        if (typeof idbWorker !== 'undefined' && idbWorker) {
            idbWorker.postMessage({ type: 'clear-all' });
            logInfo('[BIN-VER] → idbWorker clear-all dispatched');
        } else {
            logWarn('[BIN-VER] idbWorker belum siap → IDB purge skip (binary fetch tetap jalan, IDB lama mungkin masih ada)');
        }
    } catch (e) { logWarn(`[BIN-VER] IDB purge skip: ${e.message}`); }

    // 3. Reset g_binChunkState semua symbol + in-memory binCache
    for (const sym of Object.keys(g_binChunkState)) {
        binCacheClearSymbol(sym);
        delete g_binChunkState[sym];
    }
    logInfo('[BIN-VER] → g_binChunkState + g_binChunkCache cleared');

    // 4. Reset localStorage MTV_binChunkMeta_v1 (loadedParts semua symbol hilang)
    try { localStorage.removeItem(BIN_META_KEY); } catch (e) {}
    logInfo('[BIN-VER] → localStorage MTV_binChunkMeta_v1 purged');
}

/**
 * Cek apakah binary data version berubah. Dipanggil dari onRuntimeInitialized
 * (sebelum connectWS, sebelum load data) supaya purge terjadi dini.
 * @returns {boolean} true kalau versi berubah (purge sudah dilakukan)
 */
async function checkBinaryVersion() {
    // Versi kosong = dev belum jalankan bump_binary_version.py → skip guard
    // (kompatibel dgn workflow lama, tidak ada purge, pakai cache biasa).
    const newVer = (typeof window.BINARY_DATA_VERSION === 'string')
        ? window.BINARY_DATA_VERSION : '';
    if (!newVer) return false;

    let oldVer = '';
    try { oldVer = localStorage.getItem(BIN_DATA_VER_KEY) || ''; } catch (e) {}

    if (oldVer === newVer) {
        logInfo(`[BIN-VER] ✅ Binary version sama (${newVer}) → pakai cache`);
        return false;
    }

    // 🔥 Versi beda → purge semua binary state, mulai fresh
    await purgeAllBinaryState(`${oldVer || '(kosong)'} → ${newVer}`);
    try { localStorage.setItem(BIN_DATA_VER_KEY, newVer); } catch (e) {}
    logGood(`[BIN-VER] ✅ Binary version updated & persisted: ${newVer}`);
    return true;
}

// ═══════════════════════════════════════════════════════════════
// 🔥 FIX LEAK V29.2.1 (opsi 1 — persist loadedParts):
//   g_binChunkState HIDUP DI RAM SAJA → reload → loadedParts hilang →
//   ensureBinChunkState init asumsi buta loadedParts=[parts] →
//   lazy load coba part N-1 → range-check SKIP (overlap dgn data
//   snapshot/IDB part yang sudah pernah diambil) → return [] dibaca
//   "semua binary habis" → HL REST kosong (data terlalu tua) →
//   g_noMoreHistory.add() → part N-2..1 TERKUNCI selamanya meski
//   file .bin-nya masih ada di server.
//
//   Fix: persist {loadedParts, totalParts, allDone} per symbol ke
//   localStorage (meta ~100 byte; sync; TIDAK menyentuh schema IDB
//   / idb_worker.js → zero race, zero migration).
// ═══════════════════════════════════════════════════════════════
const BIN_META_KEY = 'MTV_binChunkMeta_v1';

function binMetaLoad() {
    try {
        const raw = localStorage.getItem(BIN_META_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        // localStorage disabled (private mode / quota) → fallback in-memory (perilaku lama)
        return {};
    }
}

function binMetaSave(symbol) {
    try {
        const state = g_binChunkState[symbol];
        if (!state) return;
        // Normalisasi urutan — push() menghasilkan [11,10,9]; logic pakai Set jadi
        // urutan tidak kritis, tapi data tersimpan yang konsisten memudahkan debug.
        state.loadedParts.sort((a, b) => a - b);
        const meta = binMetaLoad();
        meta[symbol] = {
            totalParts:  state.totalParts,
            loadedParts: state.loadedParts,
            allDone:     state.allDone,
            savedAt:     Date.now()
        };
        localStorage.setItem(BIN_META_KEY, JSON.stringify(meta));
    } catch (e) {
        logWarn(`[BIN-META] save gagal (localStorage?): ${e.message}`);
    }
}

/**
 * Merge state in-memory dengan meta tersimpan (session sebelumnya).
 * - loadedParts = UNION (part tersimpan ∪ part terbaru) — part terbaru
 *   selalu dihitung "ada" karena chart/snapshot/IDB pasti render sampai newest.
 * - Filter part di luar range 1..totalParts (kalau binary di-regenerate
 *   dan jumlah part berubah).
 * - allDone dihitung ulang dari panjang hasil union.
 * @returns {boolean} true kalau meta tersimpan ditemukan & di-merge
 */
function _binMergeSavedMeta(uiSymbol) {
    const state = g_binChunkState[uiSymbol];
    if (!state) return false;
    const saved = binMetaLoad()[uiSymbol];
    if (!saved || !Array.isArray(saved.loadedParts) || !saved.loadedParts.length) return false;

    const merged = new Set(state.loadedParts);
    for (const p of saved.loadedParts) {
        if (p >= 1 && p <= state.totalParts) merged.add(p);
    }
    state.loadedParts = [...merged].sort((a, b) => a - b);
    state.allDone = state.loadedParts.length >= state.totalParts;
    logInfo(`[BIN-META] ♻️ ${uiSymbol}: restore loadedParts=[${state.loadedParts}] dari localStorage (allDone=${state.allDone})`);
    return true;
}

/**
 * Parse buffer MTVC (format binary candle) → array candle objects.
 * Header: 12 bytes (4 magic + 4 version uint32 + 4 count uint32)
 * Body:   count × 24 bytes (time uint32 + o/h/l/c/v float32 each)
 */
function parseMTVCBuffer(buffer, label) {
    const view = new DataView(buffer);
    if (buffer.byteLength < 12) {
        logErr(`[BIN-CHUNK] ${label}: terlalu kecil (${buffer.byteLength} bytes)`);
        return null;
    }
    const magic = String.fromCharCode(
        view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)
    );
    if (magic !== 'MTVC') {
        logErr(`[BIN-CHUNK] ${label}: invalid magic "${magic}"`);
        return null;
    }
    const version = view.getUint32(4, true);
    const count   = view.getUint32(8, true);
    const HEADER  = 12;
    const STRIDE  = 24;
    if (buffer.byteLength < HEADER + count * STRIDE) {
        logErr(`[BIN-CHUNK] ${label}: ukuran tidak sesuai`);
        return null;
    }
    const candles = new Array(count);
    for (let i = 0; i < count; i++) {
        const off = HEADER + i * STRIDE;
        candles[i] = {
            time: view.getUint32 (off,      true),
            o:    view.getFloat32(off +  4, true),
            h:    view.getFloat32(off +  8, true),
            l:    view.getFloat32(off + 12, true),
            c:    view.getFloat32(off + 16, true),
            v:    view.getFloat32(off + 20, true)
        };
    }
    logGood(`[BIN-CHUNK] ✅ ${label}: ${count.toLocaleString()} candles (MTVC v${version})`);
    return candles;
}

/**
 * Ambil index JSON untuk sebuah symbol.
 * Format: { symbol, parts, total_candles, oldest_epoch, newest_epoch, ... }
 * Returns: object index atau null jika tidak ada.
 */
async function fetchBinIndex(uiSymbol) {
    try {
        // 🔥 V29.2.2: append ?v=BINARY_DATA_VERSION supaya SW cache key berubah
        // tiap versi (lihat sw.js: _index.json network-first + cacheFirst untuk .bin).
        // Versi kosong (dev belum jalankan bump_binary_version.py) → URL murni,
        // kompatibel dgn cache lama.
        const v = (typeof window.BINARY_DATA_VERSION === 'string' && window.BINARY_DATA_VERSION)
            ? `?v=${window.BINARY_DATA_VERSION}` : '';
        const resp = await fetch(`data/${uiSymbol}_index.json${v}`);
        if (!resp.ok) return null;
        return await resp.json();
    } catch (e) {
        return null;
    }
}

/**
 * Download satu part binary dan parse.
 * @param {string} uiSymbol  - misal "BTCUSDT"
 * @param {number} partNum   - nomor part (1-based)
 * @param {number} totalParts
 * @returns {Array|null}
 */
async function fetchBinPart(uiSymbol, partNum, totalParts) {
    // 🔥 Cek cache dulu — instant return kalau sudah pernah di-fetch/preload
    const cached = binCacheGet(uiSymbol, partNum);
    if (cached) {
        logInfo(`[BIN-CHUNK] 💾 Cache hit: ${uiSymbol}_part${partNum} (${cached.length.toLocaleString()} candles)`);
        return cached;
    }

    // 🔥 V29.2.2: append ?v=BINARY_DATA_VERSION → URL beda tiap versi →
    // SW cache-miss → fetch fresh. Versi kosong → URL murni (kompatibel lama).
    const v = (typeof window.BINARY_DATA_VERSION === 'string' && window.BINARY_DATA_VERSION)
        ? `?v=${window.BINARY_DATA_VERSION}` : '';
    const fname = `data/${uiSymbol}_part${partNum}.bin${v}`;
    logInfo(`[BIN-CHUNK] ⬇️ Fetching ${fname} (part ${partNum}/${totalParts})...`);
    try {
        const resp = await fetch(fname);
        if (!resp.ok) {
            logWarn(`[BIN-CHUNK] ${fname} — HTTP ${resp.status}`);
            return null;
        }
        const buffer = await resp.arrayBuffer();
        const candles = parseMTVCBuffer(buffer, fname);
        // 🔥 Simpan ke cache supaya下次 lazy load instant
        if (candles) binCacheSet(uiSymbol, partNum, candles);
        return candles;
    } catch (e) {
        logErr(`[BIN-CHUNK] Error fetching ${fname}: ${e.message}`);
        return null;
    }
}

/**
 * 🔥 PRELOAD: Fetch + parse semua part binary di background setelah initial render.
 * Simpan ke g_binChunkCache supaya saat user scroll kiri, lazy load INSTANT.
 *
 * Strategi:
 *   - Preload dari part (N-1) ke part 1 (urutan paling baru → paling lama)
 *   - Delay 50ms antar part supaya tidak block UI rendering
 *   - Stop otomatis kalau user switch symbol
 *
 * @param {string} uiSymbol
 * @param {number} totalParts
 */
// 🔥 ON-DEMAND MODE (engine-driven lazy load) — toggle di config.js:
//   PLATFORM.BIN_PRELOAD = true  → aktifkan lagi background preload semua part
//   PLATFORM.IDB_UPGRADE = true  → aktifkan lagi auto-prepend IDB pasca-reload
//   Default: false (ON-DEMAND) — reload hanya render part terbaru.
//   Data lama (bin part 1..N-1 / IDB 200k) HANYA diambil saat mesin minta:
//   user scroll kiri → C++ fire onNearLeftEdge → lazy load (IDB → bin → REST).
//   Ini eliminasi freeze pasca-reload (dulu: parse 200k + prepend 200k +
//   rebuild semua HTF + GoToLive — semua jalan diam-diam tanpa request mesin).
const g_binPreloadEnabled = (typeof PLATFORM !== 'undefined' && PLATFORM.BIN_PRELOAD === true);
const g_idbUpgradeEnabled = (typeof PLATFORM !== 'undefined' && PLATFORM.IDB_UPGRADE === true);

const g_preloadInProgress = new Set();

async function preloadBinaryChunks(uiSymbol, totalParts) {
    if (g_preloadInProgress.has(uiSymbol)) return;
    if (totalParts <= 1) return;  // cuma 1 part, gak perlu preload
    g_preloadInProgress.add(uiSymbol);

    logInfo(`[BIN-PRELOAD] 🔄 ${uiSymbol}: background preload ${totalParts - 1} part(s)...`);

    try {
        for (let p = totalParts - 1; p >= 1; p--) {
            // Stop kalau user switch symbol
            if (CURRENT_SYMBOL !== uiSymbol) {
                logInfo(`[BIN-PRELOAD] ⏹️ ${uiSymbol}: user switch symbol, stop preload at part ${p + 1}`);
                break;
            }
            // 🔥 SKIP kalau IDB upgrade sudah mark all parts as loaded.
            //   IDB punya semua data → lazy load ambil dari IDB, gak perlu preload binary.
            const state = g_binChunkState[uiSymbol];
            if (state && state.allDone) {
                logInfo(`[BIN-PRELOAD] ⏹️ ${uiSymbol}: state.allDone=true (IDB has full data), skip preload`);
                break;
            }
            // Skip kalau sudah ada di cache
            if (binCacheGet(uiSymbol, p)) continue;

            // 🔥 FIX: Yield 50ms → 200ms antar part supaya gak CPU burst.
            //   Parsing MTVC buffer (50k candle × DataView loop) = CPU heavy.
            //   Dengan 200ms yield, render frame bisa jalan di sela-sela parse.
            await new Promise(r => setTimeout(r, 200));

            // 🔥 RE-CHECK state.allDone setelah yield (mungkin IDB upgrade selesai saat yield)
            const stateAfter = g_binChunkState[uiSymbol];
            if (stateAfter && stateAfter.allDone) {
                logInfo(`[BIN-PRELOAD] ⏹️ ${uiSymbol}: state.allDone=true setelah yield, skip preload`);
                break;
            }

            const v2 = (typeof window.BINARY_DATA_VERSION === 'string' && window.BINARY_DATA_VERSION)
                ? `?v=${window.BINARY_DATA_VERSION}` : '';
            const fname = `data/${uiSymbol}_part${p}.bin${v2}`;
            try {
                const resp = await fetch(fname);
                if (!resp.ok) {
                    logWarn(`[BIN-PRELOAD] ${fname} — HTTP ${resp.status}, skip`);
                    continue;
                }
                const buffer = await resp.arrayBuffer();
                const candles = parseMTVCBuffer(buffer, fname);
                if (candles) {
                    binCacheSet(uiSymbol, p, candles);
                    logInfo(`[BIN-PRELOAD] ✅ ${uiSymbol}_part${p}: ${candles.length.toLocaleString()} cached`);
                }
            } catch (e) {
                logWarn(`[BIN-PRELOAD] ${fname} error: ${e.message}`);
            }
        }
        logGood(`[BIN-PRELOAD] 🎉 ${uiSymbol}: preload selesai — lazy load siap instant!`);
    } finally {
        g_preloadInProgress.delete(uiSymbol);
    }
}

/**
 * 🔥 PUSH VIA PREPEND (V30.1 CHUNKED): Sisipkan 50k+ candle lebih lama ke WASM
 *    tanpa clear chart — sekarang per-CHUNK dengan yield ke render loop!
 *
 * Pakai 3 WASM function:
 *   1. wasm_begin_prepend()       → mulai sesi, clear buffer internal (SEKALI)
 *   2. wasm_prepend_candle(o,h,l,c,t,v) → push 1 candle ke buffer (loop dari JS,
 *      dipecah chunk PREPEND_CHUNK_SIZE candle → yield rAF antar chunk)
 *   3. wasm_end_prepend()         → sort + merge ke depan M1 + auto-skip overlap
 *                                   + offset viewCenterIndex +N (view gak loncat)
 *
 * Setelah itu panggil wasm_rebuild_all_htfs() supaya indikator HTF update.
 *
 * 🔥 V30.1 SMOOTH PREPEND (Opsi C — pure JS, tanpa rebuild WASM):
 *   Dulu: 20k candle = 20.000× ccall TANPA yield = 45-50ms border-crossing
 *         + sort/merge + HTF rebuild → TOTAL ~76ms BLOCKING = 4-5 frame drop.
 *   Sekarang: pecah jadi chunk 5.000 candle (~12.5ms per chunk), antar chunk
 *         di-yield via rAF → browser tetap PAINT frame selama prepend jalan.
 *         Wall-clock total mirip (~90-100ms), tapi frame drop ≈ 0 — chart
 *         terasa responsif (scroll/crosshair tetap hidup saat lazy load).
 *
 *   Kenapa aman yield di tengah sesi prepend (buffer TERPISAH dari M1):
 *   - g_prependBuffer di engine = vector sendiri; M1 utama tidak tersentuh
 *     sampai end_prepend → render loop tetap konsisten tiap frame.
 *   - Candle LIVE yang masuk mid-session (KASUS 1: t > lastTime) append di
 *     BELAKANG M1; filter overlap end_prepend pakai m1.front() (paling tua)
 *     → tidak berubah → merge tetap menghasilkan array sorted. (Anti-KASUS 3A
 *     tetap dijaga holdLive utk gap fill; jalur ini aman by-construction.)
 *   - lazyPending masih true sampai caller me-release SETELAH promise ini
 *     selesai → engine tidak akan fire onNearLeftEdge dobel mid-session.
 *
 *   Guard yang WAJIB (dua race yang dibuka oleh yield window):
 *   - SERIALISASI: sesi prepend tidak boleh tumpang tindih (begin_prepend
 *     session#2 akan CLEAR buffer session#1 mid-flight → data hilang).
 *     → _prependChain: setiap call di-chain setelah sesi sebelumnya.
 *   - SYMBOL ABORT: kalau user ganti symbol mid-session (clear_chart jalan
 *     di yield window), buffer masih berisi candle symbol LAMA → merge ke
 *     M1 symbol BARU = korupsi. → cek sym !== CURRENT_SYMBOL sebelum TIAP
 *     chunk; kalau berubah: abort bersih (begin_prepend = clear buffer,
 *     end_prepend = no-op karena buffer kosong) + return true (supaya
 *     caller SKIP fallback rebuildFullFromDB yang justru bahaya saat load
 *     symbol baru sedang berjalan).
 *
 * Keuntungan vs rebuildFullFromDB (untuk 250k candle chart + 50k baru):
 *   - Skip IDB read 250k          (hemat ~500ms)
 *   - Skip sort 250k di JS        (hemat ~300ms blocking)
 *   - Skip CLEAR chart + push 250k ulang (hemat ~2000ms blocking!)
 *   - Auto offset viewCenterIndex  (view gak loncat ke candle lama)
 *   - Auto skip overlap dengan data existing
 *   - V30.1: zero frame drop (chunked + yield)
 *
 * @param {Array} candles - array of {time, o, h, l, c, v} (urutan bebas, akan di-sort internal)
 * @param {string} [sym]  - symbol pemilik data (default CURRENT_SYMBOL, di-capture
 *                          saat call). Dipakai abort-guard ganti symbol mid-session.
 * @returns {Promise<boolean>} true kalau berhasil di-prepend (atau abort bersih
 *                          karena ganti symbol), false kalau WASM belum support.
 *                          ⚠️ Sekarang ASYNC — caller WAJIB await.
 */
const PREPEND_CHUNK_SIZE = (typeof PLATFORM !== 'undefined' && PLATFORM && PLATFORM.PREPEND_CHUNK)
    ? PLATFORM.PREPEND_CHUNK : 5000;   // ~12.5ms ccall per chunk (border-crossing)

let _prependChain = Promise.resolve();   // serialisasi sesi prepend (anti tumpang tindih)

function _yieldToRender() {
    // Yield ke render loop: rAF (frame ke-paint) + setTimeout(0) (resume pasca-paint).
    // Guard 250ms: kalau tab di-background (rAF paused/throttled), JANGAN hang —
    // setTimeout tetap jalan → sesi prepend selesai juga (lambat tapi pasti).
    return new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        try {
            if (typeof requestAnimationFrame === 'function')
                requestAnimationFrame(() => setTimeout(finish, 0));
        } catch (_) { /* rAF unavailable → fallback setTimeout */ }
        setTimeout(finish, 250);
    });
}

async function _prependCandlesChunked(candles, sym) {
    if (!isWasmReady || !Module || !Module.ccall) return false;
    if (!candles || candles.length === 0) return false;

    // Cek WASM support prepend API
    if (!Module._wasm_begin_prepend || !Module._wasm_end_prepend) {
        logWarn(`[PREPEND] WASM belum expose prepend API, fallback ke rebuild`);
        return false;
    }

    const t0 = performance.now();
    const nChunks = Math.ceil(candles.length / PREPEND_CHUNK_SIZE);

    // 1. Begin prepend session (SEKALI untuk seluruh batch)
    Module._wasm_begin_prepend();

    // 2. Push candle per-CHUNK ke buffer internal WASM, yield antar chunk
    for (let ch = 0; ch < nChunks; ch++) {
        // 🔥 ABORT GUARD: symbol berubah di yield window (user switch mid-session)?
        //    begin_prepend() = clear buffer (buang candle symbol lama),
        //    end_prepend()   = no-op (buffer kosong → early return di engine).
        if (sym !== undefined && sym !== CURRENT_SYMBOL) {
            Module._wasm_begin_prepend();
            Module._wasm_end_prepend();
            logWarn(`[PREPEND] ⏭️ symbol ganti mid-session (${sym}→${CURRENT_SYMBOL}) → abort prepend (buffer dibersihkan)`);
            return true;   // true = caller SKIP fallback rebuild (lebih aman)
        }

        const start = ch * PREPEND_CHUNK_SIZE;
        const end   = Math.min(start + PREPEND_CHUNK_SIZE, candles.length);
        for (let i = start; i < end; i++) {
            const c = candles[i];
            Module.ccall('wasm_prepend_candle', null,
                ['number', 'number', 'number', 'number', 'number', 'number'],
                [c.o, c.h, c.l, c.c, c.time, c.v || 1]);
        }

        // Yield antar chunk → render loop paint frame (anti freeze 76ms)
        if (ch < nChunks - 1) await _yieldToRender();
    }

    // 3. End prepend → sort + merge + offset viewCenterIndex + auto-skip overlap
    //    (dipanggil TEPAT setelah chunk terakhir — TANPA yield di antaranya,
    //     jadi tidak ada window bagi clear_chart masuk di sini)
    Module._wasm_end_prepend();

    // 4. Rebuild HTF (M5, M15, H1, H4) supaya indikator HTF update
    if (Module._wasm_rebuild_all_htfs) Module._wasm_rebuild_all_htfs();

    const elapsed = (performance.now() - t0).toFixed(0);
    if (nChunks > 1) {
        logGood(`[PREPEND] ✅ +${candles.length.toLocaleString()} candles prepended (${elapsed}ms, ${nChunks}×${PREPEND_CHUNK_SIZE.toLocaleString()} chunk smooth, no rebuild!)`);
    } else {
        logGood(`[PREPEND] ✅ +${candles.length.toLocaleString()} candles prepended (${elapsed}ms, no rebuild!)`);
    }
    return true;
}

function pushCandlesViaPrepend(candles, sym) {
    // 🔥 SERIALISASI: sesi prepend TIDAK BOLEH tumpang tindih — kalau session#2
    //    begin_prepend() saat session#1 masih jalan, buffer#1 di-CLEAR → data hilang.
    //    Semua call di-chain; caller menerima Promise<boolean> (WAJIB await).
    const owner = (sym !== undefined) ? sym : CURRENT_SYMBOL;   // capture SAAT call
    const run = () => _prependCandlesChunked(candles, owner);
    const p = _prependChain.then(run, run);
    _prependChain = p.then(() => {}, () => {});
    return p;
}

/**
 * Load part TERBARU (newest) saat symbol pertama kali dibuka.
 * Init g_binChunkState[uiSymbol] dengan info dari index.
 * @returns {Array|null} candles dari part terbaru
 */
async function loadBinaryChunkNewest(uiSymbol) {
    const idx = await fetchBinIndex(uiSymbol);
    if (!idx) {
        logWarn(`[BIN-CHUNK] ${uiSymbol}_index.json tidak ada → skip chunk`);
        return null;
    }

    const { parts, oldest_epoch, newest_epoch } = idx;
    logGood(`[BIN-CHUNK] 📋 ${uiSymbol}: ${parts} part(s), total ${idx.total_candles.toLocaleString()} candles`);
    logInfo(`[BIN-CHUNK]    Range: ${idx.oldest_date} → ${idx.newest_date}`);

    // Init tracking state untuk symbol ini
    g_binChunkState[uiSymbol] = {
        totalParts:  parts,
        loadedParts: [parts],       // sudah load part terbaru
        oldestLoaded: oldest_epoch, // akan diupdate setelah parse
        newestLoaded: newest_epoch,
        allDone: (parts === 1)      // kalau hanya 1 part, sudah habis
    };

    // 🔥 FIX LEAK (persist loadedParts): MERGE dengan meta tersimpan dari
    //   session sebelumnya — JANGAN overwrite! Tanpa merge, binary TURBO path
    //   reset state jadi [parts] saja → info "part N-1, N-2 sudah pernah
    //   diambil (ada di IDB)" hilang → kebocoran lazy load pasca-reload
    //   terulang lagi di path ini.
    _binMergeSavedMeta(uiSymbol);

    showLoadingOverlay(`Loading ${uiSymbol} history...`, 10);
    const candles = await fetchBinPart(uiSymbol, parts, parts);
    if (!candles || candles.length === 0) return null;

    // Update oldest yang sudah di-load
    g_binChunkState[uiSymbol].oldestLoaded = candles[0].time;
    // 🔥 FIX LEAK: persist init state (hasil merge part lama + part terbaru)
    binMetaSave(uiSymbol);

    // 🔥 ON-DEMAND MODE: data lama TIDAK di-preload di background.
    //   Reload → render part terbaru (instant) → SELESAI. Gak ada fetch diam-diam
    //   yang bikin freeze. Part 1..N-1 baru di-fetch saat mesin minta:
    //   user scroll kiri → onNearLeftEdge → loadBinaryChunkOlder → fetchBinPart.
    //   Tetap cepat krn Service Worker sudah cache-kan file .bin (fetch = local disk).
    //   Balikin ke warm-cache mode: set PLATFORM.BIN_PRELOAD = true di config.js.
    if (g_binPreloadEnabled && parts > 1) {
        setTimeout(() => {
            preloadBinaryChunks(uiSymbol, parts).catch(e =>
                logWarn(`[BIN-CHUNK] Preload error: ${e.message}`));
        }, 3000);
    } else if (parts > 1) {
        logInfo(`[BIN-CHUNK] ⏭️ ${uiSymbol}: preload OFF (on-demand) — ${parts - 1} part lama tunggu mesin minta (scroll kiri)`);
    }

    return candles;
}

/**
 * Init state binary chunk untuk symbol kalau belum ada.
 * Asumsi penting: part TERBARU (= parts) sudah ada di IDB krn user pasti
 * sudah render part itu (baik via loadBinaryChunkNewest atau via fallback REST
 * yang kemudian di-fill sampai newest_epoch). Jadi mark parts sebagai loaded.
 *
 * @param {string} uiSymbol
 * @returns {Promise<object|null>} state, atau null kalau index tidak ada
 */
async function ensureBinChunkState(uiSymbol) {
    if (g_binChunkState[uiSymbol]) return g_binChunkState[uiSymbol];

    const idx = await fetchBinIndex(uiSymbol);
    if (!idx) return null;

    // Asumsi: part terbaru (parts) sudah di-load ke chart/IDB.
    // Lazy load mulai dari parts-1 ke bawah.
    const totalParts = idx.parts;
    const initState = {
        totalParts:  totalParts,
        loadedParts: totalParts > 0 ? [totalParts] : [],   // part terbaru dianggap sudah ada
        oldestLoaded: idx.newest_epoch,
        newestLoaded: idx.newest_epoch,
        allDone: totalParts <= 1,
        indexMeta: idx    // simpan untuk range check nanti
    };
    g_binChunkState[uiSymbol] = initState;

    // 🔥 FIX LEAK (persist loadedParts): restore part yang sudah diambil dari
    //   localStorage SEBELUM asumsi buta dipakai. Ini titik KUNCI pasca-reload
    //   via snapshot path: tanpa restore, state=[parts] → lazy load coba part
    //   N-1 → range-check SKIP (overlap dgn snapshot/IDB) → return [] dibaca
    //   "binary habis" → REST kosong → g_noMoreHistory → part tua TERKUNCI.
    if (_binMergeSavedMeta(uiSymbol)) {
        // Normalisasi hasil union langsung disimpan (part terbaru ikut di-mark)
        binMetaSave(uiSymbol);
    }
    logInfo(`[BIN-CHUNK] 🆕 ${uiSymbol} state di-init (totalParts=${totalParts}, ` +
            `asumsi part ${totalParts} sudah di-IDB)`);
    return initState;
}

/**
 * Load part LEBIH LAMA saat user scroll kiri.
 * Strategi: ambil part tertinggi yang belum di-load (parts-1, parts-2, ...).
 * Setelah fetch, cek range: bila newest candle part > oldestTime → masih relevan,
 * lanjut push. Bila tidak relevan pun tetap mark loaded supaya tidak di-fetch ulang.
 *
 * @param {string} uiSymbol
 * @param {number} oldestTime - epoch seconds dari candle tertua di chart
 * @returns {Promise<Array>} candles dari part lebih tua, atau [] jika habis
 */
async function loadBinaryChunkOlder(uiSymbol, oldestTime) {
    const state = await ensureBinChunkState(uiSymbol);
    if (!state) return [];

    if (state.allDone) {
        logInfo(`[BIN-CHUNK] ${uiSymbol}: semua ${state.totalParts} part sudah di-load`);
        return [];
    }

    // Cari part tertinggi yang belum di-load (parts-1, parts-2, ...)
    const loaded = new Set(state.loadedParts);
    let targetPart = null;
    for (let p = state.totalParts; p >= 1; p--) {
        if (!loaded.has(p)) { targetPart = p; break; }
    }

    if (targetPart === null) {
        state.allDone = true;
        logInfo(`[BIN-CHUNK] ${uiSymbol}: tidak ada part tersisa`);
        return [];
    }

    const candles = await fetchBinPart(uiSymbol, targetPart, state.totalParts);
    if (!candles || candles.length === 0) {
        // Part rusak / kosong → mark loaded supaya tidak loop forever
        state.loadedParts.push(targetPart);
        if (targetPart === 1) state.allDone = true;
        binMetaSave(uiSymbol);   // 🔥 FIX LEAK: part rusak juga persist (gak dicoba ulang pasca-reload)
        return [];
    }

    // 🔥 FIX: Skip part yang range-nya TIDAK lebih tua dari oldestTime.
    //   Skenario: IDB sudah punya semua part (dari session sebelumnya),
    //   user scroll kiri → oldestTime = 2026-05-05 (paling tua di IDB).
    //   loadBinaryChunkOlder coba part4 (range 2026-09 → 2026-10, LEBIH BARU!) → useless.
    //   Fix: cek range part. Kalau newest >= oldestTime → skip (sudah ada di chart/IDB).
    if (oldestTime && candles.length > 0) {
        const partNewest = candles[candles.length - 1].time;
        if (partNewest >= oldestTime) {
            state.loadedParts.push(targetPart);
            if (targetPart === 1) state.allDone = true;
            binMetaSave(uiSymbol);   // 🔥 FIX LEAK: hasil skip juga persist
            const partOldest = candles[0].time;
            logInfo(`[BIN-CHUNK] ${uiSymbol} part ${targetPart}: skipped (range ${new Date(partOldest*1000).toISOString().slice(0,10)} → ${new Date(partNewest*1000).toISOString().slice(0,10)} not older than oldestTime ${new Date(oldestTime*1000).toISOString().slice(0,10)})`);
            return [];
        }
    }

    state.loadedParts.push(targetPart);
    state.oldestLoaded = candles[0].time;
    if (targetPart === 1) state.allDone = true;
    binMetaSave(uiSymbol);   // 🔥 FIX LEAK (inti opsi 1): part sukses diload → persist

    logGood(`[BIN-CHUNK] ✅ ${uiSymbol} part ${targetPart}: +${candles.length.toLocaleString()} candles`);
    return candles;
}

/**
 * Cek apakah masih ada binary chunk lebih tua yang belum di-load.
 * Versi async: kalau state belum ada, fetch index dulu via ensureBinChunkState.
 *
 * @param {string} uiSymbol
 * @returns {Promise<boolean>}
 */
async function hasBinaryOlderChunks(uiSymbol) {
    const state = await ensureBinChunkState(uiSymbol);
    if (!state) return false;          // index tidak ada → tidak ada binary
    if (state.allDone) return false;
    const loaded = new Set(state.loadedParts);
    for (let p = 1; p <= state.totalParts; p++) {
        if (!loaded.has(p)) return true;
    }
    return false;
}

// =========================================================
// 7. HYPERLIQUID WEBSOCKET ADAPTER (BARU)
// =========================================================

/**
 * Connect ke Hyperliquid WebSocket untuk live data
 * - candle 1m stream untuk CURRENT_SYMBOL
 * - allMids untuk Market Watch harga semua pair
 * - trades untuk footprint (opsional)
 */
function connectHLWebSocket() {
    if (hlWS && hlWS.readyState === WebSocket.OPEN) {
        logWarn('[HL-WS] Already connected');
        return;
    }

    logInfo('[HL-WS] Connecting to Hyperliquid...');
    hlWS = new WebSocket(PLATFORM.HL_WS_URL);

    hlWS.onopen = () => {
        logGood('[HL-WS] ✅ Connected!');

        // Subscribe allMids untuk Market Watch
        hlWS.send(JSON.stringify({
            method: "subscribe",
            subscription: { type: "allMids" }
        }));
        logInfo('[HL-WS] Subscribed: allMids (Market Watch)');

        // Subscribe candle untuk symbol aktif (jika ada)
        if (CURRENT_SYMBOL) {
            subscribeCandleStream(CURRENT_SYMBOL);
        }
    };

    hlWS.onmessage = (evt) => {
        try {
            const msg = JSON.parse(evt.data);
            handleHLMessage(msg);
        } catch (e) {
            // Ignore parse errors (e.g. pong responses)
        }
    };

    hlWS.onerror = (e) => {
        logErr('[HL-WS] Error');
    };

    hlWS.onclose = (e) => {
        logWarn(`[HL-WS] Disconnected (${e.code}) → reconnect 3s`);
        hlWS = null;
        hlSubscribedCoin = null;
        setTimeout(connectHLWebSocket, 3000);
    };

    // Keepalive ping setiap 30 detik
    // HL WS tidak butuh ping eksplisit, tapi kita jaga koneksi
}

/**
 * Subscribe candle 1m stream untuk symbol tertentu
 */
function subscribeCandleStream(uiSymbol) {
    const provider = PLATFORM.SYMBOL_MAP[uiSymbol] ? PLATFORM.SYMBOL_MAP[uiSymbol].provider : "hyperliquid";

    // ── Forex-Poll: tidak ada WebSocket, harga dari polling ──
    if (provider === "forex-poll") {
        logInfo(`[FOREX-POLL] ${uiSymbol} live via polling (no WebSocket available)`);
        return;
    }

    // ── Binance: Combined stream sudah subscribe semua BN_SYMBOLS ──
    // Tidak perlu subscribe individual, live data sudah mengalir
    if (provider === "binance") {
        logInfo(`[BN-WS] ${uiSymbol} live via combined stream (already subscribed)`);
        return;
    }

    // ── Finnhub ──────────────────────────────────────────────────────
    if (provider === "finnhub") {
        if (!fhWS || fhWS.readyState !== WebSocket.OPEN) return;
        
        const fhCoin = PLATFORM.SYMBOL_MAP[uiSymbol].coin;

        // Unsubscribe old
        if (fhSubscribedCoin && fhSubscribedCoin !== fhCoin) {
            fhWS.send(JSON.stringify({ type: "unsubscribe", symbol: fhSubscribedCoin }));
            logInfo(`[FH-WS] Unsubscribed: ${fhSubscribedCoin}`);
        }
        
        fhWS.send(JSON.stringify({ type: "subscribe", symbol: fhCoin }));
        fhSubscribedCoin = fhCoin;
        logGood(`[FH-WS] Subscribed: trades for ${fhCoin} (${uiSymbol})`);
        return;
    }

    // ── Default: Hyperliquid ─────────────────────────────────────────
    if (!hlWS || hlWS.readyState !== WebSocket.OPEN) return;

    const coin = getHLCoin(uiSymbol);

    // Unsubscribe coin lama (jika beda)
    if (hlSubscribedCoin && hlSubscribedCoin !== coin) {
        hlWS.send(JSON.stringify({
            method: "unsubscribe",
            subscription: { type: "candle", coin: hlSubscribedCoin, interval: "1m" }
        }));
        // Juga unsubscribe trades untuk footprint
        hlWS.send(JSON.stringify({
            method: "unsubscribe",
            subscription: { type: "trades", coin: hlSubscribedCoin }
        }));
        logInfo(`[HL-WS] Unsubscribed: ${hlSubscribedCoin}`);
    }

    // Subscribe candle baru
    hlWS.send(JSON.stringify({
        method: "subscribe",
        subscription: { type: "candle", coin: coin, interval: "1m" }
    }));

    // Subscribe trades untuk live footprint
    hlWS.send(JSON.stringify({
        method: "subscribe",
        subscription: { type: "trades", coin: coin }
    }));

    hlSubscribedCoin = coin;
    logGood(`[HL-WS] Subscribed: candle 1m + trades for ${coin} (${uiSymbol})`);
}

/**
 * Handle pesan dari Hyperliquid WebSocket
 */
function handleHLMessage(msg) {
    if (!msg.channel) return;

    // ── A. CANDLE UPDATE (live bar forming / bar close) ─────────
    if (msg.channel === "candle") {
        handleHLCandle(msg.data);
        return;
    }

    // ── B. ALL MIDS (harga semua pair untuk Market Watch) ───────
    if (msg.channel === "allMids") {
        handleHLAllMids(msg.data);
        return;
    }

    // ── C. TRADES (footprint / order flow) ──────────────────────
    if (msg.channel === "trades") {
        handleHLTrades(msg.data);
        return;
    }

    // ── D. SUBSCRIPTION ACK ────────────────────────────────────
    if (msg.channel === "subscriptionResponse") {
        // logInfo('[HL-WS] Subscription ack');
        return;
    }
}

// =========================================================
// 8. FINNHUB WEBSOCKET ADAPTER (FOREX)
// =========================================================

function connectFinnhubWebSocket() {
    if (!PLATFORM.FINNHUB_API_KEY || PLATFORM.FINNHUB_API_KEY === "") {
        logWarn('[FH-WS] API Key kosong, fitur Forex dilewati.');
        return;
    }

    if (fhWS && fhWS.readyState === WebSocket.OPEN) return;

    logInfo('[FH-WS] Connecting to Finnhub...');
    fhWS = new WebSocket(`wss://ws.finnhub.io?token=${PLATFORM.FINNHUB_API_KEY}`);

    fhWS.onopen = () => {
        logGood('[FH-WS] ✅ Connected!');
        
        // Auto-subscribe ke semua pair Forex untuk ngisi Market Watch
        for (const [uiSym, info] of Object.entries(PLATFORM.SYMBOL_MAP)) {
            if (info.provider === 'finnhub') {
                fhWS.send(JSON.stringify({ type: "subscribe", symbol: info.coin }));
                logInfo(`[FH-WS] Subscribed Market Watch: ${info.coin}`);
            }
        }
        
        // Jika symbol aktif saat ini adalah forex, jadikan fokus
        if (CURRENT_SYMBOL && PLATFORM.SYMBOL_MAP[CURRENT_SYMBOL]?.provider === "finnhub") {
            fhSubscribedCoin = PLATFORM.SYMBOL_MAP[CURRENT_SYMBOL].coin;
        }
    };

    fhWS.onmessage = (evt) => {
        try {
            const msg = JSON.parse(evt.data);
            if (msg.type === "trade" && msg.data) {
                msg.data.forEach(trade => handleFinnhubTrade(trade));
            }
        } catch (e) {}
    };

    fhWS.onclose = () => {
        logWarn('[FH-WS] Disconnected → reconnect 5s');
        fhWS = null;
        setTimeout(connectFinnhubWebSocket, 5000);
    };
}

// Pseudo-candle builder dari trade (karena Finnhub free tidak kasih WSS candle)
let fhCurrentCandle = {};

function handleFinnhubTrade(trade) {
    // trade: { p: price, s: symbol, t: ms_timestamp, v: volume }
    const fhCoin = trade.s;
    const uiSymbol = Object.keys(PLATFORM.SYMBOL_MAP).find(k => PLATFORM.SYMBOL_MAP[k].coin === fhCoin) || fhCoin;
    
    const price = trade.p;
    const vol = trade.v;
    const timeMs = trade.t;
    const openTimeSec = Math.floor(timeMs / 60000) * 60; // Dibulatkan ke menit terdekat (1m)

    // Push tick untuk Market Watch (berkedip)
    sendTickToWasm(uiSymbol, price, vol, Math.floor(timeMs / 1000));

    // Jika ini bukan simbol utama chart, stop di sini (hanya update market watch)
    if (uiSymbol !== CURRENT_SYMBOL || isDownloading) return;

    // --- Build Pseudo 1m Candle untuk Chart Utama ---
    if (!fhCurrentCandle[uiSymbol] || fhCurrentCandle[uiSymbol].time !== openTimeSec) {
        // Bar baru terbentuk, siram bar lama ke IDB
        if (fhCurrentCandle[uiSymbol]) {
            addToBuffer(uiSymbol, [fhCurrentCandle[uiSymbol]]);
            flushBuffer();
        }
        // Inisialisasi bar baru
        fhCurrentCandle[uiSymbol] = {
            time: openTimeSec,
            o: price, h: price, l: price, c: price, v: vol
        };
    } else {
        // Update bar berjalan
        const c = fhCurrentCandle[uiSymbol];
        c.h = Math.max(c.h, price);
        c.l = Math.min(c.l, price);
        c.c = price;
        c.v += vol;
    }

    // Gambar ke Chart WASM
    const c = fhCurrentCandle[uiSymbol];
    notifyWASM_candle(c.o, c.h, c.l, c.c, c.time, c.v);
}

// =========================================================
// 9. BINANCE FUTURES WEBSOCKET (FOREX / GOLD)
// =========================================================

// Debug counters — throttled log biar console tidak spam
let _bnKlineCount = 0, _bnBookCount = 0, _bnTradeCount = 0;
let _bnLastLogSec = 0;
let _bnFirstMsgLogged = false;
// Raw stream type tracking — untuk debug kline=0
let _bnStreamTypes = {};  // streamType → count

function _bnDebugLog() {
    const now = Math.floor(Date.now() / 1000);
    if (now - _bnLastLogSec >= 5) {  // log setiap 5 detik
        if (_bnKlineCount + _bnBookCount + _bnTradeCount > 0) {
            logInfo(`[BN-WS] 📊 5s stats: kline=${_bnKlineCount} bookTicker=${_bnBookCount} aggTrade=${_bnTradeCount}`);
        }
        // Log raw stream types jika ada mismatch
        const types = Object.keys(_bnStreamTypes);
        if (types.length > 0) {
            const summary = types.map(t => `${t}=${_bnStreamTypes[t]}`).join(' ');
            logInfo(`[BN-WS] 📡 raw streams: ${summary}`);
        }
        _bnKlineCount = 0; _bnBookCount = 0; _bnTradeCount = 0;
        _bnStreamTypes = {};
        _bnLastLogSec = now;
    }
}

// ═══════════════════════════════════════════════════════════════
// Binance ExchangeInfo — Validasi Symbol
// ═══════════════════════════════════════════════════════════════

/**
 * Fetch Binance Futures exchangeInfo untuk validasi symbol
 * Hanya symbol yang ADA di Binance Futures yang bisa di-subscribe
 * Symbol yang TIDAK ADA (EURUSDT, GBPUSDT) → route ke forex-poll
 *
 * @returns {Set} Set of valid symbol names (e.g., "XAUUSDT", "BTCUSDT")
 */
async function fetchValidBinanceSymbols() {
    try {
        const restUrl = (typeof PLATFORM !== 'undefined' && PLATFORM.BN_REST_URL)
            ? PLATFORM.BN_REST_URL : "https://fapi.binance.com/fapi/v1";
        const resp = await fetch(`${restUrl}/exchangeInfo`);
        if (!resp.ok) {
            logWarn(`[BN] exchangeInfo HTTP ${resp.status}, fallback: assume all valid`);
            return null;  // null = don't know, assume all valid
        }
        const data = await resp.json();
        const validSet = new Set(data.symbols.map(s => s.symbol));
        logGood(`[BN] exchangeInfo: ${validSet.size} symbols available`);
        return validSet;
    } catch (e) {
        logWarn(`[BN] exchangeInfo fetch failed: ${e.message}, fallback: assume all valid`);
        return null;
    }
}

/**
 * Filter BN_SYMBOLS berdasarkan exchangeInfo
 * Pisahkan mana yang valid di Binance, mana yang tidak
 * Symbol yang tidak valid → route ke forex-poll
 */
async function validateBinanceSymbols() {
    const bnSymbols = (typeof BN_SYMBOLS !== 'undefined') ? BN_SYMBOLS : [];
    if (bnSymbols.length === 0) {
        bnValidUISymbols = [];
        bnInvalidUISymbols = [];
        forexPollSymbols = [];
        return;
    }

    const validSet = await fetchValidBinanceSymbols();

    if (!validSet) {
        // Tidak bisa fetch exchangeInfo → assume semua valid
        bnValidUISymbols = [...bnSymbols];
        bnInvalidUISymbols = [];
        forexPollSymbols = [];
        return;
    }

    bnValidSymbols = validSet;
    bnValidUISymbols = [];
    bnInvalidUISymbols = [];

    bnSymbols.forEach(ui => {
        const coin = (typeof getBinanceCoin === 'function')
            ? getBinanceCoin(ui)
            : (PLATFORM.SYMBOL_MAP[ui]?.coin || ui + "USDT");

        if (validSet.has(coin)) {
            bnValidUISymbols.push(ui);
        } else {
            bnInvalidUISymbols.push(ui);
            logWarn(`[BN] ⚠️ ${ui} (${coin}) NOT found on Binance Futures → forex-poll`);
        }
    });

    logGood(`[BN] Valid: ${bnValidUISymbols.join(', ') || 'none'}`);
    if (bnInvalidUISymbols.length > 0) {
        logWarn(`[BN] Invalid (will poll): ${bnInvalidUISymbols.join(', ')}`);
        forexPollSymbols = [...bnInvalidUISymbols];
    }
}

// ═══════════════════════════════════════════════════════════════
// Forex Polling — EURUSD/GBPUSD live price dari free API
// ═══════════════════════════════════════════════════════════════

/**
 * Poll harga forex dari free API
 * API yang digunakan:
 *   - Frankfurter (ECB rates): https://api.frankfurter.app/latest?from=USD&to=EUR,GBP
 *   - Gratis, tanpa API key, update ~daily (ECB)
 *   - Untuk tick-by-tick yang lebih cepat, perlu provider berbayar
 *
 * Alternatif yang lebih real-time (butuh API key):
 *   - Twelve Data: https://twelvedata.com (WebSocket forex, free tier 8 hits/min)
 *   - Finnhub: https://finnhub.io (WebSocket forex, free tier)
 */
async function pollForexPrices() {
    if (forexPollSymbols.length === 0) return;

    try {
        // Frankfurter API — gratis, tanpa API key
        // Returns: { rates: { EUR: 0.9234, GBP: 0.7891 }, base: "USD" }
        const currencies = forexPollSymbols.map(ui => {
            // EURUSD → EUR, GBPUSD → GBP, XAUUSD → XAU (tidak supported)
            if (ui === "EURUSD") return "EUR";
            if (ui === "GBPUSD") return "GBP";
            if (ui === "JPYUSD") return "JPY";
            if (ui === "AUDUSD") return "AUD";
            if (ui === "NZDUSD") return "NZZ";
            if (ui === "USDCAD") return "CAD";
            if (ui === "USDCNY") return "CNY";
            return null;
        }).filter(Boolean);

        if (currencies.length === 0) return;

        const resp = await fetch(`https://api.frankfurter.app/latest?from=USD&to=${currencies.join(',')}`);
        if (!resp.ok) return;
        const data = await resp.json();
        const timeSec = Math.floor(Date.now() / 1000);

        // Map rates ke UI symbols
        forexPollSymbols.forEach(ui => {
            let rate = null;
            if (ui === "EURUSD" && data.rates.EUR) rate = data.rates.EUR;
            else if (ui === "GBPUSD" && data.rates.GBP) rate = data.rates.GBP;
            else if (ui === "JPYUSD" && data.rates.JPY) rate = 1 / data.rates.JPY; // inverted
            else if (ui === "AUDUSD" && data.rates.AUD) rate = 1 / data.rates.AUD;
            else if (ui === "NZDUSD" && data.rates.NZD) rate = 1 / data.rates.NZD;
            else if (ui === "USDCAD" && data.rates.CAD) rate = data.rates.CAD;
            else if (ui === "USDCNY" && data.rates.CNY) rate = data.rates.CNY;

            if (rate && rate > 0) {
                // Push ke Market Watch
                sendTickToWasm(ui, rate, 0, timeSec);
            }
        });

    } catch (e) {
        // Silent fail — polling, akan coba lagi next interval
    }
}

/**
 * Start forex polling interval
 * @param {number} intervalMs — polling interval (default 10000 = 10 detik)
 */
function startForexPolling(intervalMs = 10000) {
    if (forexPollInterval) clearInterval(forexPollInterval);
    if (forexPollSymbols.length === 0) return;

    logInfo(`[FOREX-POLL] Starting poll for: ${forexPollSymbols.join(', ')} every ${intervalMs/1000}s`);

    // Poll pertama langsung
    pollForexPrices();

    // Lalu interval
    forexPollInterval = setInterval(pollForexPrices, intervalMs);
}

/**
 * Connect ke Binance Futures WebSocket — Combined Stream
 * - Hanya subscribe symbol yang VALID (dari exchangeInfo)
 * - Symbol yang tidak valid → sudah di-route ke forex-poll
 * - Format: wss://fstream.binance.com/stream?streams=xauusdt@kline_1m/xauusdt@bookTicker/...
 * - TIDAK BUTUH API KEY
 *
 * Data yang diterima:
 *   - @kline_1m   → live candle forming + bar close → push ke WASM chart + IDB
 *   - @bookTicker → best bid/ask tick-by-tick → Market Watch live price
 *   - @aggTrade   → individual trades → footprint + candle tick update
 */
async function connectBinanceWebSocket() {
    if (bnWS && (bnWS.readyState === WebSocket.OPEN || bnWS.readyState === WebSocket.CONNECTING)) {
        logWarn('[BN-WS] Already connected / connecting');
        return;
    }

    // ── VALIDASI SYMBOL DULU ──────────────────────────────────
    // Cek exchangeInfo untuk filter symbol yang benar-benar ada
    await validateBinanceSymbols();

    // Hanya subscribe symbol yang valid di Binance Futures
    const symbolsToSubscribe = bnValidUISymbols;
    if (symbolsToSubscribe.length === 0) {
        logWarn('[BN-WS] No valid Binance symbols found — skipping Binance WS');
        // Tapi tetap start forex polling untuk invalid symbols
        startForexPolling();
        return;
    }

    // Build combined stream URL — TIGA stream per symbol:
    //   1. @kline_1m   → untuk candle chart (update ~100ms, bar close ke IDB)
    //   2. @bookTicker → untuk live price tick-by-tick di Market Watch
    //   3. @aggTrade   → individual trades untuk footprint + candle tick
    const streams = [];
    symbolsToSubscribe.forEach(ui => {
        const coin = (typeof getBinanceCoin === 'function') ? getBinanceCoin(ui) : (PLATFORM.SYMBOL_MAP[ui]?.coin || ui + "USDT");
        const sym = coin.toLowerCase();
        streams.push(`${sym}@kline_1m`);    // candle stream
        streams.push(`${sym}@bookTicker`);   // tick-by-tick live price (Market Watch)
        streams.push(`${sym}@aggTrade`);     // individual trades (footprint + candle tick)
    });

    const streamUrl = `wss://fstream.binance.com/stream?streams=${streams.join("/")}`;

    logInfo(`[BN-WS] Connecting to Binance Futures...`);
    logInfo(`[BN-WS] ${symbolsToSubscribe.length} valid symbols × 3 streams = ${streams.length} total`);
    logInfo(`[BN-WS] Subscribing: ${symbolsToSubscribe.map(ui => getBinanceCoin(ui)).join(', ')}`);
    bnWS = new WebSocket(streamUrl);

    bnWS.onopen = () => {
        _resetBnReconnect();  // 🔥 Reset throttle counter saat berhasil connect
        logGood(`[BN-WS] ✅ Connected! Streams: ${streams.length} (kline + bookTicker + aggTrade)`);
        logGood(`[BN-WS] Symbols: ${symbolsToSubscribe.join(', ')}`);
        bnSubscribedStreams = new Set(streams);
    };

    bnWS.onmessage = (evt) => {
        try {
            const msg = JSON.parse(evt.data);
            // ── RAW DEBUG: Track semua stream types ──
            if (msg.stream) {
                const streamType = msg.stream.split('@')[1] || 'unknown';
                _bnStreamTypes[streamType] = (_bnStreamTypes[streamType] || 0) + 1;
            }
            // ── FIRST MESSAGE DEBUG ──
            if (!_bnFirstMsgLogged) {
                _bnFirstMsgLogged = true;
                logInfo(`[BN-WS] 📨 First message: stream="${msg.stream || 'N/A'}" hasData=${!!msg.data} keys=${Object.keys(msg).join(',')}`);
            }
            handleBinanceMessage(msg);
        } catch (e) {
            // Ignore parse errors
        }
    };

    bnWS.onerror = (e) => {
        logErr('[BN-WS] Error');
    };

    bnWS.onclose = (e) => {
        // 🔥 THROTTLE: Max 5 retry, lalu give up. Avoid spam reconnect yang boros CPU/network.
        //   Skenario: user gak punya cert Binance / di balik firewall → WS selalu fail.
        //   Tanpa throttle: reconnect tiap 3 detik forever → log spam + CPU waste.
        g_bnReconnectCount = (g_bnReconnectCount || 0) + 1;
        if (g_bnReconnectCount > 5) {
            logWarn(`[BN-WS] Disconnected (${e.code}) → give up after 5 retries (cert/network issue)`);
            bnWS = null;
            bnSubscribedStreams.clear();
            return;
        }
        logWarn(`[BN-WS] Disconnected (${e.code}) → reconnect 3s (retry ${g_bnReconnectCount}/5)`);
        bnWS = null;
        bnSubscribedStreams.clear();
        setTimeout(connectBinanceWebSocket, 3000);
    };

    // ── START FOREX POLLING untuk symbol yang tidak ada di Binance ──
    startForexPolling();
}

/**
 * Handle pesan dari Binance Combined WebSocket
 * Format combined stream:
 *   { stream: "xauusdt@kline_1m",   data: { e: "kline", ... } }
 *   { stream: "xauusdt@bookTicker", data: { e: "bookTicker", ... } }
 *   { stream: "xauusdt@aggTrade",   data: { e: "aggTrade", ... } }
 */
function handleBinanceMessage(msg) {
    // Combined stream format
    if (!msg.stream || !msg.data) {
        // Bisa jadi connection result atau error — log sekali untuk debug
        if (msg.error) {
            logErr(`[BN-WS] Binance error: ${JSON.stringify(msg.error)}`);
        }
        return;
    }

    // Route berdasarkan stream type
    if (msg.stream.includes("@kline_")) {
        _bnKlineCount++;
        handleBinanceCandle(msg.data);
    } else if (msg.stream.includes("@bookTicker")) {
        _bnBookCount++;
        handleBinanceBookTicker(msg.data);
    } else if (msg.stream.includes("@aggTrade")) {
        _bnTradeCount++;
        handleBinanceAggTrade(msg.data);
    }
    _bnDebugLog();
}

/**
 * Handle bookTicker dari Binance WS — TICK-BY-TICK live price
 * Format:
 *   { e: "bookTicker", u: updateId, E: eventTime,
 *     s: "XAUUSDT", b: "2650.50", B: "12.5", a: "2650.60", A: "8.3" }
 *   b = best bid price, B = best bid qty
 *   a = best ask price, A = best ask qty
 *
 * Ini yang bikin Market Watch XAUUSD/GBPUSD berkedip real-time!
 */
function handleBinanceBookTicker(data) {
    if (!data || !data.s) return;

    const bnSymbol = data.s;                    // "XAUUSDT"
    const uiSymbol = getUISymbol(bnSymbol);      // "XAUUSD"
    if (!uiSymbol) return;

    // Mid price = (best bid + best ask) / 2
    const bestBid = parseFloat(data.b);
    const bestAsk = parseFloat(data.a);
    const midPrice = (bestBid + bestAsk) / 2;
    const timeSec = Math.floor(Date.now() / 1000);

    // Push ke Market Watch — ini yang bikin harga berkedip!
    sendTickToWasm(uiSymbol, midPrice, 0, timeSec);
}

/**
 * Handle aggTrade dari Binance WS — INDIVIDUAL TRADES
 * Format:
 *   { e: "aggTrade", E: eventTime, s: "XAUUSDT",
 *     p: "2650.55", q: "0.5", T: tradeTime, m: isBuyerMaker }
 *   p = price, q = quantity, m = true if seller is maker
 *
 * Dipakai untuk:
 *   1. Push footprint ke WASM (buy/sell volume per price level)
 *   2. Update candle tick-by-tick (lebih responsif dari kline 100ms)
 *   3. Market Watch live price (backup bookTicker)
 */
function handleBinanceAggTrade(data) {
    if (!data || !data.s) return;

    const bnSymbol = data.s;                    // "XAUUSDT"
    const uiSymbol = getUISymbol(bnSymbol);      // "XAUUSD"
    if (!uiSymbol) return;

    const price = parseFloat(data.p);
    const qty = parseFloat(data.q);
    const timeMs = data.T;
    const timeSec = Math.floor(timeMs / 1000);
    const isSell = data.m === true;   // isBuyerMaker = true → sell trade

    // ── 1. Push footprint ke WASM (buy_vol, sell_vol per price) ──
    if (uiSymbol === CURRENT_SYMBOL && !isDownloading) {
        const buyVol  = isSell ? 0 : qty;
        const sellVol = isSell ? qty : 0;
        notifyWASM_footprint(uiSymbol, timeSec, price, buyVol, sellVol, 0);
    }

    // ── 2. Push tick ke Market Watch ──
    sendTickToWasm(uiSymbol, price, qty, timeSec);
}

// Track last candle time per BN symbol (untuk deteksi bar close)
let bnLastCandleTime = {};

/**
 * Handle candle update dari Binance WS
 * Format kline data:
 *   { e: "kline", E: eventTime, s: "XAUUSDT", k: { t, T, s, i, o, h, l, c, v, x... } }
 *   k.x = is this kline closed? (boolean)
 *
 * Binance @kline_1m update setiap ~100ms (jauh lebih sering dari HL)
 * → candle chart XAUUSD update real-time sama kayak BTC!
 */
function handleBinanceCandle(data) {
    if (!data || !data.k) return;

    const k = data.k;
    const bnSymbol = k.s;                    // "XAUUSDT"
    const uiSymbol = getUISymbol(bnSymbol);   // "XAUUSD"
    if (!uiSymbol) return;

    const openTime = Math.floor(k.t / 1000);  // ms → seconds
    const o = parseFloat(k.o);
    const h = parseFloat(k.h);
    const l = parseFloat(k.l);
    const c = parseFloat(k.c);
    const v = parseFloat(k.v) || 1;
    const isBarClosed = k.x === true;

    // Deteksi BAR CLOSE
    const prevTime = bnLastCandleTime[bnSymbol];
    const isNewBar = (prevTime !== undefined && openTime !== prevTime);

    if (isNewBar && prevTime) {
        // Bar sebelumnya sudah close — flush buffer ke IDB
        flushBuffer();
    }
    bnLastCandleTime[bnSymbol] = openTime;

    // Buffer ke IDB (simpan candle yang sudah close)
    if (downloadedSymbols.has(uiSymbol)) {
        if (isBarClosed) {
            addToBuffer(uiSymbol, [{ time: openTime, o, h, l, c, v }]);
        }
    }

    // Push ke chart utama (WASM) — candle forming tick-by-tick + bar close
    // Binance @kline_1m update ~100ms → candle XAUUSD bergerak real-time!
    // 🔥 V30 GAP-SENSOR: saat gap fill jalan → tahan di buffer (race KASUS 3A)
    if (uiSymbol === CURRENT_SYMBOL && !isDownloading) {
        if (typeof g_gapSensor !== 'undefined' && g_gapSensor.holdLive) {
            g_gapSensor.liveBuffer.set(openTime, { time: openTime, o, h, l, c, v });
        } else {
            notifyWASM_candle(o, h, l, c, openTime, v);
            if (openTime > lastWasmTime) lastWasmTime = openTime;
        }
    }
}

/**
 * Handle candle update dari HL WS
 * Format: { s: "BTC", i: "1m", t: openMs, T: closeMs, o, h, l, c, v, n }
 */
function handleHLCandle(data) {
    if (!data || !data.s) return;

    const hlCoin   = data.s;
    const uiSymbol = getUISymbol(hlCoin);
    const openTime = Math.floor(data.t / 1000); // ms → seconds
    const price    = parseFloat(data.c);
    const vol      = parseFloat(data.v) || 1;

    // Deteksi BAR CLOSE: kalau openTime berubah, candle sebelumnya sudah close
    const prevTime = hlLastCandleTime[hlCoin];
    const isNewBar = (prevTime !== undefined && openTime !== prevTime);

    if (isNewBar && prevTime) {
        // Bar sebelumnya sudah close — simpan ke IDB
        // (data bar close sudah di-push ke WASM saat update terakhir)
        // Flush buffer agar masuk IDB
        flushBuffer();
    }

    hlLastCandleTime[hlCoin] = openTime;

    const o = parseFloat(data.o);
    const h = parseFloat(data.h);
    const l = parseFloat(data.l);
    const c = parseFloat(data.c);
    const v = parseFloat(data.v) || 1;

    // Push tick ke semua symbol (Market Watch + tab non-primary)
    sendTickToWasm(uiSymbol, c, v, openTime);

    // Buffer untuk IDB (hanya symbol yang pernah dibuka)
    if (downloadedSymbols.has(uiSymbol)) {
        addToBuffer(uiSymbol, [{ time: openTime, o, h, l, c, v }]);
    }

    // Push candle ke chart (hanya CURRENT_SYMBOL)
    // 🔥 V30 GAP-SENSOR: saat gap fill jalan → tahan di buffer (race KASUS 3A)
    if (uiSymbol === CURRENT_SYMBOL && !isDownloading) {
        if (typeof g_gapSensor !== 'undefined' && g_gapSensor.holdLive) {
            g_gapSensor.liveBuffer.set(openTime, { time: openTime, o, h, l, c, v });
        } else {
            notifyWASM_candle(o, h, l, c, openTime, v);
            if (openTime > lastWasmTime) lastWasmTime = openTime;
        }
    } else if (downloadedSymbols.has(uiSymbol) && !isDownloading) {
        // Non-primary tab
        if (Module._wasm_push_candle_for_symbol) {
            Module.ccall('wasm_push_candle_for_symbol', null,
                ['string','number','number','number','number','number','number'],
                [uiSymbol, o, h, l, c, openTime, v]);
        }
    }
}

/**
 * Handle allMids — update harga semua pair untuk Market Watch
 * Format: { mids: { "BTC": "70050.0", "ETH": "3800.0", ... } }
 */
function handleHLAllMids(data) {
    if (!data || !data.mids) return;

    for (const [hlCoin, priceStr] of Object.entries(data.mids)) {
        const uiSymbol = getUISymbol(hlCoin);
        if (!uiSymbol || !PLATFORM.SYMBOL_MAP[uiSymbol]) continue;

        const price = parseFloat(priceStr);
        if (price <= 0 || isNaN(price)) continue;

        // Kirim ke WASM sebagai tick (untuk Market Watch panel)
        sendTickToWasm(uiSymbol, price, 1, Math.floor(Date.now() / 1000));
    }
}

/**
 * Handle trades stream — untuk live footprint
 * Format: [{ coin, side, px, sz, time, ... }, ...]
 */
function handleHLTrades(dataArray) {
    if (!Array.isArray(dataArray)) return;

    for (const trade of dataArray) {
        if (!trade.coin) continue;

        const uiSymbol = getUISymbol(trade.coin);
        if (!downloadedSymbols.has(uiSymbol)) continue;

        const price   = parseFloat(trade.px);
        const size    = parseFloat(trade.sz);
        const isBuy   = trade.side === "B";
        const barTime = Math.floor((trade.time || Date.now()) / 1000);
        // Round down ke menit (bar time M1)
        const barTimeM1 = barTime - (barTime % 60);

        const buyVol  = isBuy  ? size * price : 0;
        const sellVol = !isBuy ? size * price : 0;

        notifyWASM_footprint(uiSymbol, barTimeM1, price, buyVol, sellVol);
    }
}

// =========================================================
// 8. SWITCH PAIR (SetActiveSymbol) — OPTIMIZED 3 SKENARIO
// =========================================================
//   SKENARIO 1 (No IDB):  Binary TURBO → push langsung → gap fill background
//   SKENARIO 2 (IDB Hit): Baca IDB sekali → push langsung → gap fill background
//   SKENARIO 3 (Live):    Quick switch → cache push instant → gap fill background
//
//   Optimasi utama:
//   - Tidak ada double IDB read (dulu: baca IDB → rebuildFullFromDB → baca IDB lagi)
//   - Gap fill JALAN DI BACKGROUND (chart sudah muncul, user bisa pakai)
//   - 16ms artificial delay dihapus (unused)
// =========================================================
window.SetActiveSymbol = async function(newSym) {
    if (isDownloading) {
        logWarn(`[UI] Still loading ${CURRENT_SYMBOL}, queued: ${newSym}`);
        pendingSymbolSwitch = newSym;
        return;
    }

    if (CURRENT_SYMBOL && CURRENT_SYMBOL === newSym && isWasmReady) return;

    // 🔥 FIX: Skip loading overlay kalau ini startup auto-load (oldSym kosong)
    //   - Startup reload: C++ sudah tau symbol → oldSym="" → skip overlay
    //   - User switch via picker: oldSym="BTCUSDT" → show overlay
    const isStartupAutoLoad = (!CURRENT_SYMBOL || CURRENT_SYMBOL === "");

    logInfo(`[UI] Switching: ${CURRENT_SYMBOL} → ${newSym}`);
    await flushBuffer();

    const oldSym = CURRENT_SYMBOL;
    CURRENT_SYMBOL = newSym;
    lastWasmTime   = 0;
    g_noMoreHistory.delete(newSym);

    if (oldSym && oldSym !== newSym && window.clearFPForSymbol) {
        window.clearFPForSymbol(oldSym);
    }
    g_lazyLoadInProgress = false;
    g_initialLoadDone = false;

    // 🔥 RESET scroll guard — supaya lazy load gak fire sebelum user scroll symbol baru
    g_userHasScrolled = false;
    window.__userHasScrolled = false;  // sync C++ gate (EM_ASM_INT) juga

    g_tabSymbolMap.set(0, newSym);
    resetTabLazy(0);

    // 🔥 FIX: Hanya show overlay kalau user explicit switch (bukan startup reload)
    if (!isStartupAutoLoad) {
        showLoadingOverlay(`Switching to ${newSym}...`, 0);
    } else {
        logInfo(`[STARTUP] Auto-load detected, skip "Switching" overlay`);
    }

    if (Module && Module._wasm_clear_chart) {
        Module._wasm_clear_chart();
        logInfo(`[CHART] GPU + candles cleared for ${oldSym} → ${newSym}`);
    }

    // 🔥 OPTIMASI: Hapus 16ms artificial delay — tidak diperlukan
    // await new Promise(r => setTimeout(r, 16));

    // Subscribe ke HL WS untuk symbol baru
    subscribeCandleStream(newSym);

    // ════════════════════════════════════════════════════════════════
    // 🔥 OPTIMASI: Cek apakah IDB sudah punya data symbol ini
    //   - Kalau YA → SKENARIO 2 (IDB Hit): push langsung tanpa baca IDB ulang
    //   - Kalau TIDAK → SKENARIO 1 (No IDB): download binary/REST
    // ════════════════════════════════════════════════════════════════
    // 🚀 SNAPSHOT CACHE V22: Instant reload via WASM FS (IDBFS)
    //   Cek snapshot dulu (instant ~50ms untuk 100K candle)
    //   Kalau ada → pakai snapshot, return early (skip IDB JS read)
    //   Kalau gak ada → lanjut ke IDB/binary flow (original)
    // ════════════════════════════════════════════════════════════════
    if (CURRENT_SYMBOL && Module._wasm_snapshot_exists && Module._wasm_load_snapshot) {
        const exists = Module._wasm_snapshot_exists(CURRENT_SYMBOL);
        if (exists) {
            logGood(`[SNAPSHOT] Found for ${CURRENT_SYMBOL} → instant load...`);
            showLoadingOverlay(`Loading ${CURRENT_SYMBOL} from snapshot`, 50);

            // 🔥 Load snapshot ke WASM (instant! ~50ms untuk 100K candle)
            const snapshotCount = Module._wasm_load_snapshot(CURRENT_SYMBOL);
            if (snapshotCount > 0) {
                if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(1);
                isRendering = true;

                if (Module._wasm_rebuild_all_htfs) Module._wasm_rebuild_all_htfs();
                if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
                if (Module._wasm_trigger_goto_live) Module._wasm_trigger_goto_live();

                if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(0);
                isRendering = false;

                g_initialLoadDone = true;
                hideLoadingOverlay();
                logGood(`[SNAPSHOT] ✅ ${CURRENT_SYMBOL}: ${snapshotCount} bars loaded INSTANT!`);

                // 🔥 V30: sensor aktif — kalau gap fill di bawah mati, sensor yang retry
                startGapSensor();

                // Gap fill di background (V30: lewat gapFillUnified → auto-route + retry + holdLive)
                (async () => {
                    try {
                        const existing = await getAllCandlesFromDB(CURRENT_SYMBOL);
                        if (existing.length > 0) {
                            const latestTime = existing.reduce((max, c) => c.time > max ? c.time : max, 0);
                            lastWasmTime = latestTime;
                            const nowEpoch = Math.floor(Date.now() / 1000);
                            const gapSeconds = nowEpoch - latestTime;

                            if (gapSeconds > 30) {
                                logWarn(`[SNAPSHOT-GAP] ${Math.floor(gapSeconds/60)}m gap → background fill`);
                                await gapFillUnified(latestTime, 'SNAPSHOT-GAP');
                                setTimeout(() => {
                                    saveSnapshotWithSync(CURRENT_SYMBOL, 'after gap fill');
                                }, 1000);
                            }
                        }
                    } catch(e) {
                        logWarn(`[SNAPSHOT-GAP] Error: ${e.message}`);
                    }
                })();

                // 🔥 RETURN EARLY — skip IDB/binary flow
                return;
            } else {
                logWarn(`[SNAPSHOT] Load failed → fallback to IDB`);
            }
        }
    }

    // ════════════════════════════════════════════════════════════════
    // 🔥 SKIP IDB CHECK — langsung binary path (instant via Service Worker cache)
    //   Strategi: "binary as source of truth" — IDB cuma write-only untuk persistence.
    //
    //   Alasan skip IDB:
    //     1. IDB read 50k+ rows = 500ms-2s blocking (slow!)
    //     2. Binary via SW cache = ~50ms (instant!)
    //     3. Gap fill background tetap jalan → data tetap fresh
    //     4. IDB save tetap jalan di background → lazy load persistence OK
    //
    //   Trade-off: kalau IDB ada data lebih baru dari binary (user live trading
    //   di session sebelumnya), data tersebut di-fetch ulang via gap fill REST.
    //   Delay 1-2 detik untuk data terbaru, tapi reload jadi INSTANT.
    // ════════════════════════════════════════════════════════════════
    logInfo(`[INIT] ${CURRENT_SYMBOL}: skip IDB check → langsung binary (instant via SW cache)`);
    const existing = [];  // ← skip IDB read (gak di-baca sama sekali)
    const MIN = 500;

    if (false /* existing.length >= MIN — SKENARIO 2 disabled */) {
        // ════════════════════════════════════════════════════════════
        // 🔥 SKENARIO 2: IDB CACHE HIT — DINONAKTIFKAN
        //   Alasan: baca 50k dari IDB + push 50k ke WASM = 500ms-2s blocking.
        //   Binary path (SKENARIO 1) lebih cepat krn pakai Service Worker HTTP cache.
        //   Untuk re-enable: ganti `if (false)` jadi `if (existing.length >= MIN)`
        //   + uncomment `const existing = await getAllCandlesFromDB(...)` di atas.
        // ════════════════════════════════════════════════════════════
        logGood(`[CACHE HIT] ${CURRENT_SYMBOL}: ${existing.length} bars`);

        // 🔥 OPTIMASI: Push langsung ke WASM tanpa baca IDB ulang
        showLoadingOverlay(`Loading ${CURRENT_SYMBOL} from cache`, 50);
        pushCandlesToWASMDirect(CURRENT_SYMBOL, existing);
        hideLoadingOverlay();
        g_initialLoadDone = true;
        logInfo(`[INIT] Initial load selesai — lazy diizinkan`);

        // 🔥 OPTIMASI: Gap fill di BACKGROUND — chart sudah muncul!
        //   User bisa scroll/zoom sementara gap candles di-fetch
        const latestTime = existing.reduce((max, c) => c.time > max ? c.time : max, 0);
        const nowEpoch   = Math.floor(Date.now() / 1000);
        const gapSeconds = nowEpoch - latestTime;
        const gapMinutes = Math.floor(gapSeconds / 60);

        // 🔥 FIX: Skip gap fill kalau gap ≤ 30 detik (data fresh) atau latestTime invalid
        //   Sebelumnya: gapSeconds > 30 → tapi kalau latestTime=0, gapSeconds=nowEpoch (huge)
        //   Sekarang: cek latestTime > 0 dulu, baru cek gap
        if (latestTime > 0 && gapSeconds > 30 && gapMinutes > 0) {
            logWarn(`[GAP-BG] ${gapMinutes}m gap → background fill dari HL REST`);
            // Gap fill async — tidak block UI
            (async () => {
                try {
                    const gapCandles = await fetchGapCandles(CURRENT_SYMBOL, latestTime);
                    if (gapCandles.length > 0) {
                        // 🔥 FIX: Set g_primaryBulkLoading=true supaya wasm_push_candle
                        //    masuk KASUS 3.A (push_back historical) bukan KASUS 3.B (search & skip)
                        //    Tanpa ini, gap candle yang time-nya lebih kecil dari lastWasmTime
                        //    akan di-skip (HILANG dari chart)!
                        if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(1);
                        isRendering = true;

                        // Sort gap candles oldest→newest (penting supaya KASUS 1 jalan)
                        gapCandles.sort((a, b) => a.time - b.time);

                        // Push gap candles langsung ke WASM
                        for (const c of gapCandles) {
                            notifyWASM_candle(c.o, c.h, c.l, c.c, c.time, c.v || 1);
                            if (c.time > lastWasmTime) lastWasmTime = c.time;
                        }

                        // 🔥 FIX: Rebuild HTF supaya M5/H1/H4 ikut update dengan candle baru
                        if (Module._wasm_rebuild_all_htfs) Module._wasm_rebuild_all_htfs();

                        // 🔥 FIX: Force re-upload VBO supaya candle baru langsung render
                        //    Tanpa ini, gap render logic gak detect candle baru (srcSize naik tapi ec gak berubah)
                        if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();

                        // Clear primary loading flag
                        if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(0);
                        isRendering = false;

                        // 🔥 FIX: Trigger GoToLive supaya chart auto-scroll ke candle terbaru
                        //    Tanpa ini, viewCenterIndex tetap di posisi lama → user gak lihat candle baru
                        if (Module._wasm_trigger_goto_live) Module._wasm_trigger_goto_live();

                        // Simpan ke IDB di background
                        addToBuffer(CURRENT_SYMBOL, gapCandles);
                        await flushBuffer();
                        logGood(`[GAP-BG] ✅ +${gapCandles.length} gap candles pushed + saved`);
                    }
                } catch(e) {
                    logWarn(`[GAP-BG] Gap fill error: ${e.message}`);
                    // 🔥 FIX: Clear flag kalau error (jangan biarkan stuck)
                    if (Module._wasm_set_primary_loading) Module._wasm_set_primary_loading(0);
                    isRendering = false;
                }
            })();
        } else {
            logInfo(`[GAP] IDB fresh (gap ${gapSeconds}s) → no gap fill needed`);
        }
    } else {
        // ════════════════════════════════════════════════════════════
        // 🔥 SKENARIO 1: CACHE MISS (No IDB) — First time load
        //   PRIORITAS LOAD:
        //   A) Chunked binary (BTCUSDT_part3.bin) ← PALING CEPAT
        //   B) Single binary lama (BTCUSDT.bin)   ← fallback lama
        //   C) HL REST API                         ← fallback terakhir
        // ════════════════════════════════════════════════════════════
        logWarn(`[CACHE MISS] ${CURRENT_SYMBOL} → sync...`);
        showLoadingOverlay(`Synchronizing ${CURRENT_SYMBOL}...`, 0);
        isDownloading = true;

        // ── A) Coba CHUNKED binary dulu (sistem baru) ───────────────
        let candles = await loadBinaryChunkNewest(CURRENT_SYMBOL);

        // ── B) Fallback: single .bin lama (tanpa index) ─────────────
        if (!candles || candles.length === 0) {
            logInfo(`[CACHE MISS] Chunked tidak ada → coba single .bin lama...`);
            candles = await downloadBinaryHistory(CURRENT_SYMBOL);
        }

        let usedBinary = false;
        let allCandles = [];  // semua candle (binary + gap) untuk IDB save

        if (candles && candles.length > 0) {
            usedBinary = true;
            allCandles = [...candles];

            // ═══════════════════════════════════════════════════════
            // TURBO: Push LANGSUNG ke WASM → chart muncul INSTAN!
            //   Tidak perlu simpan ke IDB dulu!
            // ═══════════════════════════════════════════════════════
            showLoadingOverlay(`Rendering ${CURRENT_SYMBOL}...`, 60);
            pushCandlesDirectToWASM(CURRENT_SYMBOL, allCandles);
            hideLoadingOverlay();

            // Chart sudah muncul! ✅ Sekarang simpan ke IDB di background
            logInfo(`[TURBO] Chart sudah tampil! Menyimpan ke IDB di background...`);
            saveToIDBBackground(CURRENT_SYMBOL, allCandles).then(() => {
                logGood(`[TURBO] ✅ IDB background save selesai — lazy load siap!`);
            });

            // 🔥 SAVE SNAPSHOT — supaya reload berikutnya INSTANT (~50ms via snapshot)
            //   Snapshot = save internal WASM state (candles + HTF) ke IDBFS file system.
            //   Load snapshot = restore internal state, gak perlu push ulang 50k candle.
            //   Delay 1.5s supaya IDB save & gap fill selesai dulu (avoid race condition).
            setTimeout(() => {
                saveSnapshotWithSync(CURRENT_SYMBOL, 'binary TURBO');
            }, 1500);

            // ═══════════════════════════════════════════════════════════════
            // 🔥 NEW: IDB UPGRADE via PREPEND — NO CLEAR, NO FULL REBUILD!
            //
            //   Arsitektur lama: CLEAR_CHART + rebuildFullFromDB (push 200k ulang, GPU rebuild VBO 200k)
            //     → FPS drop parah ~3-4 detik, padahal chart sudah punya 5834 candle
            //
            //   Arsitektur baru: PREPEND hanya candle LEBIH LAMA yang belum ada di chart
            //     1. Get IDB candles (200k)
            //     2. Get chart's oldest time via wasm_get_oldest_loaded_time (5834)
            //     3. Filter: only IDB candles dengan time < chart's oldest (~197k)
            //     4. pushCandlesViaPrepend(filtered) — NO CLEAR, NO GPU REBUILD!
            //     5. GPU auto-appends to VBO (incremental, fast)
            //
            //   Skenario: user pernah lazy load sampai 200k candle di session sebelumnya.
            //   IDB punya 200k. Tapi snapshot gak persist (WASM belum rebuild).
            //   Tanpa fix ini: reload mulai dari binary part5 (3k) → user harus scroll manual.
            //   Dengan fix ini: reload mulai dari binary (instant) → background prepend older.
            //
            //   Delay 800ms supaya binary render + initial IDB save selesai dulu.
            // ═══════════════════════════════════════════════════════════════
            // 🔥 ON-DEMAND MODE: IDB-UPGRADE default OFF.
            //   Auto-prepend 200k candle pasca-reload = sumber freeze (IDB read
            //   200k + filter + prepend 200k + rebuild SEMUA HTF + VBO refresh
            //   + GoToLive yang bikin view loncat).
            //   Data lama sekarang via lazy load saat mesin minta (scroll kiri →
            //   onNearLeftEdge → TAHAP 1 IDB, 5k candle/blok, mulus no-clear).
            //   Balikin: set PLATFORM.IDB_UPGRADE = true di config.js.
            if (g_idbUpgradeEnabled) {
            setTimeout(() => {
                (async () => {
                    try {
                        const idbCandles = await getAllCandlesFromDB(CURRENT_SYMBOL);
                        const binaryCount = allCandles.length;

                        if (idbCandles.length > binaryCount + 5000) {
                            // IDB punya significantly lebih banyak data → PREPEND older candles
                            logInfo(`[IDB-UPGRADE] IDB has ${idbCandles.length.toLocaleString()} vs chart ${binaryCount.toLocaleString()} → prepend older candles (no clear)`);

                            // 🔥 Get chart's oldest time via WASM
                            let chartOldestTime = 0;
                            if (Module._wasm_get_oldest_loaded_time) {
                                chartOldestTime = Module._wasm_get_oldest_loaded_time();
                            }

                            // 🔥 Filter: only IDB candles OLDER than chart's oldest
                            let olderCandles;
                            if (chartOldestTime > 0) {
                                olderCandles = idbCandles.filter(c => c.time < chartOldestTime);
                                logInfo(`[IDB-UPGRADE] Chart oldest=${new Date(chartOldestTime*1000).toISOString().slice(0,10)}, IDB older candles: ${olderCandles.length.toLocaleString()}`);
                            } else {
                                // Chart empty (edge case) → use all IDB
                                olderCandles = idbCandles;
                            }

                            if (olderCandles.length === 0) {
                                logInfo(`[IDB-UPGRADE] No older candles to prepend (chart already has all IDB data) → skip`);
                            } else {
                                // 🔥 PREPEND via WASM API — NO CLEAR, NO GPU REBUILD!
                                //   pushCandlesViaPrepend handles:
                                //   1. wasm_begin_prepend()
                                //   2. loop wasm_prepend_candle (only ~197k, not 200k!)
                                //   3. wasm_end_prepend() → sort + merge + offset viewCenterIndex
                                //   4. wasm_rebuild_all_htfs()
                                const prepended = await pushCandlesViaPrepend(olderCandles);

                                if (prepended) {
                                    // ✅ Prepend berhasil — NO CLEAR, NO FULL REBUILD!
                                    if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
                                    logGood(`[IDB-UPGRADE] ✅ Prepended ${olderCandles.length.toLocaleString()} older candles (no clear, no rebuild!)`);
                                } else {
                                    // ⚠️ Fallback: prepend gagal (WASM gak expose API) → rebuildFullFromDB
                                    logWarn(`[IDB-UPGRADE] Prepend gagal → fallback rebuildFullFromDB`);
                                    if (Module._wasm_save_view_anchor) Module._wasm_save_view_anchor();
                                    if (Module._wasm_clear_chart) Module._wasm_clear_chart();
                                    await rebuildFullFromDB(CURRENT_SYMBOL);
                                    if (Module._wasm_restore_view_anchor) Module._wasm_restore_view_anchor();
                                    if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
                                    logGood(`[IDB-UPGRADE] ✅ Rebuilt ${idbCandles.length.toLocaleString()} candles from IDB (fallback)`);
                                }
                            }

                            // 🔥 Update g_binChunkState: kalau IDB punya ~all parts, mark all as loaded
                            const state = g_binChunkState[CURRENT_SYMBOL];
                            if (state && state.indexMeta) {
                                const idx = state.indexMeta;
                                if (idbCandles.length >= idx.total_candles * 0.9) {
                                    state.loadedParts = Array.from({length: idx.parts}, (_, i) => i + 1);
                                    state.allDone = true;
                                    state.oldestLoaded = idbCandles[0]?.time || state.oldestLoaded;
                                    logGood(`[IDB-UPGRADE] ✅ Marked all ${idx.parts} parts as loaded (IDB has full data) — lazy load skip binary`);
                                }
                            }

                            // Save snapshot setelah upgrade supaya reload berikutnya instant (kalau WASM sudah rebuild)
                            setTimeout(() => {
                                saveSnapshotWithSync(CURRENT_SYMBOL, 'after IDB upgrade');
                            }, 500);
                        } else {
                            logInfo(`[IDB-UPGRADE] IDB has ${idbCandles.length} vs binary ${binaryCount} → no upgrade needed`);
                        }
                    } catch(e) {
                        logWarn(`[IDB-UPGRADE] Error: ${e.message}`);
                    }
                })();
            }, 800);
            } else {
                logInfo(`[IDB-UPGRADE] ⏭️ OFF (on-demand) — chart keep ${allCandles.length.toLocaleString()} candle dari binary; data lama via lazy load saat mesin minta`);
            }

            // ═══════════════════════════════════════════════════════
            // 🔥 OPTIMASI: Gap fill di BACKGROUND
            //   Chart sudah muncul dari binary, gap fill jalan di belakang
            //   User bisa langsung pakai chart sementara data terbaru dimuat
            // ═══════════════════════════════════════════════════════
            const latestBinTime = candles[candles.length - 1].time;
            const nowEpoch = Math.floor(Date.now() / 1000);
            const gapSec = nowEpoch - latestBinTime;
            const gapMin = Math.floor(gapSec / 60);

            if (gapSec > 60) {
                // 🔥 V30: gap fill sekarang lewat gapFillUnified (GAP-SENSOR engine)
                //   - auto-route provider (Gold→Binance | Crypto→Hyperliquid)
                //   - retry + backoff kalau fetch mati (504/cors/network)
                //     ← dulu: fire-and-forget, gagal 1x = chart stale selamanya (musti reload)
                //   - holdLive buffer (race KASUS 3A aman)
                //   - sensor 5s tetap pantau setelah ini — kalau masih gagal, sensor retry
                logInfo(`[BIN-GAP-BG] ${gapMin}m gap → background fill via GAP-SENSOR engine`);
                gapFillUnified(latestBinTime, 'BIN-GAP-BG');
            }

        } else {
            // ═══════════════════════════════════════════════════════
            // FALLBACK: Binary tidak ada (404) → fetch dari HL REST
            //   (alur lama, tetap pakai IDB karena data kecil)
            // ═══════════════════════════════════════════════════════
            logWarn(`[FALLBACK] Binary tidak tersedia → fetch ${PLATFORM.HISTORY_BARS} candles dari Hyperliquid REST`);
            candles = await fetchHistoryPaginated(CURRENT_SYMBOL, PLATFORM.HISTORY_BARS);
            if (candles && candles.length > 0) {
                // 🔥 OPTIMASI: Push langsung ke WASM, simpan IDB di background
                showLoadingOverlay(`Rendering ${CURRENT_SYMBOL}...`, 80);
                pushCandlesDirectToWASM(CURRENT_SYMBOL, candles);
                hideLoadingOverlay();
                saveToIDBBackground(CURRENT_SYMBOL, candles).then(() => {
                    logGood(`[FALLBACK] ✅ IDB background save selesai`);
                    // 🔥 SNAPSHOT: Save snapshot untuk instant reload berikutnya
                    if (Module._wasm_save_snapshot) {
                        setTimeout(() => {
                            saveSnapshotWithSync(CURRENT_SYMBOL, 'REST fallback');
                        }, 2000);
                    }
                });
            } else {
                logErr(`[DOWNLOAD] Tidak ada data untuk ${CURRENT_SYMBOL}`);
                hideLoadingOverlay();
            }
        }

        isDownloading = false;
        g_initialLoadDone = true;

        // 🔥 V30: sensor "chart lengkap sampai sekarang?" aktif.
        //   Kalau BIN-GAP-BG di atas mati (504/cors/network), sensor ambil alih + retry backoff.
        startGapSensor();

        const source = usedBinary ? 'TURBO binary (gap dipantau sensor)' : 'HL REST + BG save';
        logGood(`✅ ${CURRENT_SYMBOL} loaded! (source: ${source})`);

        if (pendingSymbolSwitch) {
            const next = pendingSymbolSwitch;
            pendingSymbolSwitch = null;
            setTimeout(() => window.SetActiveSymbol(next), 300);
        }
    }
};

// =========================================================
// 9. LAZY LOAD (scroll kiri = fetch lebih lama)
// =========================================================
const LAZY_CHUNK = PLATFORM.LAZY_CHUNK || 5000;
let g_lazyLoadInProgress = false;
let g_noMoreHistory      = new Set();

// 🔥 NEW: Guard "user has scrolled" — supaya lazy load gak fire saat chart baru render.
//   Akar masalah: main.cpp line 7506 `if (start_idx <= 80) fire onNearLeftEdge`.
//   Setelah binary render 3007 candle, chart menampilkan SEMUA 3007 di viewport.
//   start_idx = 0 (bar kiri terlihat) → fire lazy load padahal user belum scroll!
//   Fix: track user interaction (wheel/mousedown/touch/keydown). Hanya allow lazy
//   load setelah user explicitly scroll. Reset saat switch symbol.
let g_userHasScrolled = false;
// 🔥 Expose ke window — supaya C++ (EM_ASM_INT di LAZY LOAD TRIGGER, main.cpp)
//   bisa cek "user sudah scroll?" SEBELUM set lazyPending & fire callback.
//   Tanpa gate ini: fire → JS skip (user belum scroll) → lazyPending nyangkut
//   true → lazy load LOCKED selamanya (mode on-demand jadi fatal).
window.__userHasScrolled = false;

function _markUserScrolled() {
    g_userHasScrolled = true;
    // Sync ke window untuk C++ gate (EM_ASM_INT di main.cpp LAZY LOAD TRIGGER)
    window.__userHasScrolled = true;
}

// 🔥 FIX: Pasang listener di window + document + canvas.emscripten.
//   Akar masalah: canvas.emscripten intercept wheel event (krn ImGui handle untuk zoom).
//   Listener di window saja gak ke-trigger krn event di-stop di canvas.
//   Solusi: pasang di window + document + canvas (capture phase supaya intercept sebelum ImGui).
function _installScrollListeners() {
    const opts = { passive: true, capture: true };
    window.addEventListener('wheel',     _markUserScrolled, opts);
    window.addEventListener('mousedown',  _markUserScrolled, opts);
    window.addEventListener('touchstart', _markUserScrolled, opts);
    window.addEventListener('keydown',    _markUserScrolled, opts);
    document.addEventListener('wheel',     _markUserScrolled, opts);
    document.addEventListener('mousedown',  _markUserScrolled, opts);
    document.addEventListener('touchstart', _markUserScrolled, opts);
    document.addEventListener('keydown',    _markUserScrolled, opts);
    // Canvas emscripten khusus (krn chart render di sini)
    const canvas = document.querySelector('canvas.emscripten') || document.querySelector('canvas');
    if (canvas) {
        canvas.addEventListener('wheel',     _markUserScrolled, opts);
        canvas.addEventListener('mousedown',  _markUserScrolled, opts);
        canvas.addEventListener('touchstart', _markUserScrolled, opts);
    } else {
        // Canvas belum ready, retry 1 detik lagi
        setTimeout(_installScrollListeners, 1000);
    }
}

// Pasang listener saat DOM ready (atau langsung kalau sudah ready)
if (typeof window !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', _installScrollListeners);
    } else {
        _installScrollListeners();
    }
}

// Per-tab lazy state
const g_tabLazy      = new Map();
const g_tabSymbolMap = new Map();

function getTabLazy(tabId) {
    if (!g_tabLazy.has(tabId)) {
        g_tabLazy.set(tabId, { inProgress: false, noMoreHistory: false, skipLogged: false });
    }
    return g_tabLazy.get(tabId);
}

function resetTabLazy(tabId) {
    g_tabLazy.set(tabId, { inProgress: false, noMoreHistory: false, skipLogged: false });
}

window.onNearLeftEdge = async function(oldestTime) {
    if (g_lazyLoadInProgress) return;

    // 🔥 GUARD: Skip lazy load kalau user belum scroll.
    //   Tanpa ini, chart baru render 3007 candle (semua visible di viewport)
    //   → WASM fire onNearLeftEdge (start_idx <= 80) → lazy load jalan padahal
    //   user masih di live view!
    if (!g_userHasScrolled) {
        logInfo(`[LAZY] ${CURRENT_SYMBOL}: skip (user belum scroll, chart masih di initial view)`);
        return;
    }
    if (g_noMoreHistory.has(CURRENT_SYMBOL)) return;
    if (!g_initialLoadDone) {
        logInfo(`[LAZY] ${CURRENT_SYMBOL}: initial load belum selesai, skip`);
        return;
    }

    g_lazyLoadInProgress = true;
    logInfo(`[LAZY] ${CURRENT_SYMBOL} oldest: ${new Date(oldestTime * 1000).toISOString().slice(0,10)}`);

    // TAHAP 1: cek IDB dulu
    //   🔥 FIX: Pakai PREPEND (no clear), BUKAN CLEAR+REBUILD!
    //   Sebelumnya: wasm_clear_chart + rebuildFullFromDB → chart hilang + FPS drop + render ulang 200k.
    //   Sekarang: pushCandlesViaPrepend(older) → hanya tambah candle lebih lama, chart tetap kelihatan.
    const older = await getOlderCandlesFromDB(CURRENT_SYMBOL, oldestTime, LAZY_CHUNK);
    if (older.length > 0) {
        logInfo(`[LAZY] IDB +${older.length} → prepend (no clear)`);
        const prepended = await pushCandlesViaPrepend(older);
        if (prepended) {
            // ✅ Prepend berhasil — NO CLEAR, NO FULL REBUILD!
            if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
            if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();
            logGood(`[LAZY] ✅ +${older.length} candles prepended from IDB (no clear!)`);
            g_lazyLoadInProgress = false;
            return;
        }
        // ⚠️ Fallback: prepend gagal → rebuildFullFromDB (lama, chart hilang)
        logWarn(`[LAZY] Prepend gagal → fallback rebuildFullFromDB`);
        if (Module._wasm_save_view_anchor) Module._wasm_save_view_anchor();
        if (Module._wasm_clear_chart) Module._wasm_clear_chart();
        await rebuildFullFromDB(CURRENT_SYMBOL);
        if (Module._wasm_restore_view_anchor) Module._wasm_restore_view_anchor();
        if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
        logGood(`[LAZY] ✅ rebuilt from IDB (+${older.length}, fallback)`);
        if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();
        g_lazyLoadInProgress = false;
        return;
    }

    // TAHAP 2: IDB habis → coba Binary Chunk lebih tua dulu! 🔥
    //   BTCUSDT_part2.bin → BTCUSDT_part1.bin → dst
    //   Versi PREPEND: langsung push 50k candle ke WASM tanpa clear chart!
    //   20x lebih cepat dari rebuildFullFromDB (skip IDB read 250k + sort + push 250k ulang).
    if (await hasBinaryOlderChunks(CURRENT_SYMBOL)) {
        logInfo(`[LAZY] IDB habis → coba older binary chunk (prepend mode)...`);
        // 🔥 FIX: Hapus _spinnerShow — lazy load pakai prepend (364ms), gak perlu spinner.
        //   Spinner animation + compositing layer bikin FPS drop saat paralel dengan prepend.

        const chunkCandles = await loadBinaryChunkOlder(CURRENT_SYMBOL, oldestTime);

        if (chunkCandles.length > 0) {
            // 🔥 PREPEND: push langsung ke WASM tanpa clear chart
            const prepended = await pushCandlesViaPrepend(chunkCandles);

            if (prepended) {
                // ✅ Prepend berhasil — save ke IDB di BACKGROUND (non-blocking)
                //   untuk persistence (supaya reload berikutnya cache hit di IDB)
                addToBuffer(CURRENT_SYMBOL, chunkCandles);
                flushBuffer().catch(e => logWarn(`[LAZY] IDB bg save error: ${e.message}`));

                // Force VBO refresh supaya candle hasil prepend langsung render
                if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
                if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();

                logGood(`[LAZY] ✅ +${chunkCandles.length.toLocaleString()} candles prepended (no rebuild!)`);
                g_lazyLoadInProgress = false;
                // 🔥 FIX: Hapus _spinnerHide (gak ada show lagi)
                return;
            }

            // ⚠️ Fallback: prepend gagal (WASM gak expose API) → rebuildFullFromDB (lama)
            logWarn(`[LAZY] Prepend gagal → fallback rebuildFullFromDB`);
            addToBuffer(CURRENT_SYMBOL, chunkCandles);
            await flushBuffer();

            if (Module._wasm_save_view_anchor)    Module._wasm_save_view_anchor();
            if (Module._wasm_clear_chart)         Module._wasm_clear_chart();
            await rebuildFullFromDB(CURRENT_SYMBOL);
            if (Module._wasm_restore_view_anchor) Module._wasm_restore_view_anchor();
            if (Module._wasm_force_vbo_refresh)   Module._wasm_force_vbo_refresh();
            if (Module._wasm_set_lazy_load_done)  Module._wasm_set_lazy_load_done();

            logGood(`[LAZY] ✅ +${chunkCandles.length.toLocaleString()} candles dari binary chunk (rebuild)`);
            g_lazyLoadInProgress = false;
            // 🔥 FIX: Hapus _spinnerHide (gak ada show lagi)
            return;
        }
        // Chunk habis semua → lanjut ke REST API
        logInfo(`[LAZY] Semua binary chunk habis → fallback HL REST`);
    }

    // TAHAP 3: Binary chunk habis / tidak ada → fetch dari Hyperliquid REST
    logInfo(`[LAZY] IDB habis → fetch dari HL REST before=${new Date(oldestTime*1000).toISOString().slice(0,10)}`);
    // 🔥 FIX: Hapus _spinnerShow — REST fetch gak perlu spinner (chart masih kelihatan).

    const olderCandles = await fetchOlderCandles(CURRENT_SYMBOL, oldestTime, LAZY_CHUNK);

    if (!olderCandles.length) {
        logInfo('[LAZY] HL tidak punya data lebih lama');
        g_noMoreHistory.add(CURRENT_SYMBOL);
        getTabLazy(0).noMoreHistory = true;
        if (Module._wasm_set_tab_no_more_history)
            Module.ccall('wasm_set_tab_no_more_history', null, ['number'], [0]);
        if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();
        g_lazyLoadInProgress = false;
        // 🔥 FIX: Hapus _spinnerHide (gak ada show lagi)
        return;
    }

    logGood(`[LAZY] ✅ +${olderCandles.length} candles dari HL REST`);
    addToBuffer(CURRENT_SYMBOL, olderCandles);
    await flushBuffer();

    if (Module._wasm_save_view_anchor) Module._wasm_save_view_anchor();
    if (Module._wasm_clear_chart) Module._wasm_clear_chart();
    await rebuildFullFromDB(CURRENT_SYMBOL);
    if (Module._wasm_restore_view_anchor) Module._wasm_restore_view_anchor();
    // 🔥 FIX v6: Force VBO refresh supaya candle hasil lazy load langsung render
    if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();

    if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();
    g_lazyLoadInProgress = false;
    // 🔥 FIX: Hapus _spinnerHide (gak ada show lagi)
};

// Per-tab lazy load
window.onNearLeftEdgeTab = async function(tabId, oldestTime) {
    const state = getTabLazy(tabId);
    if (state.inProgress || state.noMoreHistory) return;

    // 🔥 GUARD: Skip lazy load kalau user belum scroll (sama seperti primary tab).
    if (!g_userHasScrolled) {
        if (!state.skipLogged) {
            logInfo(`[LAZY TAB${tabId}] skip (user belum scroll) — release lazyPending, engine re-fire sampai user scroll`);
            state.skipLogged = true;
        }
        // 🔥 FIX: RELEASE C++ lazyPending! C++ set tab->lazyPending=true SEBELUM
        //   panggil callback ini. Return tanpa release → lazyPending nyangkut true
        //   → engine gak akan pernah fire lagi → lazy load LOCKED selamanya.
        //   Di mode ON-DEMAND (BIN-PRELOAD + IDB-UPGRADE OFF) ini fatal: user
        //   scroll kiri tapi chart gak nambah data. Release → engine re-fire
        //   tiap ~0.5s; begitu user scroll, fire berikutnya langsung eksekusi.
        //   (Setelah rebuild WASM, gate C++ (__userHasScrolled) mencegah fire
        //   ini sama sekali — release ini jadi defense-in-depth.)
        if (Module && Module._wasm_set_tab_lazy_done)
            Module.ccall('wasm_set_tab_lazy_done', null, ['number'], [tabId]);
        return;
    }
    state.skipLogged = false;  // user sudah scroll → reset log skip untuk tab ini

    state.inProgress = true;

    const symbol = g_tabSymbolMap.get(tabId);
    if (!symbol) {
        logWarn(`[LAZY TAB${tabId}] symbol unknown, skip`);
        // 🔥 FIX: Release lazyPending juga (sama alasannya dengan guard di atas)
        if (Module && Module._wasm_set_tab_lazy_done)
            Module.ccall('wasm_set_tab_lazy_done', null, ['number'], [tabId]);
        state.inProgress = false;
        return;
    }

    const isPrimary = (tabId === 0);
    const tag = isPrimary ? '[LAZY]' : `[LAZY TAB${tabId}]`;
    logInfo(`${tag} ${symbol} oldest: ${new Date(oldestTime*1000).toISOString().slice(0,10)}`);

    // TAHAP 1: cek IDB dulu
    //   🔥 FIX: Primary tab pakai PREPEND (no clear), BUKAN CLEAR+REBUILD!
    //   Non-primary tab tetap rebuildTabFromDB (prepend API hardcoded ke g_allCandles["M1"], gak support tab).
    const older = await getOlderCandlesFromDB(symbol, oldestTime, LAZY_CHUNK);
    if (older.length > 0) {
        if (isPrimary) {
            logInfo(`${tag} IDB +${older.length} → prepend (no clear)`);
            const prepended = await pushCandlesViaPrepend(older);
            if (prepended) {
                // ✅ Prepend berhasil — NO CLEAR, NO FULL REBUILD!
                if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
                if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();
                logGood(`${tag} ✅ +${older.length} candles prepended from IDB (no clear!)`);
                state.inProgress = false;
                return;
            }
            // ⚠️ Fallback: prepend gagal → rebuildFullFromDB
            logWarn(`${tag} Prepend gagal → fallback rebuildFullFromDB`);
            if (Module._wasm_save_view_anchor) Module._wasm_save_view_anchor();
            if (Module._wasm_clear_chart) Module._wasm_clear_chart();
            await rebuildFullFromDB(symbol);
            if (Module._wasm_restore_view_anchor) Module._wasm_restore_view_anchor();
            if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
            if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();
            logGood(`${tag} ✅ rebuilt from IDB (+${older.length}, fallback)`);
        } else {
            // Non-primary tab: tetap pakai rebuildTabFromDB (prepend API gak support tab)
            logInfo(`${tag} IDB +${older.length} → rebuild (non-primary tab)`);
            if (Module._wasm_save_view_anchor_tab)
                Module.ccall('wasm_save_view_anchor_tab', null, ['number'], [tabId]);
            await rebuildTabFromDB(tabId, symbol);
            if (Module._wasm_restore_view_anchor_tab)
                Module.ccall('wasm_restore_view_anchor_tab', null, ['number'], [tabId]);
            if (Module._wasm_set_tab_lazy_done)
                Module.ccall('wasm_set_tab_lazy_done', null, ['number'], [tabId]);
            logGood(`${tag} ✅ rebuilt from IDB (+${older.length})`);
        }
        state.inProgress = false;
        return;
    }

    // TAHAP 2: IDB habis → coba Binary Chunk lebih tua dulu! 🔥
    //   (Sama seperti primary tab — gunakan chunk binary sebelum fallback REST)
    if (await hasBinaryOlderChunks(symbol)) {
        logInfo(`${tag} IDB habis → coba older binary chunk...`);
        // 🔥 FIX: Hapus _spinnerShow — lazy load pakai prepend, gak perlu spinner.

        const chunkCandles = await loadBinaryChunkOlder(symbol, oldestTime);

        if (chunkCandles.length > 0) {
            // Simpan chunk ke IDB supaya lazy load berikutnya langsung dari IDB
            addToBuffer(symbol, chunkCandles);
            await flushBuffer();

            // Sisipkan data baru ke chart tab
            if (isPrimary) {
                // 🔥 V28.2 NO-CLEAR: PREPEND murni (tanpa clear_chart + rebuild).
                //   Path lama (clear+rebuildFullFromDB) bermasalah:
                //   1. Chart blank sejenak (isLoading) + push SEMUA candle ulang
                //   2. Baca-balik dari IDB bisa INKONSISTEN → data hilang diam-diam
                //      (bukti console: rebuild 20.134 padahal 7.382+20.000=27.382 —
                //       7.250 candle part terbaru hilang = gap 18 hari di chart!)
                //   Prepend: engine KEEP data RAM-nya, cukup sisipkan candle lama
                //   di depan → view di-anchor by TIME di wasm_end_prepend (TF-aware)
                //   → chart tetap kelihatan, view tetap diam, data LENGKAP.
                const prepended = await pushCandlesViaPrepend(chunkCandles);
                if (prepended) {
                    // ✅ VBO refresh wajib: prepend gak lewat clear_chart, jadi GPU
                    //    instances harus di-rebuild dari window 10K yang baru
                    if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
                    if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();
                    logGood(`${tag} ✅ +${chunkCandles.length.toLocaleString()} candles prepended (no clear, no rebuild)`);
                } else {
                    // ⚠️ Fallback: WASM lama belum expose prepend API → clear+rebuild
                    logWarn(`${tag} Prepend gagal → fallback rebuildFullFromDB`);
                    if (Module._wasm_save_view_anchor) Module._wasm_save_view_anchor();
                    if (Module._wasm_clear_chart) Module._wasm_clear_chart();
                    await rebuildFullFromDB(symbol);
                    if (Module._wasm_restore_view_anchor) Module._wasm_restore_view_anchor();
                    if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
                    if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();
                }
            } else {
                if (Module._wasm_save_view_anchor_tab)
                    Module.ccall('wasm_save_view_anchor_tab', null, ['number'], [tabId]);
                await rebuildTabFromDB(tabId, symbol);
                if (Module._wasm_restore_view_anchor_tab)
                    Module.ccall('wasm_restore_view_anchor_tab', null, ['number'], [tabId]);
                if (Module._wasm_set_tab_lazy_done)
                    Module.ccall('wasm_set_tab_lazy_done', null, ['number'], [tabId]);
            }

            logGood(`${tag} ✅ +${chunkCandles.length.toLocaleString()} candles dari binary chunk`);
            state.inProgress = false;
            return;
        }
        // Chunk habis semua → lanjut ke REST API
        logInfo(`${tag} Semua binary chunk habis → fallback HL REST`);
    }

    // TAHAP 3: Binary chunk habis / tidak ada → fetch dari Hyperliquid REST
    logInfo(`${tag} IDB habis → fetch dari HL REST`);
    const olderCandles = await fetchOlderCandles(symbol, oldestTime, LAZY_CHUNK);

    if (!olderCandles.length) {
        logWarn(`${tag} HL tidak punya data lebih lama`);
        state.noMoreHistory = true;
        if (Module._wasm_set_tab_no_more_history)
            Module.ccall('wasm_set_tab_no_more_history', null, ['number'], [tabId]);
        state.inProgress = false;
        return;
    }

    addToBuffer(symbol, olderCandles);
    await flushBuffer();

    if (isPrimary) {
        // 🔥 V28.2 NO-CLEAR: HL REST juga pakai prepend — konsisten dengan binary chunk.
        //   Tanpa clear chart: view anchored by time, chart tetap kelihatan.
        const prepended = await pushCandlesViaPrepend(olderCandles);
        if (prepended) {
            if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
            if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();
            logGood(`${tag} ✅ +${olderCandles.length.toLocaleString()} candles prepended from HL REST (no clear)`);
        } else {
            // ⚠️ Fallback: clear+rebuild + anchor (path lama)
            logWarn(`${tag} Prepend gagal → fallback rebuildFullFromDB`);
            if (Module._wasm_save_view_anchor) Module._wasm_save_view_anchor();
            if (Module._wasm_clear_chart) Module._wasm_clear_chart();
            await rebuildFullFromDB(symbol);
            if (Module._wasm_restore_view_anchor) Module._wasm_restore_view_anchor();
            // 🔥 FIX v6: Force VBO refresh (lazy load tab primary, dari HL REST)
            if (Module._wasm_force_vbo_refresh) Module._wasm_force_vbo_refresh();
            if (Module._wasm_set_lazy_load_done) Module._wasm_set_lazy_load_done();
        }
    } else {
        if (Module._wasm_save_view_anchor_tab)
            Module.ccall('wasm_save_view_anchor_tab', null, ['number'], [tabId]);
        await rebuildTabFromDB(tabId, symbol);
        if (Module._wasm_restore_view_anchor_tab)
            Module.ccall('wasm_restore_view_anchor_tab', null, ['number'], [tabId]);
        if (Module._wasm_set_tab_lazy_done)
            Module.ccall('wasm_set_tab_lazy_done', null, ['number'], [tabId]);
    }
    state.inProgress = false;
};

// =========================================================
// 10. REPLAY SUPPORT
// =========================================================
window.reloadLiveAfterReplay = async function() {
    console.log('%c[RELOAD] Replay selesai — reload live dari IDB...', 'color:#00AAFF;font-weight:bold');

    if (!isWasmReady || !Module) {
        console.warn('[RELOAD] WASM belum ready, skip');
        return;
    }

    if (Module._wasm_clear_chart) {
        Module._wasm_clear_chart();
        console.log('[RELOAD] WASM cleared');
    }

    lastWasmTime = 0;

    if (Module._wasm_set_replay_mode) {
        Module._wasm_set_replay_mode(0);
        console.log('[RELOAD] Gate dibuka');
    }

    if (g_rebuildInProgress) {
        logWarn('[RELOAD] ⚠️ g_rebuildInProgress ON → force reset');
        g_rebuildInProgress = false;
    }

    await new Promise(r => requestAnimationFrame(r));

    showLoadingOverlay('Restoring live data...', 0);
    await rebuildFullFromDB(CURRENT_SYMBOL);
    hideLoadingOverlay();

    if (window.clearAllFP) {
        window.clearAllFP();
        console.log('[RELOAD] FP cache cleared');
    }

    // Smart guard: auto-reload FP jika sebelumnya aktif
    let needsFP = false;
    try {
        if (Module._wasm_get_active_renderstyle) {
            const style = Module._wasm_get_active_renderstyle();
            needsFP = (style >= 3 && style <= 5);
        }
        if (!needsFP && window._lastFPStyleActive) {
            needsFP = true;
        }
    } catch(e) {}

    if (needsFP && CURRENT_SYMBOL) {
        if (window.requestFootprint) {
            window.requestFootprint(CURRENT_SYMBOL, 500, 0);
        }
    }

    console.log('%c[RELOAD] ✅ Live restored!', 'color:#00FF88;font-weight:bold');
};

// =========================================================
// 11. LOAD TAB SYMBOL (multi-tab) — OPTIMIZED
//   - Gap fill di BACKGROUND (chart muncul dulu dari cache)
//   - Tidak ada double IDB read (hemat 50-200ms)
// =========================================================
window.LoadTabSymbol = async function(tabId, symbol) {
    g_tabSymbolMap.set(tabId, symbol);
    resetTabLazy(tabId);
    logInfo(`[TAB${tabId}] LoadTabSymbol: ${symbol}`);

    const MIN     = 100;
    const candles = await getAllCandlesFromDB(symbol);

    if (candles.length >= MIN) {
        candles.sort((a, b) => a.time - b.time);
        logGood(`[TAB${tabId}] IDB hit: ${candles.length} bars → push langsung`);

        // 🔥 OPTIMASI: Push langsung dari memori, TIDAK baca IDB ulang
        if (Module._wasm_push_candle_for_tab) {
            if (Module._wasm_clear_tab) {
                Module._wasm_clear_tab(tabId);
            }
            for (const c of candles) {
                Module.ccall('wasm_push_candle_for_tab', null,
                    ['number','number','number','number','number','number','number'],
                    [tabId, c.o, c.h, c.l, c.c, c.time, c.v || 1]);
            }
            logGood(`[TAB${tabId}] ${candles.length} M1 candles pushed`);
            if (Module._wasm_rebuild_htfs_for_tab) Module._wasm_rebuild_htfs_for_tab(tabId);
            logGood(`[TAB${tabId}] ${symbol} siap!`);
        }

        // 🔥 OPTIMASI: Gap fill di BACKGROUND — chart sudah muncul
        const latestTime = candles.reduce((max, c) => c.time > max ? c.time : max, 0);
        const nowEpoch   = Math.floor(Date.now() / 1000);
        const gapSeconds = nowEpoch - latestTime;

        if (gapSeconds > 30) {
            const gapMinutes = Math.floor(gapSeconds / 60);
            logWarn(`[TAB${tabId}-GAP-BG] ${gapMinutes}m gap → background fill`);
            (async () => {
                try {
                    const gapCandles = await fetchGapCandles(symbol, latestTime);
                    if (gapCandles.length > 0) {
                        // Push gap candles langsung ke tab
                        for (const c of gapCandles) {
                            if (Module._wasm_push_candle_for_tab) {
                                Module.ccall('wasm_push_candle_for_tab', null,
                                    ['number','number','number','number','number','number','number'],
                                    [tabId, c.o, c.h, c.l, c.c, c.time, c.v || 1]);
                            }
                        }
                        if (Module._wasm_rebuild_htfs_for_tab) Module._wasm_rebuild_htfs_for_tab(tabId);
                        // Save to IDB
                        addToBuffer(symbol, gapCandles);
                        await flushBuffer();
                        logGood(`[TAB${tabId}-GAP-BG] ✅ +${gapCandles.length} gap candles pushed + saved`);
                    }
                } catch(e) {
                    logWarn(`[TAB${tabId}-GAP-BG] Gap fill error: ${e.message}`);
                }
            })();
        }

    } else {
        // IDB kosong → download fresh dari HL REST
        logWarn(`[TAB${tabId}] IDB kosong untuk ${symbol} → download fresh`);
        const dlCandles = await fetchHistoryPaginated(symbol, PLATFORM.HISTORY_BARS);
        if (dlCandles.length > 0) {
            addToBuffer(symbol, dlCandles);
            await flushBuffer();
            await rebuildTabFromDB(tabId, symbol);
        }
    }
};

// =========================================================
// 12. STARTUP
// =========================================================
var Module = Module || {};

Module.onRuntimeInitialized = async function() {
    logGood('[WASM] 🚀 RUNTIME INITIALIZED!');
    isWasmReady = true;

    // 🔥 V29.2.2: Binary data version guard — purge SEMUA binary state (SW cache,
    //   IDB, g_binChunkState, localStorage meta) kalau window.BINARY_DATA_VERSION
    //   beda dgn localStorage.MTV_binDataVer. WAJIB di awal, sebelum load data,
    //   supaya chart mulai dari binary fresh (bukan cache lama / IDB lama).
    //   Versi kosong (dev belum bump) → no-op, kompatibel workflow lama.
    try {
        await checkBinaryVersion();
    } catch (e) {
        logWarn(`[BIN-VER] checkBinaryVersion skip: ${e.message} (lanjut pakai cache biasa)`);
    }

    ['status','spinner','progress'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });

    // GUEST MODE
    const gateway = document.getElementById('login-gateway');
    if (gateway) gateway.style.display = 'none';
    const cv = document.getElementById('canvas');
    if (cv) { cv.style.opacity = '1'; cv.focus(); }
    if (Module._wasm_on_login_success) Module._wasm_on_login_success();

    // 🔥 HYBRID V21: Evict candle > 30 hari di background (hemat storage)
    setTimeout(() => {
        evictOldIDBCandles(30).catch(e => {
            logWarn(`[HYBRID-EVICT] Startup eviction skipped: ${e.message}`);
        });
    }, 5000);

    // Sync symbol dari C++ dulu sebelum connectWS
    let initialSym = "";
    try {
        if (Module._wasm_nav_get_symbol) {
            const symFromCpp = Module.ccall('wasm_nav_get_symbol', 'string', [], []);
            if (symFromCpp && symFromCpp.trim().length > 0) {
                initialSym = symFromCpp.trim();
                logGood(`[STARTUP] Symbol aktif dari C++: ${initialSym}`);
            }
        }
    } catch(e) { logWarn(`[STARTUP] Gagal ambil symbol dari C++: ${e.message}`); }

    if (!initialSym) {
        try {
            const savedState = localStorage.getItem("MyTradingApp_ChartState");
            if (savedState) {
                const j = JSON.parse(savedState);
                if (j.symbol && j.symbol.trim().length > 0) {
                    initialSym = j.symbol.trim();
                    logInfo(`[STARTUP] Symbol dari localStorage (fallback): ${initialSym}`);
                }
            }
        } catch(e) { logWarn(`[STARTUP] localStorage parse error: ${e.message}`); }
    }

    // ── AUTO-DETECT + CONNECT ──────────────────────────────────────
    // connectWS() sudah menangani: detectServerMode → connectServerWS ATAU
    // connectHLWebSocket + connectBinanceWebSocket + startForexPolling
    await connectWS();

    // Setelah connect, load symbol aktif
    if (initialSym) {
        logInfo(`[STARTUP] Auto-load ${initialSym} via SetActiveSymbol...`);
        if (g_serverMode === 'server') {
            // Server mode: minta data dari Python
            CURRENT_SYMBOL = initialSym;
            serverRequestSync(initialSym);
        } else {
            // Serverless: load dari IDB / HL REST seperti biasa
            await window.SetActiveSymbol(initialSym);
        }
        logGood(`[STARTUP] ✅ ${initialSym} ready`);
    } else {
        logInfo("[STARTUP] Menunggu user pilih symbol dari picker...");
        hideLoadingOverlay();
    }

};



window.addEventListener('beforeunload', () => flushBuffer());
setInterval(() => { if (candleBuffer.length > 0) flushBuffer(); }, 10000);

// ════════════════════════════════════════════════════════════════
// 🔥 FIX CRASH FIRST LOAD: Auto-resume pending symbol
//
// Saat first load, C++ mungkin call SetActiveSymbol() sebelum websocket6.js
// selesai load → crash "SetActiveSymbol is not defined".
// C++ simpan symbol pending di window.__pendingSymbol.
// Setelah websocket6.js load, cek & resume di sini.
// ════════════════════════════════════════════════════════════════
if (window.__pendingSymbol) {
    const pending = window.__pendingSymbol;
    window.__pendingSymbol = null;
    logGood(`[AUTO-RESUME] Resuming pending symbol: ${pending}`);
    // Beri delay 100ms supaya init lainnya selesai dulu
    setTimeout(() => {
        if (typeof window.SetActiveSymbol === 'function') {
            window.SetActiveSymbol(pending);
        }
    }, 100);
}

console.log("%c[WS] V22 HYBRID + Snapshot Cache ready ✅", "color:#FF8C00;font-weight:bold");
