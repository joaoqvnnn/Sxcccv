const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    proto,
    generateWAMessageFromContent,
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
const {
    registerAdminPanel3,
    notifyPurchaseInGroup,
    notifyStockInChannel,
    checkAntiflood,
    startCampaignLoop
} = require('./admin_panel_3');
const {
    registerAdminPanel4,
    ensureP4State,
    verifyAllDestinations,
    markNewsletterDestinationsManualVerified,
    attributeIncomingCode,
    trackDeepLinkPurchase,
    createSubscriptionForPurchase,
    checkLowStock,
    sendCarouselReal,
    startAutoBackup
} = require('./admin_panel_4');

const waFlow1 = require('./whatsapp_flow_1');
const waFlow2 = require('./whatsapp_flow_2');
const waFlow3 = require('./whatsapp_flow_3');

// ---- CONFIGURAÇÕES ----
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.AUTH_DIR || 'auth_info_baileys';

// ---- ESTADO GLOBAL ----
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

// ---- UTILITÁRIOS ----
function cleanNumber(raw) {
    return String(raw || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function jidOf(input) {
    const s = String(input || '');
    if (s.includes('@')) return s;
    return s.replace(/\D/g, '') + '@s.whatsapp.net';
}

function getBizNode() {
    return {
        tag: 'biz',
        attrs: {},
        content: [{
            tag: 'interactive',
            attrs: { type: 'native_flow', v: '1' },
            content: [{ tag: 'native_flow', attrs: { name: 'mixed', v: '9' } }]
        }]
    };
}

function buildInteractive({ body, footer = '', title = '', buttons = [] }) {
    const nativeButtons = buttons.map(b => {
        if (b.type === 'url' || b.type === 'cta_url') {
            return {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                    display_text: b.text,
                    url: b.url || b.value,
                    merchant_url: b.url || b.value
                })
            };
        }
        return {
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({
                display_text: b.text,
                id: b.id || b.value
            })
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
    await sock.relayMessage(jid, msg.message, {
        messageId: msg.key.id,
        additionalNodes: [getBizNode()]
    });
    return { key: { remoteJid: jid, id: msg.key.id, fromMe: true } };
}

function extractButtonId(msg) {
    let m = msg.message;
    if (!m) return null;
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;

    if (m.buttonsResponseMessage?.selectedButtonId) return m.buttonsResponseMessage.selectedButtonId;
    if (m.templateButtonReplyMessage?.selectedId) return m.templateButtonReplyMessage.selectedId;
    if (m.listResponseMessage?.singleSelectReply?.selectedRowId) return m.listResponseMessage.singleSelectReply.selectedRowId;
    if (m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
        try {
            const p = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
            return p.id || p.selected_id || p.buttonId || null;
        } catch (e) {}
    }
    return null;
}

// ---- VERIFICAÇÃO DE MEMBRO EM GRUPO ----
function participantIds(p) {
    const set = new Set();
    if (!p) return set;
    if (typeof p === 'string') {
        const s = p.toLowerCase();
        set.add(s);
        const n = cleanNumber(s);
        if (n) set.add(n);
        return set;
    }
    [p.id, p.phoneNumber, p.jid, p.lid].filter(Boolean).forEach(raw => {
        const s = String(raw).toLowerCase();
        set.add(s);
        const n = cleanNumber(s);
        if (n) set.add(n);
    });
    return set;
}

async function isNumberInGroup(groupJid, number, force = false) {
    if (!groupJid || !groupJid.endsWith('@g.us')) return false;
    const cached = metadataCache[groupJid];
    let participants = null;
    if (!force && cached && Date.now() - cached.timestamp < 3000) {
        participants = cached.participants;
    } else {
        try {
            const meta = await sock.groupMetadata(groupJid);
            participants = meta?.participants || [];
            metadataCache[groupJid] = { timestamp: Date.now(), participants };
        } catch (e) {
            participants = cached?.participants || [];
        }
    }
    const target = cleanNumber(number);
    return (participants || []).some(p => {
        const ids = participantIds(p);
        for (const id of ids) if (cleanNumber(id) === target) return true;
        return false;
    });
}

// ---- WABRIDGE ----
const waBridge = {
    getStatus: () => ({ connected: isConnected, id: sock?.user?.id || null }),
    sendText: async (target, text) => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        return sock.sendMessage(jidOf(target), { text });
    },
    sendImage: async (target, image, caption) => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        const img = Buffer.isBuffer(image) ? image : { url: image };
        return sock.sendMessage(jidOf(target), { image: img, caption });
    },
    sendDocument: async (target, buffer, filename, mimetype = 'application/pdf', caption = '') => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        return sock.sendMessage(jidOf(target), {
            document: buffer,
            fileName: filename,
            mimetype,
            caption
        });
    },
    sendInteractive: async (target, opts) => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        return sendWaInteractive(jidOf(target), opts);
    },
    sendCarousel: async (target, carousel) => {
        await sendCarouselReal(waBridge, target, carousel);
    },
    requestPair: async (phone) => {
        const now = Date.now();
        if (now - lastPairingAttempt < PAIRING_COOLDOWN_MS) {
            const rem = Math.ceil((PAIRING_COOLDOWN_MS - (now - lastPairingAttempt)) / 60000);
            await bot.telegram.sendMessage(ADMIN_CHAT_ID, '⏳ Aguarde ' + rem + ' min antes de tentar parear novamente.');
            return;
        }
        lastPairingAttempt = now;
        await closeSocket();
        clearAuthDir();
        pendingPairNumber = String(phone).replace(/\D/g, '');
        await connectWhatsApp(pendingPairNumber);
    },
    restart: async () => {
        await closeSocket();
        await connectWhatsApp(null);
    }
};

// ---- REGISTRA PAINÉIS ADMIN ----
registerAdminPanel1(bot, waBridge);
registerAdminPanel2(bot, waBridge);
registerAdminPanel3(bot, waBridge);
registerAdminPanel4(bot, waBridge);

// ---- INICIALIZA OS FLUXOS DO CLIENTE ----
waFlow1.initFlow1({
    db,
    pixService,
    waBridge,
    ensureP4State,
    verifyAllDestinations,
    markNewsletterDestinationsManualVerified,
    checkAntiflood,
    normalizeMessageContent,
    getSock: () => sock,
    isNumberInGroup,
    handleCatalogButton: (btnId, jid, user, msg) => waFlow2.handleCatalogButton(btnId, jid, user, msg),
    handleAccountButton: (btnId, jid, user, msg) => waFlow3.handleAccountButton(btnId, jid, user, msg)
});

waFlow2.initFlow2({
    db,
    waBridge,
    ensureP4State,
    normalizeMessageContent,
    trackDeepLinkPurchase,
    createSubscriptionForPurchase,
    notifyPurchaseInGroup
});

waFlow3.initFlow3({
    db,
    waBridge,
    normalizeMessageContent,
    waFlow1,
    ensureP4State
});

// ---- DETECÇÃO DE COMANDO DE TESTE (ENVIADO PELO PRÓPRIO NÚMERO) ----
function isTestCommandText(text) {
    if (!text) return false;
    const t = text.trim().toLowerCase();

    if (['oi', 'olá', 'ola', 'menu', 'start'].includes(t)) return true;

    // Comandos com barra usados no fluxo do cliente
    return /^\/(menu|start|pix|cat|p|ver|comprar|confirmar|cancelar|cred|credenciais|ativar|conta|minhaconta|compras|pdf|bonus|assoc|associados|ref|link|converter|confirmar_conv|cancelar_conv|suporte|ajuda|help|teste)\b/i.test(t);
}

// ---- HANDLER PRINCIPAL DO WHATSAPP ----
async function handleIncomingMessage(msg) {
    let jid = msg.key.remoteJid;
    if (!jid || jid === 'status@broadcast') return;

    const content = normalizeMessageContent(msg.message);
    if (!content) return;

    const isGroup = jid.endsWith('@g.us');
    const fromMe = !!msg.key.fromMe;

    const text = (content.conversation || content.extendedTextMessage?.text || '').trim();
    const btnId = extractButtonId(msg);

    // Descobre o número do remetente
    let number =
        cleanNumber(msg.key.senderPn) ||
        cleanNumber(msg.key.remoteJidAlt) ||
        cleanNumber(msg.key.participant);

    if (!number && isGroup) number = cleanNumber(msg.key.participant);
    if (!number) number = cleanNumber(jid);
    if (!number && fromMe) number = cleanNumber(sock?.user?.id);
    if (!number) return;

    // ---- REGRA DE FILTRO PARA MODO DE TESTE PELO PRÓPRIO NÚMERO ----
    // - Mensagens recebidas de clientes em grupo são ignoradas.
    // - Mensagens do próprio bot só são processadas se forem um comando de teste
    //   (ex.: /menu, menu, oi, /pix 8, /conta, ...) ou clique em botão.
    if (isGroup && !fromMe) return;

    if (fromMe) {
        const isTest = isTestCommandText(text);
        const isOwnButtonClick = !!btnId;
        if (!isTest && !isOwnButtonClick) return; // evita loop com mensagens automáticas do bot
    }

    const user = db.getOrCreateUser(number, msg.pushName || '');
    user.name = user.name || msg.pushName || ('Cliente ' + number.slice(-4));

    // Atribuição de deep link / código de indicação
    let attributed = null;
    if (text && !btnId) {
        try { attributed = attributeIncomingCode(user, text); } catch (e) {}
    }

    // Se veio um comando de deep link ("start promo_x", "ref_123", etc.) sem botão,
    // trata como entrada para mostrar menu/bloqueio.
    let effectiveBtn = btnId;
    if (!effectiveBtn && attributed && text) {
        const tLower = text.toLowerCase().trim();
        if (/^(?:start|ref|promo|buy|camp|link)[_\s-]?[a-z0-9_-]{2,}$/i.test(tLower)) {
            effectiveBtn = 'main_menu';
        }
    }

    // 1) Bloqueio / Menu Principal / PIX
    try {
        const handled1 = await waFlow1.handleFlow1Message(msg, user, effectiveBtn);
        if (handled1) return;
    } catch (e) { console.error('[FLOW1-ERR]', e.message); }

    // 2) Catálogo / Produtos / Compra / Credenciais / Ativação
    try {
        const handled2 = await waFlow2.handleFlow2Message(msg, user, effectiveBtn);
        if (handled2) return;
    } catch (e) { console.error('[FLOW2-ERR]', e.message); }

    // 3) Conta / PDF / Bônus / Associados / Suporte
    try {
        const handled3 = await waFlow3.handleFlow3Message(msg, user, effectiveBtn);
        if (handled3) return;
    } catch (e) { console.error('[FLOW3-ERR]', e.message); }
}

// ---- CONEXÃO WHATSAPP ----
function clearAuthDir() {
    try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {}
}

async function closeSocket() {
    connGeneration++;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (sock) {
        try { sock.ev.removeAllListeners(); sock.end(undefined); } catch (e) {}
        sock = null;
    }
    isConnected = false;
    pairingCodeRequested = false;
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
                if (!msg.message) continue;
                try { await handleIncomingMessage(msg); }
                catch (e) { console.error('[MSG-ERR]', e.message); }
            }
        });

        // ---- EVENTO DE ENTRADA/SAÍDA EM GRUPO ----
        sock.ev.on('group-participants.update', async (update) => {
            const { id: groupJid, participants, action } = update;
            delete metadataCache[groupJid];

            for (const p of participants || []) {
                const ids = participantIds(p);
                let num = '';
                for (const id of ids) {
                    const n = cleanNumber(id);
                    if (n && n.length >= 10) { num = n; break; }
                }
                if (!num) continue;

                const targetJid = num + '@s.whatsapp.net';
                const user = db.getOrCreateUser(num);

                if (action === 'add') {
                    const st = ensureP4State(db.getState());
                    let ok = true;
                    if (Array.isArray(st.destinations) && st.destinations.some(d => d.required !== false)) {
                        const r = await verifyAllDestinations(sock, num);
                        ok = r.ok;
                    } else if (st.settings.groupJid || st.settings.channelJid) {
                        const gOk = st.settings.groupJid ? await isNumberInGroup(st.settings.groupJid, num, true) : true;
                        const cOk = (st.settings.channelJid && st.settings.channelJid.endsWith('@g.us'))
                            ? await isNumberInGroup(st.settings.channelJid, num, true)
                            : true;
                        ok = gOk && cOk;
                    }
                    if (ok) {
                        try { await waFlow1.sendUnlockedAndWelcome(targetJid, user); } catch (e) {}
                    }
                }

                if (action === 'remove') {
                    try { waFlow1.unmarkVerified(num); } catch (e) {}
                    try { await waFlow1.sendLockMessage(targetJid, user); } catch (e) {}
                }
            }
        });

        // ---- CONEXÃO ----
        sock.ev.on('connection.update', async (update) => {
            if (myGen !== connGeneration) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr && !pairingCodeRequested && !sock.authState.creds.registered && pendingPairNumber) {
                pairingCodeRequested = true;
                try {
                    const code = await sock.requestPairingCode(pendingPairNumber);
                    await bot.telegram.sendMessage(
                        ADMIN_CHAT_ID,
                        '🔑 *Código de Pareamento:* `' + code + '`\n\nDigite no WhatsApp em *Aparelhos Conectados > Conectar com número de telefone*',
                        { parse_mode: 'Markdown' }
                    );
                } catch (err) {
                    pairingCodeRequested = false;
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, '❌ Erro ao gerar código: ' + err.message);
                }
            }

            if (connection === 'open') {
                isConnected = true;
                pairingCodeRequested = false;
                pendingPairNumber = null;
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, '✅ WhatsApp conectado!\nID: ' + (sock.user?.id || ''));
            }

            if (connection === 'close') {
                isConnected = false;
                const code = lastDisconnect?.error?.output?.statusCode;
                if (code === DisconnectReason.restartRequired || code === 515) {
                    reconnectTimer = setTimeout(() => { if (myGen === connGeneration) connectWhatsApp(null); }, 1500);
                } else if ([DisconnectReason.loggedOut, 401, 403].includes(code)) {
                    clearAuthDir();
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, '⚠️ Sessão encerrada. Pareie novamente no painel.');
                } else {
                    reconnectTimer = setTimeout(() => { if (myGen === connGeneration) connectWhatsApp(pendingPairNumber); }, 6000);
                }
            }
        });
    } catch (err) {
        console.error('Erro connectWhatsApp:', err);
        await bot.telegram.sendMessage(ADMIN_CHAT_ID, '❌ Erro na conexão: ' + err.message);
    }
}

// ---- MONITOR DE ESTOQUE (NOTIFICA CANAL) ----
function startStockMonitor() {
    setInterval(async () => {
        if (!isConnected || !sock) return;
        const st = ensureP4State(db.getState());
        for (const p of st.products || []) {
            const count = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
            const prev = knownStock[p.id];
            if (prev !== undefined && count > prev) {
                try { await notifyStockInChannel(waBridge, p, count); } catch (e) {}
            }
            knownStock[p.id] = count;
        }
    }, 15000);
}

// ---- EXPRESS + WEBHOOK ----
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
            if (String(provided || '') !== String(secret)) {
                return res.status(401).json({ error: 'invalid secret' });
            }
        }
        const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.body?.id;
        if (paymentId && st.settings.pixToken) {
            const p = (st.payments || []).find(x => String(x.id) === String(paymentId));
            if (p && p.real) {
                const r = await axios.get('https://api.mercadopago.com/v1/payments/' + paymentId, {
                    headers: { Authorization: 'Bearer ' + st.settings.pixToken },
                    timeout: 10000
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

app.listen(PORT, () => console.log('Servidor na porta ' + PORT));

// ---- INICIALIZAÇÃO ----
(async () => {
    await db.initDB();
    await bot.launch();
    console.log('Bot Telegram + Painéis 1, 2, 3 e 4 iniciados.');

    pixService.startPixLoop(waBridge.sendText, bot.telegram);
    startCampaignLoop(waBridge);
    startStockMonitor();
    startAutoBackup(bot);

    setInterval(async () => {
        if (!isConnected) return;
        try { await checkLowStock(waBridge, bot); } catch (e) {}
    }, 10 * 60 * 1000);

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
