const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    normalizeMessageContent,
    proto,
    generateWAMessageFromContent
} = require('@whiskeysockets/baileys');

const { Telegraf } = require('telegraf');
const pino = require('pino');
const express = require('express');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { registerAdminPanel1 } = require('./admin_panel_1');

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.AUTH_DIR || 'auth_info_baileys';

let sock = null;
let isConnected = false;
let pairingCodeRequested = false;
let pendingPairNumber = null;
let reconnectTimer = null;

const bot = new Telegraf(TELEGRAM_BOT_TOKEN, { handlerTimeout: 15000 });

const waBridge = {
    getStatus: () => ({ connected: isConnected, id: sock?.user?.id || null }),
    sendText: async (jid, text) => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        return sock.sendMessage(jid, { text });
    }
};

registerAdminPanel1(bot, waBridge);

function clearAuthDir() {
    try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {}
}

async function connectWhatsApp(phoneNumber = null) {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try { const v = await fetchLatestBaileysVersion(); version = v.version; }
    catch (e) { version = [2, 3000, 1023223821]; }

    sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.ubuntu('Chrome'),
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
        defaultQueryTimeoutMs: 60000,
        syncFullHistory: false,
        markOnlineOnConnect: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' && type !== 'append') return;
        for (const msg of messages) {
            if (!msg.message || msg.key.fromMe) continue;
            const jid = msg.key.remoteJid;
            if (!jid || jid === 'status@broadcast' || jid.endsWith('@g.us')) continue;
            const content = normalizeMessageContent(msg.message);
            const text = (content?.conversation || content?.extendedTextMessage?.text || '').trim().toLowerCase();
            if (text === 'oi' || text === 'menu' || text === '/start') {
                const number = String(msg.key.senderPn || jid).split('@')[0].split(':')[0].replace(/\D/g, '');
                const u = db.getOrCreateUser(number);
                const st = db.getState();
                const welcome = st.messages.welcome
                    .replace(/{store}/g, st.settings.storeName)
                    .replace(/{number}/g, u.number)
                    .replace(/{balance}/g, db.fmtMoney(u.balance));
                await sock.sendMessage(jid, { text: welcome });
            }
        }
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr && !pairingCodeRequested && !sock.authState.creds.registered && pendingPairNumber) {
            pairingCodeRequested = true;
            try {
                const code = await sock.requestPairingCode(pendingPairNumber);
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, `🔑 *Código de Pareamento:* \`${code}\`\n\nDigite no WhatsApp em *Aparelhos Conectados > Conectar com número de telefone*`, { parse_mode: 'Markdown' });
            } catch (e) {
                pairingCodeRequested = false;
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro ao gerar código: ${e.message}`);
            }
        }
        if (connection === 'open') {
            isConnected = true;
            pairingCodeRequested = false;
            pendingPairNumber = null;
            await bot.telegram.sendMessage(ADMIN_CHAT_ID, `✅ WhatsApp conectado!\nID: ${sock.user?.id || ''}`);
        }
        if (connection === 'close') {
            isConnected = false;
            const code = lastDisconnect?.error?.output?.statusCode;
            if (code === DisconnectReason.restartRequired || code === 515) {
                reconnectTimer = setTimeout(() => connectWhatsApp(null), 1500);
            } else if ([DisconnectReason.loggedOut, 401, 403].includes(code)) {
                clearAuthDir();
            } else {
                reconnectTimer = setTimeout(() => connectWhatsApp(pendingPairNumber), 6000);
            }
        }
    });
}

const app = express();
app.use(express.json());
app.get('/', (req, res) => res.send(`DOGUINHA STORE rodando. WhatsApp: ${isConnected}`));
app.get('/health', (req, res) => res.status(200).send('OK'));
app.listen(PORT, () => console.log(`Servidor na porta ${PORT}`));

(async () => {
    await db.initDB();
    await bot.launch();
    console.log('Bot Telegram Admin 1 iniciado.');
    const credsFile = path.join(AUTH_DIR, 'creds.json');
    if (fs.existsSync(credsFile)) {
        try {
            const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
            if (creds.registered) await connectWhatsApp(null);
        } catch (e) {}
    }
})();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
