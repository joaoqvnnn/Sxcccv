const {
    default: makeWASocket, useMultiFileAuthState, DisconnectReason,
    Browsers, fetchLatestBaileysVersion, proto,
    generateWAMessageFromContent, normalizeMessageContent
} = require('@whiskeysockets/baileys');

const { Telegraf } = require('telegraf');
const pino = require('pino');
const express = require('express');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const db = require('./db');
const pixService = require('./pix_service');
const { registerAdminPanel1, isAdmin } = require('./admin_panel_1');
const { registerAdminPanel2 } = require('./admin_panel_2');
const {
    registerAdminPanel3, notifyStockInChannel, checkAntiflood, startCampaignLoop
} = require('./admin_panel_3');
const {
    registerAdminPanel4, ensureP4State, verifyAllDestinations,
    markNewsletterDestinationsManualVerified, attributeIncomingCode,
    trackDeepLinkPurchase, createSubscriptionForPurchase, checkLowStock,
    sendCarouselReal, startAutoBackup
} = require('./admin_panel_4');

const memberFlow = require('./member_flow');
const { startExpirationMonitor } = require('./member_services');

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.AUTH_DIR || 'auth_info_baileys';

let sock = null;
let isConnected = false;
let connGeneration = 0;
let pendingPairNumber = null;
let pairingCodeRequested = false;
let reconnectTimer = null;
let lastPairingAttempt = 0;
const PAIRING_COOLDOWN_MS = 10 * 60 * 1000;
let metadataCache = {};
const knownStock = {};

const bot = new Telegraf(TELEGRAM_BOT_TOKEN, { handlerTimeout: 15000 });
bot.catch((err, ctx) => console.error('[TG-ERR]', err?.message || err));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e?.message || e));
process.on('unhandledRejection', (r) => console.error('[unhandledRejection]', r?.message || r));

function cleanNumber(raw) { return String(raw || '').split('@')[0].split(':')[0].replace(/\D/g, ''); }
function jidOf(input) { const s = String(input || ''); return s.includes('@') ? s : s.replace(/\D/g, '') + '@s.whatsapp.net'; }

// Desembrulha TODOS os envelopes possíveis (deviceSentMessage, ephemeral, viewOnce, etc.)
function unwrapMessage(m) {
    let msg = m;
    let guard = 0;
    while (msg && guard < 12) {
        guard++;
        if (msg.deviceSentMessage?.message) { msg = msg.deviceSentMessage.message; continue; }
        if (msg.ephemeralMessage?.message) { msg = msg.ephemeralMessage.message; continue; }
        if (msg.viewOnceMessage?.message) { msg = msg.viewOnceMessage.message; continue; }
        if (msg.viewOnceMessageV2?.message) { msg = msg.viewOnceMessageV2.message; continue; }
        if (msg.viewOnceMessageV2Extension?.message) { msg = msg.viewOnceMessageV2Extension.message; continue; }
        if (msg.documentWithCaptionMessage?.message) { msg = msg.documentWithCaptionMessage.message; continue; }
        if (msg.editedMessage?.message) { msg = msg.editedMessage.message; continue; }
        break;
    }
    return msg;
}

function getBizNode() {
    return {
        tag: 'biz', attrs: {},
        content: [{
            tag: 'interactive', attrs: { type: 'native_flow', v: '1' },
            content: [{ tag: 'native_flow', attrs: { name: 'mixed', v: '9' } }]
        }]
    };
}

function buildInteractive({ body, footer = '', title = '', buttons = [] }) {
    const nativeButtons = buttons.map(b => {
        if (b.type === 'url' || b.type === 'cta_url') {
            return {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({ display_text: b.text, url: b.url || b.value, merchant_url: b.url || b.value })
            };
        }
        if (b.type === 'copy' || b.type === 'cta_copy') {
            return {
                name: 'cta_copy',
                buttonParamsJson: JSON.stringify({ display_text: b.text, copy_code: b.copyCode || b.value || '' })
            };
        }
        return {
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({ display_text: b.text, id: b.id || b.value })
        };
    });

    const msg = proto.Message.InteractiveMessage.create({
        body: { text: body },
        footer: { text: footer || '' },
        nativeFlowMessage: { buttons: nativeButtons, messageParamsJson: '' }
    });
    if (title) msg.header = { title, hasMediaAttachment: false };
    return msg;
}

async function sendWaInteractive(jid, opts) {
    if (!sock || !isConnected) return null;
    const interactiveMessage = buildInteractive(opts);
    const msg = generateWAMessageFromContent(jid, { interactiveMessage }, { userJid: sock.user.id });
    if (msg.message?.interactiveMessage) msg.message.interactiveMessage.messageVersion = 1;
    await sock.relayMessage(jid, msg.message, { messageId: msg.key.id, additionalNodes: [getBizNode()] });
    return { key: { remoteJid: jid, id: msg.key.id, fromMe: true } };
}

// Extrai ID do botão em TODOS os formatos possíveis
function extractButtonId(msg) {
    const m = unwrapMessage(msg.message);
    if (!m) return null;

    if (m.buttonsResponseMessage?.selectedButtonId) return m.buttonsResponseMessage.selectedButtonId;
    if (m.templateButtonReplyMessage?.selectedId) return m.templateButtonReplyMessage.selectedId;
    if (m.listResponseMessage?.singleSelectReply?.selectedRowId) return m.listResponseMessage.singleSelectReply.selectedRowId;

    if (m.interactiveResponseMessage) {
        const ir = m.interactiveResponseMessage;
        if (ir.body?.text) {
            // Alguns clientes mandam o id dentro de body.text
            const bt = String(ir.body.text).trim();
            if (bt && /^[a-zA-Z0-9_\-:.]+$/.test(bt)) return bt;
        }
        const pj = ir.nativeFlowResponseMessage?.paramsJson;
        if (pj) {
            try {
                const p = JSON.parse(pj);
                const id = p.id || p.selected_id || p.buttonId || p.button_id || p.selectedId || p.value;
                if (id) return String(id);
            } catch (e) {}
        }
    }

    // Fallback: quickReplyMessage
    if (m.quickReplyMessage?.text) return String(m.quickReplyMessage.text);

    return null;
}

function participantIds(p) {
    const set = new Set(); if (!p) return set;
    if (typeof p === 'string') { const s = p.toLowerCase(); set.add(s); const n = cleanNumber(s); if (n) set.add(n); return set; }
    [p.id, p.phoneNumber, p.jid, p.lid].filter(Boolean).forEach(raw => {
        const s = String(raw).toLowerCase(); set.add(s); const n = cleanNumber(s); if (n) set.add(n);
    });
    return set;
}

async function isNumberInGroup(groupJid, number, force = false) {
    if (!groupJid || !groupJid.endsWith('@g.us')) return false;
    const cached = metadataCache[groupJid];
    let participants = null;
    if (!force && cached && Date.now() - cached.timestamp < 3000) participants = cached.participants;
    else {
        try {
            const meta = await sock.groupMetadata(groupJid);
            participants = meta?.participants || [];
            metadataCache[groupJid] = { timestamp: Date.now(), participants };
        } catch (e) { participants = cached?.participants || []; }
    }
    const target = cleanNumber(number);
    return (participants || []).some(p => {
        const ids = participantIds(p);
        for (const id of ids) if (cleanNumber(id) === target) return true;
        return false;
    });
}

const waBridge = {
    getStatus: () => ({ connected: isConnected, id: sock?.user?.id || null }),
    sendText: async (target, text) => { if (!sock || !isConnected) throw new Error('WA desconectado'); return sock.sendMessage(jidOf(target), { text }); },
    sendImage: async (target, image, caption) => { if (!sock || !isConnected) throw new Error('WA desconectado'); const img = Buffer.isBuffer(image) ? image : { url: image }; return sock.sendMessage(jidOf(target), { image: img, caption }); },
    sendDocument: async (target, buffer, filename, mimetype = 'application/pdf', caption = '') => { if (!sock || !isConnected) throw new Error('WA desconectado'); return sock.sendMessage(jidOf(target), { document: buffer, fileName: filename, mimetype, caption }); },
    sendInteractive: async (target, opts) => { if (!sock || !isConnected) throw new Error('WA desconectado'); return sendWaInteractive(jidOf(target), opts); },
    sendList: async (target, listObj) => { if (!sock || !isConnected) throw new Error('WA desconectado'); return sock.sendMessage(jidOf(target), { list: listObj }); },
    sendCarousel: async (target, carousel) => { await sendCarouselReal(waBridge, target, carousel); },
    requestPair: async (phone) => {
        const now = Date.now();
        if (now - lastPairingAttempt < PAIRING_COOLDOWN_MS) {
            const rem = Math.ceil((PAIRING_COOLDOWN_MS - (now - lastPairingAttempt)) / 60000);
            await bot.telegram.sendMessage(ADMIN_CHAT_ID, '⏳ Aguarde ' + rem + ' min.');
            return;
        }
        lastPairingAttempt = now;
        await closeSocket(); clearAuthDir();
        pendingPairNumber = String(phone).replace(/\D/g, '');
        await connectWhatsApp(pendingPairNumber);
    },
    restart: async () => { await closeSocket(); await connectWhatsApp(null); }
};

registerAdminPanel1(bot, waBridge);
registerAdminPanel2(bot, waBridge);
registerAdminPanel3(bot, waBridge);
registerAdminPanel4(bot, waBridge);

bot.command('setpdf', async (ctx) => {
    if (!isAdmin(ctx)) return;
    const args = ctx.message.text.replace(/^\/setpdf\s*/i, '').split('|').map(s => s.trim());
    if (args.length < 2) return ctx.reply('Use: /setpdf NomeDaLoja | #25D366');
    const st = ensureP4State(db.getState());
    st.settings.pdfConfig = { storeName: args[0], accentColor: args[1], color: args[2] || '#000000' };
    db.save();
    await ctx.reply('✅ PDF configurado!');
});

bot.command('setsmtp', async (ctx) => {
    if (!isAdmin(ctx)) return;
    const args = ctx.message.text.replace(/^\/setsmtp\s*/i, '').split('|').map(s => s.trim());
    if (args.length < 4) return ctx.reply('Use: /setsmtp host | porta | usuario | senha');
    const st = ensureP4State(db.getState());
    st.settings.smtpHost = args[0]; st.settings.smtpPort = Number(args[1]);
    st.settings.smtpUser = args[2]; st.settings.smtpPass = args[3];
    db.save();
    await ctx.reply('✅ SMTP configurado!');
});

bot.command('setterms', async (ctx) => {
    if (!isAdmin(ctx)) return;
    const url = ctx.message.text.replace(/^\/setterms\s*/i, '').trim();
    const st = ensureP4State(db.getState());
    st.settings.termsLink = url; db.save();
    await ctx.reply('✅ Termos: ' + url);
});

bot.command('resetuser', async (ctx) => {
    if (!isAdmin(ctx)) return;
    const num = ctx.message.text.replace(/^\/resetuser\s*/i, '').replace(/\D/g, '');
    if (!num) return ctx.reply('Use: /resetuser 5544999999999');
    const u = db.getOrCreateUser(num);
    u.emailVerified = false; delete u.email; delete u.passwordHash;
    db.save();
    await ctx.reply('✅ Usuário resetado. Próximo clique em Ver credenciais vai pedir cadastro.');
});

memberFlow.initMemberFlow({
    db, pixService, waBridge,
    ensureP4State, verifyAllDestinations, markNewsletterDestinationsManualVerified,
    checkAntiflood, normalizeMessageContent,
    getSock: () => sock,
    notifyPurchaseInGroup: async () => {}
});

function isTestCommand(text) {
    if (!text) return false;
    const t = text.trim().toLowerCase();
    if (['oi', 'olá', 'ola', 'menu', 'start', '/start', '/menu', '/conta', '/compras', '/bonus', '/assoc', '/suporte'].includes(t)) return true;
    return /^\/(pix|cat|p|ver|comprar|confirmar|cancelar|cred|ativar|bonus|ref|converter|suporte)\b/i.test(t);
}

async function handleIncomingMessage(msg) {
    const jid = msg.key.remoteJid;
    if (!jid || jid === 'status@broadcast') return;

    const unwrapped = unwrapMessage(msg.message);
    if (!unwrapped) return;

    const content = normalizeMessageContent(unwrapped);
    if (!content) return;

    const isGroup = jid.endsWith('@g.us');
    const fromMe = !!msg.key.fromMe;

    const text = (content.conversation || content.extendedTextMessage?.text || '').trim();

    // Extrai ID do botão em TODOS os formatos
    let btnId = extractButtonId(msg);

    // Se veio clique via botão, tenta pegar id do contexto do clique
    if (!btnId && content.interactiveResponseMessage) {
        // Fallback: tentar ler body.text quando o cliente manda só o display_text
        const bt = content.interactiveResponseMessage?.body?.text;
        if (bt && String(bt).trim()) {
            btnId = null; // o resolveButtonFromText cuidará
        }
    }

    let number = cleanNumber(msg.key.senderPn) || cleanNumber(msg.key.remoteJidAlt) || cleanNumber(msg.key.participant);
    if (!number && isGroup) number = cleanNumber(msg.key.participant);
    if (!number) number = cleanNumber(jid);
    if (!number && fromMe) number = cleanNumber(sock?.user?.id);
    if (!number) return;

    const st = ensureP4State(db.getState());

    // LOG de diagnóstico
    if (btnId || content.interactiveResponseMessage || content.buttonsResponseMessage || content.quickReplyMessage) {
        console.log(`[CLICK] jid=${jid} fromMe=${fromMe} btnId=${btnId} text="${text.slice(0, 40)}"`);
    } else if (text && (isTestCommand(text) || !isGroup)) {
        console.log(`[TEXT] jid=${jid} fromMe=${fromMe} num=${number} text="${text.slice(0, 60)}"`);
    }

    // Resolve botão por texto (cobre cliques no próprio número e quick_reply citado)
    if (!btnId && text) {
        const resolved = memberFlow.resolveButtonFromText(text, st, number);
        if (resolved) {
            btnId = resolved;
            console.log(`[CLICK->RESOLVED] "${text.slice(0, 40)}" => ${btnId}`);
        }
    }

    // Filtros de teste pelo próprio número
    if (isGroup && !fromMe) return;
    if (fromMe) {
        const okTest = isTestCommand(text) || !!btnId;
        if (!okTest) return;
    }

    const user = db.getOrCreateUser(number, msg.pushName || '');
    if (text && !btnId) { try { attributeIncomingCode(user, text); } catch (e) {} }

    const normalizedMsg = { ...msg, message: unwrapped };

    try { await memberFlow.handleMemberMessage(normalizedMsg, user, btnId); }
    catch (e) { console.error('[MEMBER-ERR]', e.message); }
}

function clearAuthDir() { try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {} }

async function closeSocket() {
    connGeneration++;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (sock) { try { sock.ev.removeAllListeners(); sock.end(undefined); } catch (e) {} sock = null; }
    isConnected = false; pairingCodeRequested = false;
}

async function connectWhatsApp(phoneNumber = null) {
    const myGen = ++connGeneration;
    try {
        if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        let version;
        try { const v = await fetchLatestBaileysVersion(); version = v.version; }
        catch (e) { version = [2, 3000, 1023223821]; }
        if (myGen !== connGeneration) return;

        sock = makeWASocket({
            version, auth: state, logger: pino({ level: 'silent' }),
            browser: Browsers.ubuntu('Chrome'),
            connectTimeoutMs: 60000, keepAliveIntervalMs: 25000,
            defaultQueryTimeoutMs: 60000, syncFullHistory: false,
            markOnlineOnConnect: false
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify' && type !== 'append') return;
            for (const msg of messages) {
                if (!msg.message) continue;
                try { await handleIncomingMessage(msg); } catch (e) { console.error('[MSG-ERR]', e.message); }
            }
        });

        sock.ev.on('group-participants.update', async (update) => {
            const { id: groupJid, participants, action } = update;
            delete metadataCache[groupJid];
            for (const p of participants || []) {
                const ids = participantIds(p);
                let num = '';
                for (const id of ids) { const n = cleanNumber(id); if (n && n.length >= 10) { num = n; break; } }
                if (!num) continue;
                const targetJid = num + '@s.whatsapp.net';
                const user = db.getOrCreateUser(num);
                if (action === 'add') {
                    const r = await verifyAllDestinations(sock, num);
                    if (r.ok) { try { await memberFlow.sendUnlockedAndWelcome(targetJid, user); } catch (e) {} }
                }
                if (action === 'remove') {
                    try { await memberFlow.sendLockMessage(targetJid, user); } catch (e) {}
                }
            }
        });

        sock.ev.on('connection.update', async (update) => {
            if (myGen !== connGeneration) return;
            const { connection, lastDisconnect, qr } = update;
            if (qr && !pairingCodeRequested && !sock.authState.creds.registered && pendingPairNumber) {
                pairingCodeRequested = true;
                try {
                    const code = await sock.requestPairingCode(pendingPairNumber);
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, '🔑 *Código:* `' + code + '`', { parse_mode: 'Markdown' });
                } catch (err) {
                    pairingCodeRequested = false;
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, '❌ Erro: ' + err.message);
                }
            }
            if (connection === 'open') {
                isConnected = true; pairingCodeRequested = false; pendingPairNumber = null;
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, '✅ WhatsApp conectado!\nID: ' + (sock.user?.id || ''));
            }
            if (connection === 'close') {
                isConnected = false;
                const code = lastDisconnect?.error?.output?.statusCode;
                if (code === DisconnectReason.restartRequired || code === 515) {
                    reconnectTimer = setTimeout(() => { if (myGen === connGeneration) connectWhatsApp(null); }, 1500);
                } else if ([DisconnectReason.loggedOut, 401, 403].includes(code)) {
                    clearAuthDir();
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, '⚠️ Sessão encerrada.');
                } else {
                    reconnectTimer = setTimeout(() => { if (myGen === connGeneration) connectWhatsApp(pendingPairNumber); }, 6000);
                }
            }
        });
    } catch (err) { console.error('Erro connect:', err); }
}

function startStockMonitor() {
    setInterval(async () => {
        if (!isConnected || !sock) return;
        const st = ensureP4State(db.getState());
        for (const p of st.products || []) {
            const count = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
            const prev = knownStock[p.id];
            if (prev !== undefined && count > prev) {
                try { await memberFlow.sendStockToChannel(p, count); } catch (e) {}
            }
            knownStock[p.id] = count;
        }
    }, 15000);
}

const app = express();
app.use(express.json());
app.get('/', (req, res) => res.send('DOGUINHA STORE rodando. WhatsApp: ' + isConnected));
app.get('/health', (req, res) => res.status(200).send('OK'));

app.post('/webhook/mercadopago', async (req, res) => {
    try {
        const st = pixService.ensurePixState(db.getState());
        const secret = st.settings.webhookSecret || '';
        if (secret) {
            const provided = req.query.secret || req.body?.secret || req.headers['x-webhook-secret'];
            if (String(provided || '') !== String(secret)) return res.status(401).json({ error: 'invalid' });
        }
        const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.body?.id;
        if (paymentId && st.settings.pixToken) {
            const p = (st.payments || []).find(x => String(x.id) === String(paymentId));
            if (p && p.real) {
                const r = await axios.get('https://api.mercadopago.com/v1/payments/' + paymentId, {
                    headers: { Authorization: 'Bearer ' + st.settings.pixToken }, timeout: 10000
                });
                if (r.data?.status === 'approved') {
                    await pixService.approvePayment(paymentId, async (num, text) => {
                        const st2 = ensureP4State(db.getState());
                        const botNum = String(st2.settings.botWhatsAppNumber || '').replace(/\D/g, '');
                        if (botNum) {
                            const link = `https://wa.me/${botNum}?text=${encodeURIComponent('/pix')}`;
                            try {
                                await waBridge.sendInteractive(`${num}@s.whatsapp.net`, {
                                    body: text,
                                    buttons: [{ type: 'url', url: link, text: '💸 Adicionar mais saldo' }]
                                });
                                return;
                            } catch (e) {}
                        }
                        await waBridge.sendText(num, text);
                    }, bot.telegram);
                }
            }
        }
        res.sendStatus(200);
    } catch (e) { res.sendStatus(200); }
});

app.listen(PORT, () => console.log('Servidor na porta ' + PORT));

(async () => {
    await db.initDB();
    await bot.launch();
    console.log('Bot completo iniciado.');

    pixService.startPixLoop(waBridge.sendText, bot.telegram);
    startCampaignLoop(waBridge);
    startStockMonitor();
    startAutoBackup(bot);
    startExpirationMonitor(waBridge);

    const st = ensureP4State(db.getState());
    for (const p of st.products || []) {
        knownStock[p.id] = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
    }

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
