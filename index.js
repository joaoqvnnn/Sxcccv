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
const crypto = require('crypto');

// ---- CONFIGURAÇÕES ----
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const TEST_NUMBER = (process.env.TEST_NUMBER || '').replace(/\D/g, '');
const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.AUTH_DIR || 'auth_info_baileys';
const CONFIG_FILE = 'bot_config.json';

let lastPairingAttempt = 0;
const PAIRING_COOLDOWN_MS = 10 * 60 * 1000;
let listBusy = false;

let botConfig = {
    lockMessage:
        '🔒 *ACESSO RESTRITO*\n\nPara utilizar nosso serviço é obrigatório se inscrever no nosso *Canal* e no nosso *Grupo*.\n\n1️⃣ Entre no Canal\n2️⃣ Entre no Grupo\n\n⚡ A liberação é automática assim que você entrar nos dois!',
    lockFooter: '🔐 Verificação automática de acesso',
    channelButtonText: '📢 Entrar no Canal',
    groupButtonText: '👥 Entrar no Grupo',

    channelLink: 'https://whatsapp.com/channel/SEU_CANAL',
    channelJid: '',
    groupLink: 'https://chat.whatsapp.com/SEU_GRUPO',
    groupJid: '',

    welcomeText:
        '✨ *BEM-VINDO(A) À CENTRAL VIP* ✨\n\n👤 Olá, {number}\n💳 Saldo disponível: R$ {balance}\n\n━━━━━━━━━━━━━━━━\n🛒 Aqui você encontra streamings, apps e serviços com entrega imediata.\nEscolha uma opção abaixo para continuar:',
    welcomeFooter: '🚀 Atendimento automático 24h',
    buyButtonText: '🛒 Comprar Produto',
    profileButtonText: '👤 Perfil',

    buyMenuText:
        '🛒 *LOJA DE SERVIÇOS*\n\n📱 Conta: {number}\n💰 Saldo: R$ {balance}\n\n━━━━━━━━━━━━━━━━\n📂 Clique no botão abaixo para abrir o catálogo completo:',
    buyMenuFooter: 'Promoções por tempo limitado',
    servicesButtonText: '📂 Ver Serviços',

    profileText:
        '👤 *SEU PERFIL*\n\n📱 Número: {number}\n💰 Saldo: R$ {balance}\n🆔 ID de Cliente: {id}\n\n🛡️ Conta verificada e ativa.',
    confirmText:
        '✅ *PEDIDO CONFIRMADO!*\n\n🎯 Produto: {product}\n💰 Valor: R$ {price}\n⏳ Status: Processando acesso...\n\n📩 Em instantes enviaremos os dados de ativação aqui no chat.',

    mercadoPagoAccessToken: '',
    mpPayerEmail: 'cliente@email.com',
    mpWebhookUrl: '',

    services: [
        { id: 'netflix', title: '🎬 Netflix Premium 4K', description: '4 telas + Ultra HD + Garantia', price: 19.90 },
        { id: 'spotify', title: '🎵 Spotify Premium', description: 'Sem anúncios + Offline', price: 14.90 },
        { id: 'disney', title: '🏰 Disney+ Premium', description: '4K UHD + 4 telas', price: 24.90 }
    ]
};

if (fs.existsSync(CONFIG_FILE)) {
    try { botConfig = { ...botConfig, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch (e) {}
}
function saveConfig() {
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(botConfig, null, 2)); } catch (e) {}
}

function fixNewlines(text) {
    return String(text || '').replace(/\\n/g, '\n');
}

function withTimeout(promise, ms, label = 'timeout') {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} excedeu ${ms}ms`)), ms);
        Promise.resolve(promise).then(
            val => { clearTimeout(timer); resolve(val); },
            err => { clearTimeout(timer); reject(err); }
        );
    });
}

// ---- IDENTIDADES ----
function cleanJid(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || !s.includes('@')) return '';
    const [local, server] = s.split('@');
    return `${local.split(':')[0]}@${server}`;
}

function digitsOf(raw) {
    return String(raw || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function addIdentity(set, raw) {
    if (!raw) return;
    const s = String(raw).trim().toLowerCase();
    if (s.includes('@')) {
        const cj = cleanJid(s);
        if (cj) set.add(cj);
        const d = digitsOf(s);
        if (d) set.add(d);
    } else {
        const d = s.replace(/\D/g, '');
        if (d) { set.add(d); set.add(`${d}@s.whatsapp.net`); }
    }
}

function participantIdentities(p) {
    const set = new Set();
    if (!p) return set;
    if (typeof p === 'string') { addIdentity(set, p); return set; }
    addIdentity(set, p.id);
    addIdentity(set, p.phoneNumber);
    addIdentity(set, p.jid);
    addIdentity(set, p.lid);
    return set;
}

function intersects(a, b) {
    for (const x of a) if (b.has(x)) return true;
    return false;
}

// ---- USUÁRIOS E ESTADOS ----
const users = {};
const pendingLocks = {}; // idKey -> { jid, key, timestamp }
const verifiedUsers = {}; // idKey -> { jid, verifiedAt }
const pendingPayments = {};
let metadataCache = {};
let paymentPollTimer = null;

function findOrCreateUser(jid, msgKey = null) {
    const identities = new Set();
    addIdentity(identities, jid);
    if (msgKey) {
        addIdentity(identities, msgKey.senderPn);
        addIdentity(identities, msgKey.participant);
        addIdentity(identities, msgKey.participantPn);
        addIdentity(identities, msgKey.remoteJidAlt);
    }
    const primaryNumber = digitsOf(jid) || digitsOf(msgKey?.senderPn) || digitsOf(msgKey?.participant) || 'unknown';
    const idKey = primaryNumber;

    if (!users[idKey]) {
        users[idKey] = {
            idKey,
            jid,
            number: primaryNumber,
            balance: (Math.random() * 100 + 10).toFixed(2),
            id: 'USR' + Math.floor(Math.random() * 9000 + 1000),
            identities
        };
    } else {
        const u = users[idKey];
        if (jid && !jid.endsWith('@g.us')) u.jid = jid;
        for (const i of identities) u.identities.add(i);
    }
    return users[idKey];
}

function findUserByParticipant(p) {
    const pIds = participantIdentities(p);
    for (const u of Object.values(users)) {
        if (intersects(u.identities, pIds)) return u;
    }
    return null;
}

// ---- ESTADO GLOBAL ----
const bot = new Telegraf(TELEGRAM_BOT_TOKEN, { handlerTimeout: 15000 });
let sock = null;
let isConnected = false;
let connGeneration = 0;
let pendingPairNumber = null;
let pairingCodeRequested = false;
let reconnectTimer = null;
let autoVerifyTimer = null;
let recheckTimer = null;
const userState = {};

bot.catch((err, ctx) => {
    console.error(`[TELEGRAM-ERROR] update ${ctx?.update?.update_id}:`, err?.message || err);
});

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err?.message || err));
process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason?.message || reason));

// ---- CONEXÃO ----
function clearAuthDir() { try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {} }

async function closeSocket() {
    connGeneration++;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (autoVerifyTimer) { clearInterval(autoVerifyTimer); autoVerifyTimer = null; }
    if (recheckTimer) { clearInterval(recheckTimer); recheckTimer = null; }
    if (paymentPollTimer) { clearInterval(paymentPollTimer); paymentPollTimer = null; }
    if (sock) { try { sock.ev.removeAllListeners(); sock.end(undefined); } catch (e) {} sock = null; }
    isConnected = false;
    pairingCodeRequested = false;
}

async function startPairing(phoneNumber) {
    const now = Date.now();
    if (now - lastPairingAttempt < PAIRING_COOLDOWN_MS) {
        const remaining = Math.ceil((PAIRING_COOLDOWN_MS - (now - lastPairingAttempt)) / 60000);
        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `⏳ Aguarde ${remaining} minuto(s) antes de tentar parear novamente.`);
        return;
    }
    lastPairingAttempt = now;
    await closeSocket();
    clearAuthDir();
    pendingPairNumber = phoneNumber.replace(/\D/g, '');
    await connectToWhatsApp(pendingPairNumber);
}

// ---- BOTÕES INTERATIVOS ----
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

function buildInteractiveMessage({ title, body, footer, buttons }) {
    const nativeButtons = buttons.map(b => {
        if (b.type === 'cta_url') {
            return {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({ display_text: b.text, url: b.url, merchant_url: b.url })
            };
        }
        return {
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({ display_text: b.text, id: b.id })
        };
    });

    return proto.Message.InteractiveMessage.create({
        header: { title: title || '', hasMediaAttachment: false },
        body: { text: body },
        footer: { text: footer || '' },
        nativeFlowMessage: { buttons: nativeButtons, messageParamsJson: '' }
    });
}

async function sendInteractiveButtons(jid, { title, body, footer, buttons }) {
    const interactiveMessage = buildInteractiveMessage({ title, body, footer, buttons });

    // Tenta enviar como interactiveMessage direto (mais fácil de editar depois)
    try {
        const msg = generateWAMessageFromContent(jid, { interactiveMessage }, { userJid: sock.user.id });
        if (msg.message?.interactiveMessage) msg.message.interactiveMessage.messageVersion = 1;
        await sock.relayMessage(jid, msg.message, {
            messageId: msg.key.id,
            additionalNodes: [getBizNode()]
        });
        return { key: { remoteJid: jid, id: msg.key.id, fromMe: true } };
    } catch (e) {
        console.warn('[SEND-INTERACTIVE] Fallback viewOnce:', e.message);
        const msg = generateWAMessageFromContent(jid, {
            viewOnceMessage: {
                message: {
                    messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
                    interactiveMessage
                }
            }
        }, { userJid: sock.user.id });
        msg.message.viewOnceMessage.message.interactiveMessage.messageVersion = 1;
        await sock.relayMessage(jid, msg.message, {
            messageId: msg.key.id,
            additionalNodes: [getBizNode()]
        });
        return { key: { remoteJid: jid, id: msg.key.id, fromMe: true } };
    }
}

// ---- VERIFICAÇÃO DE MEMBROS ----
async function getGroupParticipants(groupJid, force = false) {
    if (!groupJid || !groupJid.endsWith('@g.us')) return null;
    const cached = metadataCache[groupJid];
    if (!force && cached && Date.now() - cached.timestamp < 3000) return cached.participants;
    try {
        const meta = await withTimeout(sock.groupMetadata(groupJid), 8000, 'groupMetadata');
        const participants = meta?.participants || [];
        metadataCache[groupJid] = { timestamp: Date.now(), participants };
        return participants;
    } catch (e) {
        console.warn(`[VERIFY] Erro groupMetadata ${groupJid}:`, e.message);
        return cached?.participants || [];
    }
}

async function isUserInGroup(groupJid, user, force = false) {
    const participants = await getGroupParticipants(groupJid, force);
    if (!participants || !participants.length) return false;
    for (const p of participants) {
        if (intersects(user.identities, participantIdentities(p))) return true;
    }
    return false;
}

async function checkMembership(user, force = false) {
    const hasGroup = !!botConfig.groupJid;
    const hasChannel = !!botConfig.channelJid;
    if (!hasGroup && !hasChannel) return { ok: false, reason: 'no_config', inGroup: false, inChannel: false };

    let inGroup = true;
    if (hasGroup) inGroup = await isUserInGroup(botConfig.groupJid, user, force);

    let inChannel = true;
    if (hasChannel) {
        if (botConfig.channelJid.endsWith('@g.us')) {
            inChannel = await isUserInGroup(botConfig.channelJid, user, force);
        } else if (botConfig.channelJid.endsWith('@newsletter')) {
            // WhatsApp não expõe seguidores de @newsletter; assume true
            inChannel = true;
        } else {
            inChannel = false;
        }
    }

    return { inGroup, inChannel, ok: inGroup && inChannel };
}

// ---- MENSAGENS DO FLUXO ----
async function sendLockMessage(jid, user) {
    const buttons = [
        { type: 'cta_url', text: botConfig.channelButtonText, url: botConfig.channelLink },
        { type: 'cta_url', text: botConfig.groupButtonText, url: botConfig.groupLink }
    ];
    const sent = await sendInteractiveButtons(jid, {
        title: '🔒 Acesso Restrito',
        body: fixNewlines(botConfig.lockMessage),
        footer: fixNewlines(botConfig.lockFooter),
        buttons
    });
    pendingLocks[user.idKey] = { jid, key: sent.key, timestamp: Date.now() };
    delete verifiedUsers[user.idKey];
    console.log(`[LOCK] Enviado bloqueio para ${user.idKey} (${jid})`);
    return sent.key;
}

// EDITA a mensagem de bloqueio para o boas-vindas (NÃO apaga)
async function editLockMessageToWelcome(jid, user, originalKey) {
    if (!originalKey || !isConnected || !sock) return false;

    const text = fixNewlines(botConfig.welcomeText)
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, user.balance);

    const welcomeInteractive = buildInteractiveMessage({
        title: '🤖 Atendimento',
        body: text,
        footer: fixNewlines(botConfig.welcomeFooter),
        buttons: [
            { type: 'quick_reply', id: 'menu_buy', text: botConfig.buyButtonText },
            { type: 'quick_reply', id: 'menu_profile', text: botConfig.profileButtonText }
        ]
    });

    const editType = proto.Message.ProtocolMessage.Type?.MESSAGE_EDIT || 14;

    // Estratégia 1: editar mantendo interactiveMessage
    try {
        const editMsg = generateWAMessageFromContent(jid, {
            protocolMessage: {
                key: originalKey,
                type: editType,
                editedMessage: {
                    interactiveMessage: welcomeInteractive
                }
            }
        }, { userJid: sock.user.id });

        await sock.relayMessage(jid, editMsg.message, {
            messageId: editMsg.key.id,
            additionalNodes: [getBizNode()]
        });
        console.log(`[EDIT-LOCK] Editado para boas-vindas (interactive) para ${user.idKey}`);
        return true;
    } catch (e) {
        console.warn('[EDIT-LOCK] Falha ao editar interactive:', e.message);
    }

    // Estratégia 2: editar como texto simples
    try {
        await sock.sendMessage(jid, { text, edit: originalKey });
        console.log(`[EDIT-LOCK] Editado para boas-vindas (texto) para ${user.idKey}`);
        return true;
    } catch (e) {
        console.warn('[EDIT-LOCK] Falha ao editar texto:', e.message);
    }

    return false;
}

async function unlockAndWelcome(jid, user) {
    const pending = pendingLocks[user.idKey];
    let edited = false;

    if (pending?.key) {
        edited = await editLockMessageToWelcome(jid, user, pending.key);
    }

    // Se não havia mensagem de bloqueio pendente ou se a edição falhou, envia boas-vindas normal
    if (!edited) {
        await sendWelcome(jid, user);
    }

    delete pendingLocks[user.idKey];
    verifiedUsers[user.idKey] = { jid, verifiedAt: Date.now() };
    console.log(`[UNLOCK] Acesso liberado para ${user.idKey} (${jid})`);
}

async function sendWelcome(jid, user) {
    const text = fixNewlines(botConfig.welcomeText)
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, user.balance);
    await sendInteractiveButtons(jid, {
        title: '🤖 Atendimento',
        body: text,
        footer: fixNewlines(botConfig.welcomeFooter),
        buttons: [
            { type: 'quick_reply', id: 'menu_buy', text: botConfig.buyButtonText },
            { type: 'quick_reply', id: 'menu_profile', text: botConfig.profileButtonText }
        ]
    });
}

async function sendBuyMenu(jid, user) {
    const text = fixNewlines(botConfig.buyMenuText)
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, user.balance);
    await sock.sendMessage(jid, {
        list: {
            title: '🛒 Comprar Produto',
            body: text,
            footer: fixNewlines(botConfig.buyMenuFooter),
            buttonText: botConfig.servicesButtonText,
            sections: [{
                title: 'Serviços',
                rows: botConfig.services.map(s => ({
                    id: 'buy_' + s.id,
                    title: s.title,
                    description: s.description
                }))
            }]
        }
    });
}

async function sendProfile(jid, user) {
    const text = fixNewlines(botConfig.profileText)
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, user.balance)
        .replace(/{id}/g, user.id);
    await sock.sendMessage(jid, { text });
}

async function sendConfirmation(jid, product) {
    const text = fixNewlines(botConfig.confirmText)
        .replace(/{product}/g, product.title)
        .replace(/{price}/g, product.price.toFixed(2).replace('.', ','));
    await sock.sendMessage(jid, { text });
}

// ---- MERCADO PAGO ----
function getMpHeaders() {
    return {
        Authorization: `Bearer ${botConfig.mercadoPagoAccessToken}`,
        'Content-Type': 'application/json'
    };
}

async function mpCreatePix(amount, description, externalReference, payerEmail) {
    if (!botConfig.mercadoPagoAccessToken) throw new Error('Access Token do Mercado Pago não configurado.');
    const body = {
        transaction_amount: Number(amount),
        description,
        payment_method_id: 'pix',
        payer: { email: payerEmail || botConfig.mpPayerEmail || 'cliente@email.com' },
        external_reference: externalReference
    };
    if (botConfig.mpWebhookUrl) body.notification_url = botConfig.mpWebhookUrl;

    const res = await withTimeout(
        axios.post('https://api.mercadopago.com/v1/payments', body, {
            headers: { ...getMpHeaders(), 'X-Idempotency-Key': crypto.randomUUID() },
            timeout: 15000
        }),
        16000,
        'mpCreatePix'
    );
    return res.data;
}

async function mpGetPayment(paymentId) {
    const res = await withTimeout(
        axios.get(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
            headers: getMpHeaders(),
            timeout: 12000
        }),
        13000,
        'mpGetPayment'
    );
    return res.data;
}

async function sendPixToUser(jid, user, service, payment) {
    const tx = payment.point_of_interaction?.transaction_data || {};
    const qrCode = tx.qr_code || '';
    const qrBase64 = tx.qr_code_base64 || '';
    const ticketUrl = tx.ticket_url || '';

    const caption =
        `🛒 *Pagamento PIX*\n\n` +
        `🎯 Produto: ${service.title}\n` +
        `💰 Valor: R$ ${Number(service.price).toFixed(2).replace('.', ',')}\n` +
        `🆔 Pagamento: ${payment.id}\n\n` +
        `👉 Pague com PIX para liberar o acesso automaticamente.`;

    if (qrBase64) {
        const cleanBase64 = qrBase64.replace(/^data:image\/\w+;base64,/, '');
        try {
            await sock.sendMessage(jid, { image: Buffer.from(cleanBase64, 'base64'), caption });
        } catch (e) {
            await sock.sendMessage(jid, { text: caption });
        }
    } else {
        await sock.sendMessage(jid, { text: caption });
    }

    if (qrCode) await sock.sendMessage(jid, { text: `📋 *Copia e Cola PIX:*\n\n${qrCode}` });
    if (ticketUrl) await sock.sendMessage(jid, { text: `🔗 Link do pagamento:\n${ticketUrl}` });
}

async function startPixForService(jid, user, service) {
    try {
        const payment = await mpCreatePix(
            service.price,
            service.title,
            `user_${user.idKey}_${service.id}_${Date.now()}`,
            `${user.number}@whatsapp.local`
        );
        pendingPayments[payment.id] = {
            paymentId: payment.id,
            jid,
            userId: user.idKey,
            service,
            amount: service.price,
            createdAt: Date.now(),
            attempts: 0
        };
        await sendPixToUser(jid, user, service, payment);
        console.log(`[MP] PIX criado: ${payment.id} para ${user.idKey} - ${service.id}`);
    } catch (e) {
        console.error('[MP] Erro ao criar PIX:', e.response?.data || e.message);
        await sock.sendMessage(jid, {
            text: `❌ Não foi possível gerar o PIX agora.\n\nDetalhe: ${e.response?.data?.message || e.message}`
        });
    }
}

async function onPaymentApproved(paymentId) {
    const info = pendingPayments[paymentId];
    if (!info) return;
    delete pendingPayments[paymentId];
    await sendConfirmation(info.jid, info.service);
    await sock.sendMessage(info.jid, {
        text: `✅ *Pagamento aprovado!*\n\n🎯 ${info.service.title}\n💰 R$ ${Number(info.amount).toFixed(2).replace('.', ',')}\n\nSeu acesso foi liberado. Obrigado!`
    });
    console.log(`[MP] Pagamento aprovado: ${paymentId}`);
}

async function checkPaymentStatus(paymentId) {
    try {
        const payment = await mpGetPayment(paymentId);
        if (payment.status === 'approved') {
            await onPaymentApproved(paymentId);
            return true;
        }
        if (['cancelled', 'rejected', 'refunded', 'charged_back'].includes(payment.status)) {
            const info = pendingPayments[paymentId];
            if (info) {
                await sock.sendMessage(info.jid, { text: `❌ O pagamento ${paymentId} não foi aprovado (${payment.status}).` });
                delete pendingPayments[paymentId];
            }
        }
        return false;
    } catch (e) {
        console.warn(`[MP] Erro ao consultar pagamento ${paymentId}:`, e.response?.data?.message || e.message);
        return false;
    }
}

function startPaymentPolling() {
    if (paymentPollTimer) clearInterval(paymentPollTimer);
    paymentPollTimer = setInterval(async () => {
        if (!isConnected || !sock) return;
        for (const paymentId of Object.keys(pendingPayments)) {
            const info = pendingPayments[paymentId];
            if (!info) continue;
            info.attempts++;
            if (info.attempts > 90) {
                delete pendingPayments[paymentId];
                await sock.sendMessage(info.jid, { text: `⏰ O PIX ${paymentId} expirou. Gere um novo pagamento.` });
                continue;
            }
            await checkPaymentStatus(paymentId);
        }
    }, 10000);
}

// ---- RESOLVER JID DE LINK (GRUPO OU CANAL) ----
async function resolveGroupJidFromLink(link) {
    try {
        const m = String(link).match(/chat\.whatsapp\.com\/([A-Za-z0-9]+)/i);
        if (!m) return null;
        const info = await withTimeout(sock.groupGetInviteInfo(m[1]), 8000, 'groupGetInviteInfo');
        return info?.id || null;
    } catch (e) {
        console.warn('[LINK] Erro ao resolver grupo pelo link:', e.message);
        return null;
    }
}

async function resolveChannelJidFromLink(link) {
    try {
        const match = String(link).match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/i);
        const code = match ? match[1] : String(link).trim();
        if (!code) return null;
        if (typeof sock.newsletterMetadata === 'function') {
            try {
                const meta = await withTimeout(sock.newsletterMetadata('invite', code), 8000, 'newsletterMetadata');
                if (meta?.id) return meta.id;
            } catch (e) {
                console.warn('[CHANNEL] newsletterMetadata falhou:', e.message);
            }
        }
        return null;
    } catch (e) {
        console.warn('[CHANNEL] Erro ao resolver canal pelo link:', e.message);
        return null;
    }
}

// ---- FLUXO DE ENTRADA ----
async function handleEntry(jid, user) {
    const status = await checkMembership(user, true);
    if (!status.ok) {
        const pending = pendingLocks[user.idKey];
        if (!pending || Date.now() - pending.timestamp > 30 * 1000) await sendLockMessage(jid, user);
        return;
    }
    await unlockAndWelcome(jid, user);
}

// ---- RESPOSTAS INTERATIVAS ----
function extractInteractiveResponse(msg) {
    let m = msg.message;
    if (!m) return null;
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;

    if (m.buttonsResponseMessage?.selectedButtonId) return { type: 'template', id: m.buttonsResponseMessage.selectedButtonId };
    if (m.templateButtonReplyMessage?.selectedId) return { type: 'template', id: m.templateButtonReplyMessage.selectedId };
    if (m.listResponseMessage?.singleSelectReply?.selectedRowId) return { type: 'list', id: m.listResponseMessage.singleSelectReply.selectedRowId };
    if (m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
        try {
            const params = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
            const id = params.id || params.selected_id || params.buttonId || params.selectedId;
            if (id) return { type: 'template', id };
        } catch (e) {}
    }
    return null;
}

async function handleInteractiveReply(msg, jid, user) {
    const response = extractInteractiveResponse(msg);
    if (!response) return false;

    const status = await checkMembership(user, true);
    if (!status.ok) { await sendLockMessage(jid, user); return true; }

    if (response.type === 'template') {
        if (response.id === 'menu_buy') { await sendBuyMenu(jid, user); return true; }
        if (response.id === 'menu_profile') { await sendProfile(jid, user); return true; }
    }

    if (response.type === 'list') {
        const selectedId = response.id;
        if (selectedId && selectedId.startsWith('buy_')) {
            const serviceId = selectedId.replace('buy_', '');
            const service = botConfig.services.find(s => s.id === serviceId);
            if (!service) return true;
            if (botConfig.mercadoPagoAccessToken) await startPixForService(jid, user, service);
            else await sendConfirmation(jid, service);
            return true;
        }
    }
    return false;
}

// ---- MENSAGENS DE TEXTO ----
async function handleTextMessage(msg, jid, user) {
    const content = normalizeMessageContent(msg.message);
    if (!content) return;
    const text = (content.conversation || content.extendedTextMessage?.text || '').trim();
    if (!text) return;
    const lower = text.toLowerCase();

    if (['oi', 'olá', 'ola', 'menu', '/menu', '/start', 'start', 'enu', 'bom dia', 'boa tarde', 'boa noite'].includes(lower)) {
        await handleEntry(jid, user);
        return;
    }

    if (pendingLocks[user.idKey] || !verifiedUsers[user.idKey]) {
        const status = await checkMembership(user, true);
        if (status.ok) await unlockAndWelcome(jid, user);
        else {
            const pending = pendingLocks[user.idKey];
            if (!pending || Date.now() - pending.timestamp > 30 * 1000) await sendLockMessage(jid, user);
        }
    }
}

// ---- SAÍDA/ENTRADA EM GRUPO ----
async function handleGroupParticipantsUpdate(update) {
    const { id: groupJid, participants, action } = update;
    console.log(`[GROUP-UPDATE] action=${action} groupJid=${groupJid}`);
    delete metadataCache[groupJid];
    const isTracked = groupJid === botConfig.groupJid || groupJid === botConfig.channelJid;
    if (!isTracked) return;

    for (const p of participants || []) {
        const user = findUserByParticipant(p);
        if (action === 'add' && user) {
            const status = await checkMembership(user, true);
            if (status.ok) await unlockAndWelcome(user.jid, user);
        }
        if (action === 'remove' && user) {
            delete verifiedUsers[user.idKey];
            await sendLockMessage(user.jid, user);
        }
    }
}

// ---- VERIFICAÇÃO PERIÓDICA ----
function startBackgroundChecks() {
    if (autoVerifyTimer) clearInterval(autoVerifyTimer);
    if (recheckTimer) clearInterval(recheckTimer);

    autoVerifyTimer = setInterval(async () => {
        if (!isConnected || !sock) return;
        for (const key of Object.keys(pendingLocks)) {
            const pending = pendingLocks[key];
            const user = users[key];
            if (!pending || !user || Date.now() - pending.timestamp < 4000) continue;
            try {
                const status = await checkMembership(user, true);
                if (status.ok) await unlockAndWelcome(pending.jid, user);
            } catch (e) { console.warn('[AUTO-VERIFY] erro:', e.message); }
        }
    }, 5000);

    recheckTimer = setInterval(async () => {
        if (!isConnected || !sock) return;
        for (const key of Object.keys(verifiedUsers)) {
            const v = verifiedUsers[key];
            const user = users[key];
            if (!user || !v) continue;
            try {
                const status = await checkMembership(user, true);
                if (!status.ok) {
                    delete verifiedUsers[key];
                    await sendLockMessage(user.jid, user);
                }
            } catch (e) { console.warn('[RECHECK] erro:', e.message); }
        }
    }, 12000);
}

// ---- CONEXÃO WHATSAPP ----
async function connectToWhatsApp(phoneNumber = null) {
    const myGen = ++connGeneration;
    try {
        if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        let version;
        try { const res = await fetchLatestBaileysVersion(); version = res.version; }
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
            retryRequestDelayMs: 2000,
            syncFullHistory: false,
            markOnlineOnConnect: false
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('groups.upsert', (groups) => {
            for (const g of groups) console.log(`[DEBUG-GRUPO-UPSERT] JID=${g.id} | Nome=${g.subject}`);
        });
        sock.ev.on('groups.update', (updates) => {
            for (const g of updates) console.log(`[DEBUG-GRUPO-UPDATE] JID=${g.id} | Nome=${g.subject}`);
        });

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify' && type !== 'append') return;
            for (const msg of messages) {
                if (!msg.message) continue;
                const jid = msg.key.remoteJid;
                if (!jid) continue;
                const content = normalizeMessageContent(msg.message);
                const textPreview = content?.conversation || content?.extendedTextMessage?.text || '';

                if (jid.endsWith('@g.us')) {
                    console.log(`[DEBUG-GROUP-MSG] groupJid=${jid} | autor=${msg.key.participant || ''} | texto=${String(textPreview).slice(0, 50)}`);
                    continue;
                }
                if (jid === 'status@broadcast' || msg.key.fromMe) continue;

                const user = findOrCreateUser(jid, msg.key);
                try {
                    const handled = await handleInteractiveReply(msg, jid, user);
                    if (!handled) await handleTextMessage(msg, jid, user);
                } catch (e) { console.error('Erro ao processar msg:', e.message); }
            }
        });

        sock.ev.on('group-participants.update', async (update) => {
            try { await handleGroupParticipantsUpdate(update); }
            catch (e) { console.error('Erro group-participants:', e.message); }
        });

        sock.ev.on('connection.update', async (update) => {
            if (myGen !== connGeneration) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr && !pairingCodeRequested && !sock.authState.creds.registered && pendingPairNumber) {
                pairingCodeRequested = true;
                try {
                    const code = await sock.requestPairingCode(pendingPairNumber);
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, `🔑 *Código de Pareamento:* \`${code}\`\n\nDigite no WhatsApp em:\n*Aparelhos Conectados > Conectar com número de telefone*`, { parse_mode: 'Markdown' });
                } catch (error) {
                    pairingCodeRequested = false;
                    if (String(error.message).includes('rate-overlimit')) {
                        await bot.telegram.sendMessage(ADMIN_CHAT_ID, '❌ Limite do WhatsApp atingido (rate-overlimit). Aguarde 15 minutos e tente novamente.');
                    } else {
                        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro ao gerar código: ${error.message}`);
                    }
                }
            }

            if (connection === 'open') {
                isConnected = true;
                pairingCodeRequested = false;
                pendingPairNumber = null;
                startBackgroundChecks();
                startPaymentPolling();
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, `✅ WhatsApp conectado!\nID: ${sock.user?.id || ''}\n\nUse /listgroups, /setids ou /setlinks para configurar tudo.`);
            }

            if (connection === 'close') {
                isConnected = false;
                if (autoVerifyTimer) { clearInterval(autoVerifyTimer); autoVerifyTimer = null; }
                if (recheckTimer) { clearInterval(recheckTimer); recheckTimer = null; }
                if (paymentPollTimer) { clearInterval(paymentPollTimer); paymentPollTimer = null; }
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, '🔄 Código aceito! Finalizando conexão...');
                    reconnectTimer = setTimeout(() => { if (myGen === connGeneration) connectToWhatsApp(null); }, 1500);
                } else if ([DisconnectReason.loggedOut, 401, 403].includes(statusCode)) {
                    clearAuthDir();
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, '⚠️ Sessão encerrada. Use /pair para conectar novamente.');
                } else {
                    reconnectTimer = setTimeout(() => { if (myGen === connGeneration) connectToWhatsApp(pendingPairNumber); }, 6000);
                }
            }
        });
    } catch (err) {
        console.error('Erro connectToWhatsApp:', err);
        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro na conexão: ${err.message}`);
    }
}

// ---- COMANDOS DO TELEGRAM ----
bot.start(async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return ctx.reply('Acesso negado.');
    await ctx.reply(
        `🤖 *Painel do Bot (Edição de Bloqueio -> Welcome + Teste Solo)*\n\nStatus: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\n\n` +
        `*Configurar IDs e Links:*\n` +
        `/setgroupjid - JID do Grupo\n` +
        `/setchanneljid - JID do Canal\n` +
        `/setgrouplink - Link do Grupo\n` +
        `/setchannellink - Link do Canal\n` +
        `/setids - Definir Grupo | Canal (JIDs)\n` +
        `/setlinks - Definir Grupo | Canal (Links)\n` +
        `/listgroups - Listar grupos e JIDs\n\n` +
        `*Testes Solo (sem outra pessoa):*\n` +
        `/testlock - Enviar mensagem de bloqueio\n` +
        `/testjoin - Simular entrada e editar para boas-vindas\n` +
        `/testsair - Simular saída (bloquear de novo)\n` +
        `/testwelcome - Enviar boas-vindas direto\n\n` +
        `*Outros:*\n` +
        `/pair - Conectar WhatsApp (8 dígitos)\n` +
        `/setmp - Access Token Mercado Pago\n` +
        `/mpstatus - Testar Mercado Pago\n` +
        `/testpix - Gerar PIX de teste\n` +
        `/config - Ver todas configurações`,
        { parse_mode: 'Markdown' }
    );
});

bot.command('pair', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (isConnected) return ctx.reply('✅ Já conectado.');
    userState[ctx.from.id] = { action: 'awaiting_phone' };
    await ctx.reply('📱 Envie o número com DDI, apenas dígitos:\nExemplo: `573180771569`', { parse_mode: 'Markdown' });
});

bot.command('desconectar', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    await closeSocket(); clearAuthDir(); pendingPairNumber = null;
    await ctx.reply('🧹 Sessão limpa e desconectada.');
});

bot.command('status', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    await ctx.reply(`Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\nGrupo JID: ${botConfig.groupJid || '(vazio)'}\nCanal JID: ${botConfig.channelJid || '(vazio)'}\nGrupo Link: ${botConfig.groupLink || '(vazio)'}\nCanal Link: ${botConfig.channelLink || '(vazio)'}\nMP: ${botConfig.mercadoPagoAccessToken ? '✅ configurado' : '❌ não configurado'}`);
});

// ---- CONFIGURAR IDS E LINKS A QUALQUER MOMENTO ----
bot.command('setgroupjid', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setgroupjid\s*/i, '').trim();
    botConfig.groupJid = raw; saveConfig();
    await ctx.reply(`✅ JID do Grupo salvo:\n\`${raw || '(vazio)'}\``, { parse_mode: 'Markdown' });
});

bot.command('setchanneljid', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setchanneljid\s*/i, '').trim();
    botConfig.channelJid = raw; saveConfig();
    await ctx.reply(`✅ JID do Canal salvo:\n\`${raw || '(vazio)'}\``, { parse_mode: 'Markdown' });
});

bot.command('setgrouplink', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setgrouplink\s*/i, '').trim();
    botConfig.groupLink = raw; saveConfig();
    await ctx.reply(`✅ Link do Grupo salvo:\n${raw || '(vazio)'}`);
});

bot.command('setchannellink', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setchannellink\s*/i, '').trim();
    botConfig.channelLink = raw; saveConfig();
    await ctx.reply(`✅ Link do Canal salvo:\n${raw || '(vazio)'}`);
});

bot.command('setgroup', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setgroup\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setgroup https://chat.whatsapp.com/...');
    botConfig.groupLink = raw;
    saveConfig();
    let jid = null;
    if (isConnected && sock) jid = await resolveGroupJidFromLink(raw);
    if (jid) { botConfig.groupJid = jid; saveConfig(); }
    await ctx.reply(jid ? `✅ Grupo salvo!\nLink: ${raw}\nJID detectado: \`${jid}\`` : `✅ Link do Grupo salvo!\n${raw}`, { parse_mode: 'Markdown' });
});

bot.command('setchannel', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setchannel\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setchannel https://whatsapp.com/channel/...');
    botConfig.channelLink = raw;
    saveConfig();
    let jid = null;
    if (isConnected && sock) jid = await resolveChannelJidFromLink(raw);
    if (jid) { botConfig.channelJid = jid; saveConfig(); }
    if (jid) await ctx.reply(`✅ Canal salvo!\nLink: ${raw}\nJID do Canal: \`${jid}\``, { parse_mode: 'Markdown' });
    else await ctx.reply(`✅ Link do Canal salvo!\n${raw}\n\nSe quiser o JID manualmente, use /setchanneljid.`);
});

bot.command('setids', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setids\s*/i, '');
    const parts = raw.split('|').map(s => s.trim());
    if (parts.length < 2) return ctx.reply('Use: /setids 120363...@g.us | 120363...@newsletter');
    botConfig.groupJid = parts[0];
    botConfig.channelJid = parts[1];
    saveConfig();
    await ctx.reply(`✅ IDs atualizados!\nGrupo: \`${parts[0]}\`\nCanal: \`${parts[1]}\``, { parse_mode: 'Markdown' });
});

bot.command('setlinks', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setlinks\s*/i, '');
    const parts = raw.split('|').map(s => s.trim());
    if (parts.length < 2) return ctx.reply('Use: /setlinks https://chat.whatsapp.com/... | https://whatsapp.com/channel/...');
    botConfig.groupLink = parts[0];
    botConfig.channelLink = parts[1];
    saveConfig();
    await ctx.reply(`✅ Links atualizados!\nGrupo: ${parts[0]}\nCanal: ${parts[1]}`);
});

bot.command('listgroups', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected || !sock) return ctx.reply('❌ WhatsApp não conectado.');
    if (listBusy) return ctx.reply('⏳ Já existe uma listagem em andamento. Aguarde...');
    listBusy = true;
    try {
        const groups = await withTimeout(sock.groupFetchAllParticipating(), 8000, 'groupFetchAllParticipating');
        const list = Object.values(groups || {});
        if (!list.length) return ctx.reply('Nenhum grupo encontrado.');
        let txt = `📋 *Grupos (${list.length})*\n\n`;
        for (const g of list) {
            console.log(`[GRUPO] JID=${g.id} | Nome=${g.subject}`);
            txt += `*${g.subject || 'Sem nome'}*\n\`${g.id}\`\nParticipantes: ${g.participants?.length || 0}\n\n`;
        }
        txt += `Use:\n/setgroupjid 120363...@g.us\n/setchanneljid 120363...@g.us`;
        if (txt.length <= 4000) await ctx.reply(txt, { parse_mode: 'Markdown' });
        else {
            for (let i = 0; i < txt.length; i += 3800) await ctx.reply(txt.slice(i, i + 3800), { parse_mode: 'Markdown' });
        }
    } catch (e) {
        await ctx.reply(`❌ Erro ao listar grupos: ${e.message}`);
    } finally {
        listBusy = false;
    }
});

// ---- TESTES SOLO (SEM PRECISAR DE OUTRA PESSOA) ----
function getTestTargetUser() {
    const target = TEST_NUMBER || (sock?.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    if (!target) return null;
    const jid = `${target}@s.whatsapp.net`;
    return { jid, user: findOrCreateUser(jid) };
}

bot.command('testlock', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const t = getTestTargetUser();
    if (!t) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    await sendLockMessage(t.jid, t.user);
    await ctx.reply('✅ Mensagem de bloqueio enviada!\nAgora use /testjoin para ver ela sendo EDITADA para boas-vindas.');
});

bot.command('testjoin', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const t = getTestTargetUser();
    if (!t) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    await unlockAndWelcome(t.jid, t.user);
    await ctx.reply('✅ Fluxo de entrada simulado!\nA mensagem de bloqueio foi editada para as boas-vindas.');
});

bot.command('testsair', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const t = getTestTargetUser();
    if (!t) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    delete verifiedUsers[t.user.idKey];
    await sendLockMessage(t.jid, t.user);
    await ctx.reply('✅ Saída simulada!\nUsuário bloqueado novamente. Use /testjoin para testar a edição.');
});

bot.command('testwelcome', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const t = getTestTargetUser();
    if (!t) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    await sendWelcome(t.jid, t.user);
    await ctx.reply('✅ Boas-vindas enviado diretamente!');
});

// ---- MERCADO PAGO ----
bot.command('setmp', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const token = ctx.message.text.replace(/^\/setmp\s*/i, '').trim();
    if (!token) return ctx.reply('Use: /setmp SEU_ACCESS_TOKEN');
    botConfig.mercadoPagoAccessToken = token;
    saveConfig();
    await ctx.reply('✅ Access Token do Mercado Pago salvo.');
});

bot.command('mpstatus', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!botConfig.mercadoPagoAccessToken) return ctx.reply('❌ Access Token não configurado. Use /setmp.');
    try {
        const res = await withTimeout(
            axios.get('https://api.mercadopago.com/v1/payments/search?limit=1', {
                headers: getMpHeaders(), timeout: 12000
            }),
            13000,
            'mpstatus'
        );
        await ctx.reply(`✅ Mercado Pago conectado!\nStatus HTTP: ${res.status}`);
    } catch (e) {
        await ctx.reply(`❌ Falha ao conectar no Mercado Pago:\n${e.response?.data?.message || e.message}`);
    }
});

bot.command('testpix', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    if (!botConfig.mercadoPagoAccessToken) return ctx.reply('❌ Configure o Mercado Pago com /setmp.');
    const amount = parseFloat(ctx.message.text.replace(/^\/testpix\s*/i, '').replace(',', '.')) || 1.00;
    const t = getTestTargetUser();
    if (!t) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    const service = { id: 'test', title: 'Teste PIX', price: amount, description: 'Pagamento de teste' };
    await startPixForService(t.jid, t.user, service);
    await ctx.reply(`✅ PIX de teste de R$ ${amount.toFixed(2)} enviado no WhatsApp!`);
});

// ---- TEXTOS E SERVIÇOS ----
bot.command('setlockmsg', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setlockmsg\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setlockmsg Seu texto');
    botConfig.lockMessage = fixNewlines(raw); saveConfig();
    await ctx.reply('✅ Mensagem de bloqueio atualizada.');
});

bot.command('setlockfooter', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setlockfooter\s*/i, '').trim();
    botConfig.lockFooter = fixNewlines(raw); saveConfig();
    await ctx.reply('✅ Rodapé do bloqueio atualizado.');
});

bot.command('setchannelbtn', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setchannelbtn\s*/i, '').trim();
    botConfig.channelButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Canal atualizado.');
});

bot.command('setgroupbtn', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setgroupbtn\s*/i, '').trim();
    botConfig.groupButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Grupo atualizado.');
});

bot.command('setwelcome', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setwelcome\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setwelcome Seu texto');
    botConfig.welcomeText = fixNewlines(raw); saveConfig();
    await ctx.reply('✅ Boas-vindas atualizado.');
});

bot.command('setwelcomefooter', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setwelcomefooter\s*/i, '').trim();
    botConfig.welcomeFooter = fixNewlines(raw); saveConfig();
    await ctx.reply('✅ Rodapé do boas-vindas atualizado.');
});

bot.command('setbuybutton', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setbuybutton\s*/i, '').trim();
    botConfig.buyButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Comprar atualizado.');
});

bot.command('setprofilebutton', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setprofilebutton\s*/i, '').trim();
    botConfig.profileButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Perfil atualizado.');
});

bot.command('setbuytext', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setbuytext\s*/i, '').trim();
    botConfig.buyMenuText = fixNewlines(raw); saveConfig();
    await ctx.reply('✅ Texto da tela Comprar atualizado.');
});

bot.command('setservicesbutton', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setservicesbutton\s*/i, '').trim();
    botConfig.servicesButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Ver Serviços atualizado.');
});

bot.command('setservices', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setservices\s*/i, '').trim();
    const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
    const newServices = [];
    for (const line of lines) {
        const parts = line.split('|').map(s => s.trim());
        if (parts.length >= 4) {
            newServices.push({
                id: parts[0], title: parts[1], description: parts[2],
                price: parseFloat(parts[3].replace(',', '.')) || 0
            });
        }
    }
    if (!newServices.length) return ctx.reply('Formato: id|Título|Descrição|Preço');
    botConfig.services = newServices; saveConfig();
    await ctx.reply(`✅ Serviços atualizados (${newServices.length}).`);
});

bot.command('setconfirm', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setconfirm\s*/i, '').trim();
    botConfig.confirmText = fixNewlines(raw); saveConfig();
    await ctx.reply('✅ Confirmação atualizada.');
});

bot.command('setprofiletext', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setprofiletext\s*/i, '').trim();
    botConfig.profileText = fixNewlines(raw); saveConfig();
    await ctx.reply('✅ Perfil atualizado.');
});

bot.command('config', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    let txt = `⚙️ *Configurações Atuais*\n\n`;
    txt += `*Grupo JID:* \`${botConfig.groupJid || '(vazio)'}\`\n`;
    txt += `*Canal JID:* \`${botConfig.channelJid || '(vazio)'}\`\n`;
    txt += `*Link Grupo:* ${botConfig.groupLink}\n`;
    txt += `*Link Canal:* ${botConfig.channelLink}\n`;
    txt += `*Botões Bloqueio:* ${botConfig.channelButtonText} | ${botConfig.groupButtonText}\n`;
    txt += `*Botões Welcome:* ${botConfig.buyButtonText} | ${botConfig.profileButtonText}\n`;
    txt += `*Mercado Pago:* ${botConfig.mercadoPagoAccessToken ? '✅ configurado' : '❌ não configurado'}\n`;
    txt += `*Webhook MP:* ${botConfig.mpWebhookUrl || '(não definido)'}\n`;
    txt += `*Serviços:* ${botConfig.services.length}`;
    await ctx.reply(txt, { parse_mode: 'Markdown', disable_web_page_preview: true });
});

bot.on('text', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const state = userState[ctx.from.id];
    if (!state) return;
    if (state.action === 'awaiting_phone') {
        delete userState[ctx.from.id];
        const phone = ctx.message.text.replace(/\D/g, '');
        if (phone.length < 10) return ctx.reply('❌ Número inválido.');
        await ctx.reply('🔄 Iniciando pareamento...');
        await startPairing(phone);
    }
});

// ---- EXPRESS + WEBHOOK ----
const app = express();
app.use(express.json());

app.get('/', (req, res) => res.send(`Bot rodando. Conectado: ${isConnected}`));
app.get('/health', (req, res) => res.status(200).send('OK'));

app.post('/webhook/mercadopago', async (req, res) => {
    try {
        const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.body?.id;
        if (paymentId) {
            console.log(`[MP-WEBHOOK] Notificação recebida para pagamento ${paymentId}`);
            await checkPaymentStatus(paymentId);
        }
        res.sendStatus(200);
    } catch (e) {
        console.error('[MP-WEBHOOK] Erro:', e.message);
        res.sendStatus(200);
    }
});

app.listen(PORT, () => console.log(`Servidor na porta ${PORT}`));

// ---- INICIALIZAÇÃO ----
bot.launch().then(() => console.log('Bot Telegram iniciado.'));

(async () => {
    try {
        if (fs.existsSync(AUTH_DIR)) {
            const credsFile = path.join(AUTH_DIR, 'creds.json');
            if (fs.existsSync(credsFile)) {
                const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
                if (creds.registered) await connectToWhatsApp(null);
            }
        }
    } catch (e) {}
})();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
