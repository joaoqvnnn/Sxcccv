const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    normalizeMessageContent
} = require('@whiskeysockets/baileys');

const { Telegraf } = require('telegraf');
const pino = require('pino');
const express = require('express');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const db = require('./db');
const pixService = require('./pix_service');
const { registerAdminPanel1 } = require('./admin_panel_1');
const { registerAdminPanel2 } = require('./admin_panel_2');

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
    sendText: async (jidOrNumber, text) => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        const jid = String(jidOrNumber).includes('@') ? jidOrNumber : `${String(jidOrNumber).replace(/\D/g, '')}@s.whatsapp.net`;
        return sock.sendMessage(jid, { text });
    }
};

registerAdminPanel1(bot, waBridge);
registerAdminPanel2(bot, waBridge);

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
            const text = (content?.conversation || content?.extendedTextMessage?.text || '').trim();
            const lower = text.toLowerCase();

            const number = String(msg.key.senderPn || jid).split('@')[0].split(':')[0].replace(/\D/g, '');
            const u = db.getOrCreateUser(number);
            const st = pixService.ensurePixState(db.getState());

            if (['oi', 'menu', '/start', 'start'].includes(lower)) {
                const welcome = (st.messages.welcome || 'Bem-vindo {store}')
                    .replace(/{store}/g, st.settings.storeName)
                    .replace(/{number}/g, u.number)
                    .replace(/{balance}/g, db.fmtMoney(u.balance));
                await sock.sendMessage(jid, { text: welcome });
                continue;
            }

            const pixMatch = lower.match(/^\/?pix\s+([\d.,]+)$/i);
            if (pixMatch) {
                const amount = parseFloat(pixMatch[1].replace(',', '.'));
                const min = Number(st.settings.pixMin || 5);
                const max = Number(st.settings.pixMax || 500);
                if (isNaN(amount) || amount < min) {
                    await sock.sendMessage(jid, { text: `⚠️ Valor abaixo do mínimo permitido: R$ ${db.fmtMoney(min)}.` });
                    continue;
                }
                if (amount > max) {
                    await sock.sendMessage(jid, { text: `⚠️ Valor acima do máximo permitido: R$ ${db.fmtMoney(max)}.` });
                    continue;
                }
                const res = await pixService.createPixCharge(u, amount);
                if (res.pendingExists) {
                    const p = res.payment;
                    await sock.sendMessage(jid, {
                        text: `⚠️ *PAGAMENTO PENDENTE!*\n\nVocê já possui um pagamento em aberto.\n🆔 ID: ${p.id}\n💰 Valor: R$ ${db.fmtMoney(p.amount)}\n\n\`${p.qrCode}\``,
                        parse_mode: 'Markdown'
                    });
                    continue;
                }
                const p = res.payment;
                const details = (st.messages.pixDetails || 'PIX R$ {amount} - ID {txid}')
                    .replace(/{txid}/g, p.id)
                    .replace(/{amount}/g, db.fmtMoney(p.amount))
                    .replace(/{expiry}/g, pixService.formatExpiry(p.expiresAt))
                    .replace(/{expire}/g, String(st.settings.pixExpireMinutes || 30));

                const qrBuf = await pixService.generateQrBuffer(p.qrCode);
                await sock.sendMessage(jid, { image: qrBuf, caption: details }, { parse_mode: 'Markdown' });
                await sock.sendMessage(jid, { text: `🔑 Código PIX Copia e Cola:\n\n\`${p.qrCode}\`` });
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

app.post('/webhook/mercadopago', async (req, res) => {
    try {
        const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.body?.id;
        if (paymentId) {
            const st = pixService.ensurePixState(db.getState());
            const p = st.payments.find(x => String(x.id) === String(paymentId));
            if (p && p.real && st.settings.pixToken) {
                const r = await axios.get(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
                    headers: { Authorization: `Bearer ${st.settings.pixToken}` }
                });
                if (r.data?.status === 'approved') {
                    await pixService.approvePayment(paymentId, waBridge.sendText, bot.telegram);
                }
            }
        }
        res.sendStatus(200);
    } catch (e) {
        res.sendStatus(200);
    }
});

app.listen(PORT, () => console.log(`Servidor na porta ${PORT}`));

(async () => {
    await db.initDB();
    await bot.launch();
    console.log('Bot Telegram Admin 1 + Admin 2 iniciados.');
    pixService.startPixLoop(waBridge.sendText, bot.telegram);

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
