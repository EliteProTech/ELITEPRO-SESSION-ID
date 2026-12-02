const { EliteProTechId } = require('./ids.js');
const config = require('../config');
const runPairingActions = require('./pairing-actions');
const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const {
    default: EliteProTechConnect,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    Browsers
} = require('@whiskeysockets/baileys');

const router = express.Router();
const sessionDir = path.join(__dirname, '..', 'session');
const activePairings = new Set();
const MAX_ACTIVE_PAIRINGS = 10;
const PAIRING_TIMEOUT_MS = 10 * 60 * 1000;
const SOCKET_SETTLE_DELAY_MS = 3000;

function closeSocket(socket) {
    if (!socket) return;
    try { socket.ev?.removeAllListeners(); } catch {}
    try { socket.ws?.close?.(); } catch {}
}

router.get('/', async (req, res) => {
    const number = String(req.query.number || '').replace(/\D/g, '');
    if (!/^\d{7,15}$/.test(number)) {
        return res.status(400).json({ error: 'Provide a valid phone number with country code.' });
    }
    if (activePairings.size >= MAX_ACTIVE_PAIRINGS) {
        return res.status(429).json({ error: 'Pairing service is busy. Try again shortly.' });
    }

    const id = EliteProTechId();
    activePairings.add(id);
    const authDir = path.join(sessionDir, id);
    let socket;
    let responseSent = false;
    let finished = false;
    let paired = false;
    let processingSession = false;
    let restartAttempts = 0;
    let restartTimer;
    let timeout;
    const pendingCredentialWrites = new Set();

    const cleanUpSession = async () => {
        try {
            await Promise.allSettled([...pendingCredentialWrites]);
            await fs.promises.rm(authDir, {
                recursive: true,
                force: true,
                maxRetries: 5,
                retryDelay: 250
            });
        } catch (error) {
            console.error(`[PAIR:${id}] Session cleanup failed:`, error.message || error);
        }
    };

    const finish = async (removeAuth = true) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        clearTimeout(restartTimer);
        closeSocket(socket);
        activePairings.delete(id);
        if (removeAuth) await cleanUpSession();
    };

    const sendError = async (status, message) => {
        if (!responseSent && !res.headersSent && !res.destroyed) {
            responseSent = true;
            res.status(status).json({ error: message });
        }
        await finish(true);
    };

    timeout = setTimeout(() => {
        void sendError(504, 'Pairing timed out. Request a new pairing code and try again.');
    }, PAIRING_TIMEOUT_MS);
    timeout.unref?.();

    res.once('close', () => {
        if (!responseSent) void finish(true);
    });

    try {
        const [{ version } = {}, auth] = await Promise.all([
            fetchLatestBaileysVersion().catch(() => ({})),
            useMultiFileAuthState(authDir)
        ]);
        if (finished) return;
        const { state, saveCreds } = auth;
        const logger = pino({ level: 'silent' });
        const createSocket = () => {
            const current = EliteProTechConnect({
                ...(version ? { version } : {}),
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(state.keys, logger)
                },
                printQRInTerminal: false,
                logger,
                browser: Browsers.macOS('Safari'),
                syncFullHistory: false,
                generateHighQualityLinkPreview: true,
                shouldIgnoreJid: jid => !!jid?.endsWith('@g.us'),
                getMessage: async () => undefined,
                markOnlineOnConnect: true,
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000
            });

            current.ev.on('creds.update', update => {
                const write = saveCreds(update);
                pendingCredentialWrites.add(write);
                void write
                    .catch(error => console.error(`[PAIR:${id}] Credential save failed:`, error.message || error))
                    .finally(() => pendingCredentialWrites.delete(write));
            });
            current.ev.on('connection.update', update => handleConnectionUpdate(current, update));
            return current;
        };

        const handleConnectionUpdate = (current, update) => {
            if (finished || socket !== current) return;
            const { connection, lastDisconnect } = update || {};
            if (connection === 'open' && !processingSession) {
                paired = true;
                processingSession = true;
                void (async () => {
                    try {
                        console.log(`[PAIR:${id}] WhatsApp connected; saving credentials for delivery.`);
                        await runPairingActions(current, `[PAIR:${id}]`);
                        await new Promise(resolve => setTimeout(resolve, SOCKET_SETTLE_DELAY_MS));
                        state.creds.registered = true;
                        await Promise.allSettled([...pendingCredentialWrites]);
                        await saveCreds();
                        let sessionData;
                        for (let attempt = 0; attempt < 15 && !sessionData && !finished; attempt++) {
                            try {
                                const credsPath = path.join(authDir, 'creds.json');
                                if (fs.existsSync(credsPath)) {
                                    const data = fs.readFileSync(credsPath);
                                    if (data.length > 100) sessionData = data;
                                }
                            } catch (error) {
                                console.error('[PAIR] Credential read failed:', error.message || error);
                            }
                            if (!sessionData) await new Promise(resolve => setTimeout(resolve, 1000));
                        }
                        if (!sessionData || finished) throw new Error('Pairing completed, but credentials were not saved.');

                        const recipient = `${number}@s.whatsapp.net`;
                        await current.sendMessage(recipient, { text: sessionData.toString('utf8') });
                        await current.sendMessage(recipient, { text: config.sessionInfoMessage });
                        await new Promise(resolve => setTimeout(resolve, 3000));
                        console.log(`[PAIR:${id}] Credentials and setup message sent to the paired number as text.`);
                    } catch (error) {
                        console.error(`[PAIR:${id}] Session delivery failed:`, error.message || error);
                    } finally {
                        await finish(true);
                    }
                })();
            }

            if (connection === 'close' && !finished && !paired) {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                if (Number(statusCode) === 515 && responseSent && restartAttempts < 3) {
                    restartAttempts++;
                    console.warn(`[PAIR:${id}] Baileys requested socket restart (515); retry ${restartAttempts}/3.`);
                    socket = null;
                    closeSocket(current);
                    restartTimer = setTimeout(() => {
                        restartTimer = null;
                        if (finished || paired || socket) return;
                        try {
                            socket = createSocket();
                        } catch (error) {
                            console.error(`[PAIR:${id}] Socket restart failed:`, error.message || error);
                            void finish(true);
                        }
                    }, 1500);
                    restartTimer.unref?.();
                    return;
                }
                const message = `Pairing connection closed${statusCode ? ` (${statusCode})` : ''}. Request a new code and retry.`;
                console.error(`[PAIR:${id}]`, message, lastDisconnect?.error?.message || '');
                if (!responseSent) void sendError(503, message);
                else void finish(true);
            }
        };

        socket = createSocket();

        if (state.creds.registered) {
            return await sendError(409, 'This pairing session is already registered. Start a new request.');
        }

        await socket.waitForSocketOpen();
        if (finished) return;
        await new Promise(resolve => setTimeout(resolve, SOCKET_SETTLE_DELAY_MS));
        if (finished) return;
        const code = await socket.requestPairingCode(number);
        if (!code) throw new Error('Baileys did not return a pairing code.');
        if (!responseSent && !res.headersSent && !res.destroyed) {
            responseSent = true;
            res.json({ code });
        }
    } catch (error) {
        console.error('[PAIR] Pair-code request failed:', error.message || error);
        await sendError(503, 'Could not create a pairing code. Please retry.');
    }
});

module.exports = router;
