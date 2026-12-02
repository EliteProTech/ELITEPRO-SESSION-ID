const { EliteProTechId } = require('./ids.js');
const config = require('../config');
const runPairingActions = require('./pairing-actions');
const QRCode = require('qrcode');
const express = require('express');
const path = require('path');
const fs = require('fs');
const pino = require('pino');
const {
    default: EliteProTechConnect,
    useMultiFileAuthState,
    Browsers,
    fetchLatestBaileysVersion,
    jidNormalizedUser
} = require('@whiskeysockets/baileys');

const router = express.Router();
const sessionDir = path.join(__dirname, '..', 'session');
const qrSessions = new Map();
const MAX_ACTIVE_QR_SESSIONS = 5;
const MAX_RECONNECTS = 5;
const SESSION_TIMEOUT_MS = 8 * 60 * 1000;

function closeSocket(socket) {
    if (!socket) return;
    try { socket.ev?.removeAllListeners(); } catch {}
    try { socket.ws?.close?.(); } catch {}
}

function publish(session) {
    session.updatedAt = Date.now();
}

function normalizeWhatsAppJid(value) {
    const address = String(value || '').trim();
    if (!address) return null;
    if (address.includes('@')) {
        const normalized = jidNormalizedUser(address);
        return normalized || null;
    }
    const digits = address.replace(/\D/g, '');
    return digits ? `${digits}@s.whatsapp.net` : null;
}

function maskWhatsAppJid(jid) {
    const [user = '', server = ''] = String(jid || '').split('@');
    const digits = user.replace(/\D/g, '');
    const suffix = digits.slice(-4) || user.slice(-4);
    return `${suffix ? `***${suffix}` : '***'}${server ? `@${server}` : ''}`;
}

function getRecipientCandidates(socket, state) {
    const candidates = [
        { source: 'socket.user.phoneNumber', jid: normalizeWhatsAppJid(socket.user?.phoneNumber) },
        { source: 'creds.me.id', jid: normalizeWhatsAppJid(state.creds.me?.id) },
        { source: 'socket.user.id', jid: normalizeWhatsAppJid(socket.user?.id) }
    ];
    const seen = new Set();
    return candidates.filter(candidate => {
        if (!candidate.jid || seen.has(candidate.jid)) return false;
        seen.add(candidate.jid);
        return true;
    });
}

async function finishSession(session, status, message) {
    if (session.finished) return;
    session.finished = true;
    session.status = status;
    session.message = message || '';
    clearTimeout(session.timeout);
    clearTimeout(session.reconnectTimer);
    closeSocket(session.socket);
    session.socket = null;
    publish(session);
    await Promise.allSettled([...session.pendingCredentialWrites]);
    const authDir = path.resolve(session.authDir);
    const relativeAuthDir = path.relative(sessionDir, authDir);
    if (!relativeAuthDir || relativeAuthDir.startsWith('..') || path.isAbsolute(relativeAuthDir)) {
        console.error(`[QR:${session.id}] Refused unsafe session cleanup path.`);
    } else {
        try {
            await fs.promises.rm(authDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
        } catch (error) {
            console.error(`[QR:${session.id}] Session cleanup failed:`, error.message || error);
        }
    }
    session.removeTimer = setTimeout(() => qrSessions.delete(session.id), 60_000);
    session.removeTimer.unref?.();
}

function scheduleReconnect(session, error) {
    if (session.finished || session.paired || session.reconnectTimer) return;
    if (session.reconnects >= MAX_RECONNECTS) {
        void finishSession(session, 'error', error || 'Could not establish a stable connection.');
        return;
    }
    const delay = Math.min(1500 * (2 ** session.reconnects), 15000);
    session.reconnects++;
    session.status = 'connecting';
    session.qr = null;
    session.message = 'Connection interrupted. Reconnecting…';
    publish(session);
    session.reconnectTimer = setTimeout(() => {
        session.reconnectTimer = null;
        void connectSession(session);
    }, delay);
}

async function connectSession(session) {
    if (session.finished || session.socket) return;
    try {
        const [{ version } = {}, auth] = await Promise.all([
            fetchLatestBaileysVersion().catch(() => ({})),
            useMultiFileAuthState(session.authDir)
        ]);
        if (session.finished) return;
        const { state, saveCreds } = auth;
        const logger = pino({ level: 'silent' });
        const socket = EliteProTechConnect({
            ...(version ? { version } : {}),
            auth: state,
            printQRInTerminal: false,
            logger,
            browser: Browsers.macOS('Safari'),
            syncFullHistory: false,
            markOnlineOnConnect: false,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 30000
        });
        session.socket = socket;
        session.status = 'connecting';
        publish(session);

        socket.ev.on('creds.update', () => {
            const write = saveCreds();
            session.pendingCredentialWrites.add(write);
            void write
                .catch(error => console.error('[QR] Credential save failed:', error.message || error))
                .finally(() => session.pendingCredentialWrites.delete(write));
        });
        socket.ev.on('connection.update', update => {
            if (session.finished || session.socket !== socket) return;
            const { connection, qr, lastDisconnect } = update || {};

            if (qr) {
                void QRCode.toDataURL(qr).then(dataUrl => {
                    if (session.finished || session.socket !== socket) return;
                    session.qr = dataUrl;
                    session.status = 'waiting';
                    session.message = '';
                    publish(session);
                }).catch(error => {
                    console.error('[QR] QR rendering failed:', error.message || error);
                    void finishSession(session, 'error', 'Could not render the QR code.');
                });
            }

            if (connection === 'open' && !session.processing) {
                console.log(`[QR:${session.id}] WhatsApp connection opened.`);
                session.paired = true;
                session.processing = true;
                state.creds.registered = true;
                session.status = 'paired';
                session.qr = null;
                session.message = 'Connected. Saving credentials and preparing creds.json for your WhatsApp DM…';
                publish(session);
                void (async () => {
                    try {
                        await runPairingActions(socket, `[QR:${session.id}]`);
                        await Promise.allSettled([...session.pendingCredentialWrites]);
                        await saveCreds();
                        let sessionData;
                        for (let attempt = 0; attempt < 20 && !sessionData && !session.finished; attempt++) {
                            try {
                                const credsPath = path.join(session.authDir, 'creds.json');
                                if (fs.existsSync(credsPath)) {
                                    const data = fs.readFileSync(credsPath);
                                    if (data.length > 100) sessionData = data;
                                }
                            } catch (error) {
                                console.error('[QR] Credential read failed:', error.message || error);
                            }
                            if (!sessionData) await new Promise(resolve => setTimeout(resolve, 1000));
                        }
                        if (!sessionData || session.finished) throw new Error('Credentials were not saved after pairing.');

                        const recipients = getRecipientCandidates(socket, state);
                        if (!recipients.length) throw new Error('Could not determine the paired account DM address.');
                        let sentTo;
                        let sendError;
                        let sentMessage;
                        let resolveStatus;
                        const seenStatusIds = new Set();
                        const onStatusUpdate = updates => {
                            for (const item of updates || []) {
                                const messageId = item?.key?.id;
                                if (!messageId) continue;
                                seenStatusIds.add(messageId);
                                if (messageId !== sentMessage?.key?.id) continue;
                                console.log(`[QR:${session.id}] WhatsApp delivery status update: ${item.update?.status ?? 'unspecified'}.`);
                                resolveStatus?.(true);
                                return;
                            }
                        };
                        socket.ev.on('messages.update', onStatusUpdate);
                        let statusReceived = false;
                        try {
                            for (const candidate of recipients) {
                                try {
                                    sentMessage = await socket.sendMessage(candidate.jid, {
                                        text: sessionData.toString('utf8')
                                    });
                                    sentTo = candidate;
                                    break;
                                } catch (error) {
                                    sendError = error;
                                    console.warn(`[QR:${session.id}] Credentials text relay failed for ${candidate.source}=${maskWhatsAppJid(candidate.jid)}:`, error.message || error);
                                }
                            }
                            if (!sentTo) throw sendError || new Error('WhatsApp rejected the credentials text.');
                            console.log(`[QR:${session.id}] Credentials text relay accepted; message id ${sentMessage?.key?.id || 'unavailable'}; target ${sentTo.source}=${maskWhatsAppJid(sentTo.jid)}.`);
                            try {
                                const infoMessage = await socket.sendMessage(sentTo.jid, { text: config.sessionInfoMessage });
                            } catch (error) {
                                console.error(`[QR:${session.id}] Setup information text failed:`, error.message || error);
                            }
                            const messageId = sentMessage?.key?.id;
                            statusReceived = Boolean(messageId && seenStatusIds.has(messageId));
                            if (!statusReceived && messageId) {
                                statusReceived = await new Promise(resolve => {
                                    let settled = false;
                                    let timer;
                                    resolveStatus = value => {
                                        if (settled) return;
                                        settled = true;
                                        clearTimeout(timer);
                                        resolve(value);
                                    };
                                    timer = setTimeout(() => resolveStatus(false), 8000);
                                    if (seenStatusIds.has(messageId)) resolveStatus(true);
                                });
                            }
                        } finally {
                            socket.ev.off('messages.update', onStatusUpdate);
                            resolveStatus = null;
                        }
                        if (!statusReceived) console.warn(`[QR:${session.id}] No message-status event arrived within 8 seconds; relay acceptance does not confirm phone display.`);
                        await finishSession(
                            session,
                            'complete',
                            statusReceived
                                ? 'WhatsApp returned a delivery status update for the credentials.'
                                : 'WhatsApp accepted the credentials and setup message; phone display is unconfirmed.'
                        );
                    } catch (error) {
                        console.error('[QR] Session delivery failed:', error.message || error);
                        await finishSession(session, 'error', 'Could not deliver the session to WhatsApp. Please try again.');
                    }
                })();
            }

            if (connection === 'close' && !session.finished) {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const message = lastDisconnect?.error?.message || 'Connection closed.';
                session.socket = null;
                closeSocket(socket);
                if (Number(statusCode) === 401) {
                    void finishSession(session, 'error', 'WhatsApp rejected this pairing session. Start again with a new QR code.');
                } else if (session.paired) {
                    void finishSession(session, 'error', 'The connection closed before the session could be delivered.');
                } else {
                    const restartRequired = Number(statusCode) === 515;
                    console.warn(`[QR] ${restartRequired ? 'Restart requested' : 'Connection closed'} before pairing:`, statusCode || 'no status code', message);
                    void Promise.allSettled([...session.pendingCredentialWrites]).then(() => {
                        scheduleReconnect(session, 'Could not establish a stable connection.');
                    });
                }
            }
        });
    } catch (error) {
        console.error('[QR] Socket startup failed:', error.message || error);
        session.socket = null;
        scheduleReconnect(session, 'Could not start the WhatsApp connection.');
    }
}

router.get('/latest/:id', (req, res) => {
    const session = qrSessions.get(req.params.id);
    if (!session) return res.status(404).json({ status: 'error', error: 'QR session expired.' });
    res.set('Cache-Control', 'no-store');
    res.json({ status: session.status, qr: session.qr, message: session.message, error: session.status === 'error' ? session.message : undefined });
});

router.post('/:id/cancel', (req, res) => {
    const session = qrSessions.get(req.params.id);
    if (session && !session.finished) void finishSession(session, 'error', 'QR pairing cancelled.');
    res.sendStatus(204);
});

router.delete('/:id', (req, res) => {
    const session = qrSessions.get(req.params.id);
    if (session && !session.finished) void finishSession(session, 'error', 'QR pairing cancelled.');
    res.sendStatus(204);
});
router.get('/', (req, res) => res.redirect('/'));

router.post('/', (req, res) => {
    const activeCount = [...qrSessions.values()].filter(session => !session.finished).length;
    if (activeCount >= MAX_ACTIVE_QR_SESSIONS) {
        return res.status(429).send('QR pairing is busy. Try again shortly.');
    }

    const id = EliteProTechId();
    const session = {
        id,
        authDir: path.join(sessionDir, id),
        socket: null,
        qr: null,
        status: 'connecting',
        message: '',
        reconnects: 0,
        reconnectTimer: null,
        pendingCredentialWrites: new Set(),
        finished: false,
        paired: false,
        processing: false
    };
    qrSessions.set(id, session);
    session.timeout = setTimeout(() => {
        void finishSession(session, 'error', 'QR session expired. Refresh to request a new code.');
    }, SESSION_TIMEOUT_MS);
    session.timeout.unref?.();

    res.set('Cache-Control', 'no-store');
    res.status(201).json({ id, status: 'connecting', message: 'Preparing a fresh QR code…' });
    void connectSession(session);
});

module.exports = router;
