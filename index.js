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
const PDFDocument = require('pdfkit');

const db = require('./db');
const pixService = require('./pix_service');
const { registerAdminPanel1, isAdmin } = require('./admin_panel_1');
const { registerAdminPanel2 } = require('./admin_panel_2');
const {
    registerAdminPanel3,
    notifyPurchaseInGroup,
    notifyStockInChannel,
    checkAntiflood,
    startCampaignLoop,
    ensureP3State
} = require('./admin_panel_3');

// ---- CONFIGURAÇÕES ----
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

const bot = new Telegraf(TELEGRAM_BOT_TOKEN, { handlerTimeout: 15000 });
bot.catch((err, ctx) => console.error('[TG-ERR]', err?.message || err));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e?.message || e));
process.on('unhandledRejection', (r) => console.error('[unhandledRejection]', r?.message || r));

// ---- UTILITÁRIOS ----
function money(v) { return db.fmtMoney(v); }

function cleanNumber(raw) {
    return String(raw || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function jidOf(input) {
    const s = String(input || '');
    if (s.includes('@')) return s;
    return `${s.replace(/\D/g, '')}@s.whatsapp.net`;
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

// ---- WABRIDGE ----
const waBridge = {
    getStatus: () => ({ connected: isConnected, id: sock?.user?.id || null }),
    sendText: async (target, text) => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        const jid = jidOf(target);
        return sock.sendMessage(jid, { text });
    },
    sendImage: async (target, image, caption) => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        const jid = jidOf(target);
        const img = Buffer.isBuffer(image) ? image : { url: image };
        return sock.sendMessage(jid, { image: img, caption });
    },
    sendDocument: async (target, buffer, filename, mimetype = 'application/pdf', caption = '') => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        const jid = jidOf(target);
        return sock.sendMessage(jid, {
            document: buffer,
            fileName: filename,
            mimetype,
            caption
        });
    },
    sendInteractive: async (target, opts) => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        const jid = jidOf(target);
        return sendWaInteractive(jid, opts);
    },
    sendCarousel: async (target, carousel) => {
        if (!sock || !isConnected) throw new Error('WhatsApp desconectado');
        const jid = jidOf(target);
        for (const card of carousel.cards || []) {
            const txt = `*${card.title}*\n${card.description}\n💰 R$ ${money(card.price)}`;
            await waBridge.sendInteractive(jid, {
                body: txt,
                buttons: [{ id: 'car_btn_' + Date.now(), text: card.buttonText, type: 'url', url: card.buttonUrl }]
            });
            await new Promise(r => setTimeout(r, 600));
        }
    },
    requestPair: async (phone) => {
        const now = Date.now();
        if (now - lastPairingAttempt < PAIRING_COOLDOWN_MS) {
            const rem = Math.ceil((PAIRING_COOLDOWN_MS - (now - lastPairingAttempt)) / 60000);
            await bot.telegram.sendMessage(ADMIN_CHAT_ID, `⏳ Aguarde ${rem} min antes de tentar parear novamente.`);
            return;
        }
        lastPairingAttempt = now;
        await closeSocket();
        clearAuthDir();
        pendingPairNumber = String(phone).replace(/\D/g, '');
        await connectWhatsApp(pendingPairNumber);
    }
};

// ---- REGISTRA PAINÉIS ADMIN ----
registerAdminPanel1(bot, waBridge);
registerAdminPanel2(bot, waBridge);
registerAdminPanel3(bot, waBridge);

// ---- ESTADOS DE CONVERSA DO CLIENTE ----
const customerStates = {}; // number -> { action, ... }
const pendingLocks = {};   // number -> { jid, key, timestamp }
const verifiedUsers = {};  // number -> { jid, verifiedAt }
const productSelections = {}; // number -> { productId }
let metadataCache = {};
const knownStock = {}; // productId -> lastAvailableCount

// ---- VERIFICAÇÃO DE CANAL/GRUPO ----
function participantIds(p) {
    const set = new Set();
    if (!p) return set;
    if (typeof p === 'string') {
        const n = cleanNumber(p);
        if (n) set.add(n);
        set.add(String(p).toLowerCase());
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

async function getGroupParticipants(groupJid, force = false) {
    if (!groupJid || !groupJid.endsWith('@g.us')) return null;
    const cached = metadataCache[groupJid];
    if (!force && cached && Date.now() - cached.timestamp < 3000) return cached.participants;
    try {
        const meta = await sock.groupMetadata(groupJid);
        const participants = meta?.participants || [];
        metadataCache[groupJid] = { timestamp: Date.now(), participants };
        return participants;
    } catch (e) {
        return cached?.participants || [];
    }
}

async function isUserInGroup(groupJid, number, force = false) {
    const participants = await getGroupParticipants(groupJid, force);
    if (!participants) return false;
    const target = String(number).replace(/\D/g, '');
    return participants.some(p => {
        const ids = participantIds(p);
        for (const id of ids) {
            if (cleanNumber(id) === target) return true;
        }
        return false;
    });
}

async function checkMembership(number, force = true) {
    const st = ensureP3State(db.getState());
    const groupJid = st.settings.groupJid;
    const channelJid = st.settings.channelJid;

    const hasGroup = !!groupJid;
    const hasChannel = !!channelJid && channelJid.endsWith('@g.us');

    if (!hasGroup && !channelJid) {
        return { ok: true, inGroup: true, inChannel: true };
    }

    let inGroup = true;
    if (hasGroup) inGroup = await isUserInGroup(groupJid, number, force);

    let inChannel = true;
    if (hasChannel) {
        inChannel = await isUserInGroup(channelJid, number, force);
    } else if (channelJid && channelJid.endsWith('@newsletter')) {
        inChannel = true; // WhatsApp não expõe seguidores de @newsletter
    }

    return { ok: inGroup && inChannel, inGroup, inChannel };
}

// ---- MENSAGENS DO CLIENTE ----
async function sendLockMessage(jid, user) {
    const st = ensureP3State(db.getState());
    const buttons = (st.buttons.lock || []).map(b => {
        if (b.type === 'url') {
            let url = b.value;
            if (url === 'CHANNEL_LINK') url = st.settings.channelLink;
            if (url === 'GROUP_LINK') url = st.settings.groupLink;
            return { id: b.id, text: b.text, type: 'url', url };
        }
        return { id: b.value || b.id, text: b.text, type: 'reply' };
    });

    const sent = await sendWaInteractive(jid, {
        body: (st.messages.lock || '🔒 ACESSO RESTRITO').replace(/{store}/g, st.settings.storeName),
        footer: st.messages.lockFooter || '',
        buttons
    });

    pendingLocks[user.number] = { jid, key: sent?.key, timestamp: Date.now() };
    delete verifiedUsers[user.number];
}

async function sendUnlockedAndWelcome(jid, user) {
    const st = ensureP3State(db.getState());
    const pending = pendingLocks[user.number];

    if (pending?.key) {
        try {
            await sock.sendMessage(jid, {
                text: st.messages.unlocked || '✅ ACESSO REALIZADO COM SUCESSO!',
                edit: pending.key
            });
        } catch (e) {}
        delete pendingLocks[user.number];
    }

    verifiedUsers[user.number] = { jid, verifiedAt: Date.now() };
    await sendMainWelcome(jid, user);
}

async function sendMainWelcome(jid, user) {
    const st = ensureP3State(db.getState());
    const text = (st.messages.welcome || '🎉 BEM-VINDO(A) À {store}!')
        .replace(/{store}/g, st.settings.storeName)
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, money(user.balance));

    const buttons = (st.buttons.main || []).map(b => ({
        id: b.value || b.id,
        text: b.text,
        type: b.type === 'url' ? 'url' : 'reply',
        url: b.value
    }));

    await sendWaInteractive(jid, { body: text, buttons });
}

async function sendPixMenu(jid, user) {
    const st = pixService.ensurePixState(db.getState());
    const buttons = (st.settings.pixPresetValues || []).map(v => ({
        id: `pix_val_${v}`,
        text: `💠 PIX R$ ${money(v)}`,
        type: 'reply'
    }));
    buttons.push({ id: 'pix_custom', text: '💠 Digite outro valor', type: 'reply' });
    buttons.push({ id: 'main_back', text: '🏠 Menu Principal', type: 'reply' });

    await sendWaInteractive(jid, {
        body: st.messages.pixMenu || '💸 MENU DE OPÇÕES DE PIX',
        buttons
    });
}

async function startPixFlow(jid, user, amount) {
    const st = pixService.ensurePixState(db.getState());
    const min = Number(st.settings.pixMin || 5);
    const max = Number(st.settings.pixMax || 500);

    if (isNaN(amount) || amount < min) {
        await waBridge.sendText(jid, (st.messages.pixLimitMin || '⚠️ Valor abaixo do mínimo: R$ {min}').replace(/{min}/g, money(min)));
        return;
    }
    if (amount > max) {
        await waBridge.sendText(jid, (st.messages.pixLimitMax || '⚠️ Valor acima do máximo: R$ {max}').replace(/{max}/g, money(max)));
        return;
    }

    const loading = await waBridge.sendText(jid, st.messages.pixGenerating || '⏳ Gerando pagamento, aguarde...');
    const res = await pixService.createPixCharge(user, amount);

    if (res.pendingExists) {
        const p = res.payment;
        const txt = (st.messages.pixPending || '⚠️ PAGAMENTO PENDENTE!')
            .replace(/{txid}/g, p.id)
            .replace(/{amount}/g, money(p.amount));
        await sock.sendMessage(jid, { text: txt, edit: loading.key }).catch(() => waBridge.sendText(jid, txt));
        await sendWaInteractive(jid, {
            body: `🆔 ID: ${p.id}\n💰 Valor: R$ ${money(p.amount)}`,
            buttons: [{ id: `copy_pix_${p.id}`, text: '📋 Copiar PIX anterior', type: 'reply' }]
        });
        return;
    }

    const p = res.payment;
    const details = (st.messages.pixDetails || '💰 PIX R$ {amount}')
        .replace(/{txid}/g, p.id)
        .replace(/{amount}/g, money(p.amount))
        .replace(/{expiry}/g, pixService.formatExpiry(p.expiresAt))
        .replace(/{expire}/g, String(st.settings.pixExpireMinutes || 30));

    await sock.sendMessage(jid, { text: details, edit: loading.key }).catch(() => waBridge.sendText(jid, details));

    try {
        const qrBuf = await pixService.generateQrBuffer(p.qrCode);
        await sock.sendMessage(jid, { image: qrBuf, caption: details });
    } catch (e) {}

    await sendWaInteractive(jid, {
        body: `🔑 *Código PIX:*\n\`${p.qrCode}\``,
        buttons: [
            { id: `copy_pix_${p.id}`, text: '📋 Copiar código PIX', type: 'reply' },
            { id: 'main_pix', text: '💸 Menu PIX', type: 'reply' }
        ]
    });
}

async function sendCatalog(jid, user, page = 0) {
    const st = db.getState();
    const products = (st.products || []).filter(p => p.active);
    const perPage = 5;
    const totalPages = Math.max(1, Math.ceil(products.length / perPage));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const slice = products.slice(safePage * perPage, safePage * perPage + perPage);

    let txt = `💎 *ASSINATURAS PREMIUM* (Página ${safePage + 1}/${totalPages})\n\n`;
    if (!slice.length) txt += 'Nenhum produto disponível no momento.';

    const buttons = [];
    for (const p of slice) {
        const stock = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
        txt += `*${p.name}*\n💰 R$ ${money(p.price)} | 📦 Estoque: ${stock}\n\n`;
        buttons.push({ id: `prod_view_${p.id}`, text: `🛍️ ${p.name.slice(0, 18)}`, type: 'reply' });
    }

    if (safePage > 0) buttons.push({ id: `catalog_page_${safePage - 1}`, text: '⬅️ Anterior', type: 'reply' });
    if (safePage < totalPages - 1) buttons.push({ id: `catalog_page_${safePage + 1}`, text: 'Próxima ➡️', type: 'reply' });
    buttons.push({ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' });

    await sendWaInteractive(jid, { body: txt, buttons });
}

async function sendProductDetails(jid, user, productId) {
    const st = db.getState();
    const p = (st.products || []).find(x => String(x.id) === String(productId));
    if (!p || !p.active) return waBridge.sendText(jid, '❌ Produto indisponível.');

    const stock = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
    const txt = (st.messages.productDetails || '🛍️ {product}\n💰 R$ {price}\n📦 Estoque: {stock}')
        .replace(/{product}/g, p.name)
        .replace(/{price}/g, money(p.price))
        .replace(/{balance}/g, money(user.balance))
        .replace(/{stock}/g, String(stock));

    productSelections[user.number] = { productId: p.id, step: 'view' };

    await sendWaInteractive(jid, {
        body: txt,
        buttons: [
            { id: `prod_buy_${p.id}`, text: '🛒 Comprar', type: 'reply' },
            { id: 'main_pix', text: '💸 Adicionar Saldo', type: 'reply' },
            { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
        ]
    });
}

async function confirmProductPurchase(jid, user, productId) {
    const st = db.getState();
    const p = (st.products || []).find(x => String(x.id) === String(productId));
    if (!p) return waBridge.sendText(jid, '❌ Produto não encontrado.');

    const stock = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
    if (stock <= 0) return waBridge.sendText(jid, '❌ Produto sem estoque no momento.');

    if (Number(user.balance) < Number(p.price)) {
        const txt = (st.messages.insufficientBalance || '❌ SALDO INSUFICIENTE')
            .replace(/{balance}/g, money(user.balance))
            .replace(/{price}/g, money(p.price));
        await sendWaInteractive(jid, {
            body: txt,
            buttons: [
                { id: 'main_pix', text: '💸 Adicionar Saldo', type: 'reply' },
                { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
            ]
        });
        return;
    }

    const txt = (st.messages.purchaseConfirm || '🛍️ CONFIRMAÇÃO DO PEDIDO')
        .replace(/{product}/g, p.name)
        .replace(/{price}/g, money(p.price))
        .replace(/{balance}/g, money(user.balance));

    productSelections[user.number] = { productId: p.id, step: 'confirm' };

    await sendWaInteractive(jid, {
        body: txt,
        buttons: [
            { id: `prod_confirm_${p.id}`, text: '✅ Confirmar compra', type: 'reply' },
            { id: `prod_cancel_${p.id}`, text: '❌ Cancelar', type: 'reply' }
        ]
    });
}

async function executeProductPurchase(jid, user, productId) {
    const st = db.getState();
    const p = (st.products || []).find(x => String(x.id) === String(productId));
    if (!p) return;

    const freshUser = db.getOrCreateUser(user.id);
    if (Number(freshUser.balance) < Number(p.price)) {
        return confirmProductPurchase(jid, freshUser, productId);
    }

    // Baixa atômica de estoque
    const invIndex = (st.inventory || []).findIndex(i => String(i.productId) === String(p.id) && !i.sold);
    if (invIndex === -1) {
        return waBridge.sendText(jid, '❌ Estoque esgotado durante a compra.');
    }
    const invItem = st.inventory[invIndex];
    invItem.sold = true;
    invItem.buyerId = freshUser.id;
    invItem.soldAt = Date.now();

    freshUser.balance = Number((Number(freshUser.balance) - Number(p.price)).toFixed(2));

    const purchase = {
        id: 'buy_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
        userId: freshUser.id,
        productId: p.id,
        productName: p.name,
        price: Number(p.price),
        inventoryId: invItem.id,
        activationLink: p.activationLink || '',
        email: invItem.email,
        password: invItem.password,
        createdAt: Date.now()
    };
    st.purchases.unshift(purchase);

    st.transactions.unshift({
        id: 'tx_' + Date.now(),
        userId: freshUser.id,
        type: 'purchase',
        amount: p.price,
        description: `Compra: ${p.name}`,
        createdAt: Date.now()
    });

    // Comissão de associado
    if (st.settings.referralEnabled && freshUser.referrer) {
        const refUser = st.users[freshUser.referrer];
        if (refUser && refUser.id !== freshUser.id) {
            const pct = Number(st.settings.referralPercent || 10);
            const commVal = Number((Number(p.price) * (pct / 100)).toFixed(2));
            if (commVal > 0) {
                if (!Array.isArray(st.commissions)) st.commissions = [];
                st.commissions.unshift({
                    id: 'comm_' + Date.now(),
                    userId: refUser.id,
                    amount: commVal,
                    sourcePurchaseId: purchase.id,
                    converted: false,
                    createdAt: Date.now()
                });
            }
        }
    }

    db.save();
    db.logAudit('system', 'PURCHASE', `${freshUser.id} comprou ${p.name} por R$ ${p.price}`);

    const successTxt = (st.messages.purchaseSuccess || '🎉 COMPRA REALIZADA COM SUCESSO!')
        .replace(/{product}/g, p.name)
        .replace(/{price}/g, money(p.price))
        .replace(/{balance}/g, money(freshUser.balance))
        .replace(/{store}/g, st.settings.storeName);

    const buttons = [];
    if (p.activationLink) buttons.push({ id: `prod_activate_${purchase.id}`, text: '🔗 Ativar produto', type: 'reply' });
    buttons.push({ id: `prod_creds_${purchase.id}`, text: '🔐 Ver credenciais', type: 'reply' });
    buttons.push({ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' });

    await sendWaInteractive(jid, { body: successTxt, buttons });

    // Notifica no Grupo
    try { await notifyPurchaseInGroup(waBridge, freshUser, p); } catch (e) {}
}

// ---- PDF DE COMPRAS ----
function generatePurchasesPDF(user) {
    return new Promise((resolve, reject) => {
        try {
            const st = db.getState();
            const buys = (st.purchases || []).filter(p => String(p.userId) === String(user.id));
            const doc = new PDFDocument({ margin: 40 });
            const chunks = [];
            doc.on('data', c => chunks.push(c));
            doc.on('end', () => resolve(Buffer.concat(chunks)));

            doc.fontSize(18).text(`${st.settings.storeName} — Histórico de Compras`, { align: 'center' });
            doc.moveDown();
            doc.fontSize(11).text(`Usuário: ${user.name} (${user.number})`);
            doc.text(`Saldo atual: R$ ${money(user.balance)}`);
            doc.text(`Data do relatório: ${new Date().toLocaleString('pt-BR')}`);
            doc.moveDown();

            if (!buys.length) {
                doc.text('Nenhuma compra registrada.');
            } else {
                buys.forEach((b, i) => {
                    doc.fontSize(12).text(`${i + 1}. ${b.productName} — R$ ${money(b.price)}`);
                    doc.fontSize(10).text(`   Data: ${new Date(b.createdAt).toLocaleString('pt-BR')}`);
                    doc.text(`   Status: Entregue`);
                    if (b.email) doc.text(`   E-mail: ${b.email}`);
                    if (b.password) doc.text(`   Senha: ${b.password}`);
                    doc.moveDown(0.5);
                });
            }
            doc.end();
        } catch (e) { reject(e); }
    });
}

// ---- ÁREA DE ASSOCIADOS / CONTA ----
async function sendAccount(jid, user) {
    const st = db.getState();
    const text = (st.messages.account || '📋 SUA CONTA')
        .replace(/{name}/g, user.name || 'Cliente')
        .replace(/{tgid}/g, user.telegramId || '-')
        .replace(/{number}/g, user.number)
        .replace(/{ref}/g, user.referrer || '-')
        .replace(/{role}/g, 'Cliente')
        .replace(/{balance}/g, money(user.balance))
        .replace(/{bonus}/g, money(user.bonus));

    await sendWaInteractive(jid, {
        body: text,
        buttons: [
            { id: 'account_buys', text: '🛍️ Minhas Compras', type: 'reply' },
            { id: 'account_bonus', text: '💎 Resgatar Bônus', type: 'reply' },
            { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
        ]
    });
}

async function sendAssociateArea(jid, user) {
    const st = ensureP3State(db.getState());
    const botUser = (st.settings.telegramLink || '').split('/').pop() || 'SEU_BOT';
    const refLink = `https://t.me/${botUser}?start=ref_${user.id}`;
    const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
    const totalComm = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);

    const text = (st.messages.associate || '🤝 ÁREA DE ASSOCIADOS')
        .replace(/{link}/g, refLink)
        .replace(/{commission}/g, money(totalComm));

    await sendWaInteractive(jid, {
        body: text,
        buttons: [
            { id: `copy_ref_${user.id}`, text: '🔗 Copiar Link', type: 'reply' },
            { id: 'assoc_convert', text: '💰 Converter Comissão', type: 'reply' },
            { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
        ]
    });
}

// ---- TRATAMENTO DE MENSAGENS WHATSAPP ----
async function handleIncomingMessage(msg) {
    const jid = msg.key.remoteJid;
    if (!jid || jid === 'status@broadcast' || jid.endsWith('@g.us') || msg.key.fromMe) return;

    const content = normalizeMessageContent(msg.message);
    if (!content) return;

    const number = cleanNumber(msg.key.senderPn) || cleanNumber(msg.key.remoteJidAlt) || cleanNumber(jid);
    const user = db.getOrCreateUser(number, msg.pushName || '');
    user.name = user.name || msg.pushName || `Cliente ${number.slice(-4)}`;
    const st = ensureP3State(db.getState());

    if (user.banned) return;

    // Verifica manutenção (admins não bloqueia)
    if (st.settings.maintenance) {
        await waBridge.sendText(jid, st.messages.maintenanceText || '🛠️ Estamos em manutenção. Voltamos em breve!');
        return;
    }

    const btnId = extractButtonId(msg);
    const text = (content.conversation || content.extendedTextMessage?.text || '').trim();
    const lower = text.toLowerCase();

    // Antiflood (isento para /pix)
    const isLegit = lower.startsWith('/pix');
    const fl = checkAntiflood(number, isLegit);
    if (fl.blocked) {
        const msgFlood = (st.messages.floodBlock || '🚫 BLOQUEADO TEMPORARIAMENTE {time}')
            .replace(/{time}/g, fl.remaining);
        await waBridge.sendText(jid, msgFlood);
        return;
    }

    // Verifica se precisa estar nos canais/grupos
    const needsCheck = !verifiedUsers[number] || !!pendingLocks[number];
    const shouldCheckNow = needsCheck || btnId === 'verify_join' || ['oi', 'menu', '/start', 'start'].includes(lower);

    if (shouldCheckNow) {
        const status = await checkMembership(number, true);
        if (!status.ok) {
            if (btnId === 'verify_join' || !pendingLocks[number] || Date.now() - pendingLocks[number].timestamp > 20000) {
                await sendLockMessage(jid, user);
            }
            return;
        } else {
            if (!verifiedUsers[number] || pendingLocks[number]) {
                await sendUnlockedAndWelcome(jid, user);
                return;
            }
        }
    }

    // Botões
    if (btnId) {
        if (btnId === 'verify_join') {
            await sendLockMessage(jid, user);
            return;
        }
        if (btnId === 'main_menu' || btnId === 'main_back') {
            await sendMainWelcome(jid, user);
            return;
        }
        if (btnId === 'main_pix' || btnId === 'btn_add_balance') {
            await sendPixMenu(jid, user);
            return;
        }
        if (btnId === 'pix_custom') {
            customerStates[number] = { action: 'await_pix_value', expiresAt: Date.now() + 80000 };
            const ask = (st.messages.pixCustomAsk || '💰 Informe o valor entre R$ {min} e R$ {max}')
                .replace(/{min}/g, money(st.settings.pixMin))
                .replace(/{max}/g, money(st.settings.pixMax));
            await sendWaInteractive(jid, {
                body: ask,
                buttons: [{ id: 'pix_cancel_custom', text: '❌ Cancelar', type: 'reply' }]
            });
            return;
        }
        if (btnId === 'pix_cancel_custom') {
            delete customerStates[number];
            await waBridge.sendText(jid, st.messages.pixCancel || '❌ RECARGA CANCELADA!');
            return;
        }
        if (btnId.startsWith('pix_val_')) {
            const val = parseFloat(btnId.replace('pix_val_', ''));
            await startPixFlow(jid, user, val);
            return;
        }
        if (btnId.startsWith('copy_pix_')) {
            const payId = btnId.replace('copy_pix_', '');
            const p = (st.payments || []).find(x => String(x.id) === String(payId));
            if (p) await waBridge.sendText(jid, `\`${p.qrCode}\``);
            return;
        }
        if (btnId === 'main_catalog' || btnId === 'btn_catalog') {
            await sendCatalog(jid, user, 0);
            return;
        }
        if (btnId.startsWith('catalog_page_')) {
            const page = parseInt(btnId.replace('catalog_page_', ''), 10) || 0;
            await sendCatalog(jid, user, page);
            return;
        }
        if (btnId.startsWith('prod_view_')) {
            const pid = btnId.replace('prod_view_', '');
            await sendProductDetails(jid, user, pid);
            return;
        }
        if (btnId.startsWith('prod_buy_')) {
            const pid = btnId.replace('prod_buy_', '');
            await confirmProductPurchase(jid, user, pid);
            return;
        }
        if (btnId.startsWith('prod_cancel_')) {
            await waBridge.sendText(jid, (st.messages.purchaseCancel || '❌ COMPRA CANCELADA!').replace(/{balance}/g, money(user.balance)));
            await sendMainWelcome(jid, user);
            return;
        }
        if (btnId.startsWith('prod_confirm_')) {
            const pid = btnId.replace('prod_confirm_', '');
            await executeProductPurchase(jid, user, pid);
            return;
        }
        if (btnId.startsWith('prod_activate_')) {
            const buyId = btnId.replace('prod_activate_', '');
            const b = (st.purchases || []).find(x => String(x.id) === String(buyId) && String(x.userId) === String(user.id));
            if (b?.activationLink) {
                await sendWaInteractive(jid, {
                    body: `🔗 *Ativar ${b.productName}*\n\nClique no botão abaixo para acessar a ativação:`,
                    buttons: [{ id: `open_${b.id}`, text: '🔗 Abrir Ativação', type: 'url', url: b.activationLink }]
                });
            } else {
                await waBridge.sendText(jid, '❌ Link de ativação indisponível.');
            }
            return;
        }
        if (btnId.startsWith('prod_creds_')) {
            const buyId = btnId.replace('prod_creds_', '');
            const b = (st.purchases || []).find(x => String(x.id) === String(buyId) && String(x.userId) === String(user.id));
            if (b) {
                const txt = (st.messages.credentials || '🔐 CREDENCIAIS DO PRODUTO\n📦 {product}\n📧 {email}\n🔑 {pass}')
                    .replace(/{product}/g, b.productName)
                    .replace(/{email}/g, b.email || '-')
                    .replace(/{pass}/g, b.password || '-');
                await waBridge.sendText(jid, txt);
            }
            return;
        }
        if (btnId === 'main_account' || btnId === 'btn_account') {
            await sendAccount(jid, user);
            return;
        }
        if (btnId === 'account_buys') {
            try {
                const pdf = await generatePurchasesPDF(user);
                await waBridge.sendDocument(jid, pdf, `compras_${user.number}.pdf`, 'application/pdf', '🛍️ Histórico de Compras');
            } catch (e) {
                await waBridge.sendText(jid, '❌ Erro ao gerar PDF.');
            }
            return;
        }
        if (btnId === 'account_bonus') {
            const timeout = Number(st.settings.bonusTimeoutSeconds || 80);
            customerStates[number] = { action: 'await_bonus_value', expiresAt: Date.now() + timeout * 1000 };
            await sendWaInteractive(jid, {
                body: `💎 *RESGATAR BÔNUS*\n\n⏳ Você possui R$ ${money(user.bonus)} em bônus.\nInforme a quantidade que deseja converter em saldo.\n\nVocê tem ${timeout} segundos para responder.`,
                buttons: [{ id: 'bonus_cancel', text: '❌ Cancelar', type: 'reply' }]
            });
            return;
        }
        if (btnId === 'bonus_cancel') {
            delete customerStates[number];
            await waBridge.sendText(jid, `❌ Resgate cancelado. Bônus atual: R$ ${money(user.bonus)}`);
            return;
        }
        if (btnId === 'main_associate' || btnId === 'btn_associate') {
            await sendAssociateArea(jid, user);
            return;
        }
        if (btnId.startsWith('copy_ref_')) {
            const botUser = (st.settings.telegramLink || '').split('/').pop() || 'SEU_BOT';
            await waBridge.sendText(jid, `🔗 Seu link de indicação:\nhttps://t.me/${botUser}?start=ref_${user.id}`);
            return;
        }
        if (btnId === 'assoc_convert') {
            const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
            const total = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);
            if (total <= 0) return waBridge.sendText(jid, '💵 Você não possui comissões disponíveis.');
            customerStates[number] = { action: 'confirm_convert_commission', total };
            await sendWaInteractive(jid, {
                body: `💰 *CONVERSÃO DE COMISSÕES*\n\nDeseja converter R$ ${money(total)} em saldo?`,
                buttons: [
                    { id: 'assoc_convert_yes', text: '✅ Confirmar', type: 'reply' },
                    { id: 'assoc_convert_no', text: '❌ Cancelar', type: 'reply' }
                ]
            });
            return;
        }
        if (btnId === 'assoc_convert_no') {
            delete customerStates[number];
            await waBridge.sendText(jid, '❌ Conversão cancelada.');
            return;
        }
        if (btnId === 'assoc_convert_yes') {
            const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
            const total = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);
            if (total <= 0) return waBridge.sendText(jid, '💵 Nenhuma comissão disponível.');
            commissions.forEach(c => { c.converted = true; c.convertedAt = Date.now(); });
            const before = Number(user.balance);
            user.balance = Number((before + total).toFixed(2));
            db.save();
            db.logAudit('system', 'CONVERT_COMMISSION', `${user.id} R$ ${total}`);
            await waBridge.sendText(jid,
                `🎉 *SALDO CONVERTIDO COM SUCESSO!*\n\n💰 Valor convertido: R$ ${money(total)}\n👛 Saldo anterior: R$ ${money(before)}\n💳 Saldo atual: R$ ${money(user.balance)}`
            );
            return;
        }
        if (btnId === 'main_support' || btnId === 'btn_support') {
            await sendWaInteractive(jid, {
                body: st.messages.supportText || '🆘 CENTRAL DE ATENDIMENTO',
                buttons: [{ id: 'open_support', text: '💬 Falar com Suporte', type: 'url', url: st.settings.supportLink || 'https://t.me/suporte' }]
            });
            return;
        }
        if (btnId === 'main_premium' || btnId === 'btn_premium') {
            await sendCatalog(jid, user, 0);
            return;
        }
        return;
    }

    // Comandos de texto
    if (['oi', 'olá', 'ola', 'menu', '/menu', '/start', 'start'].includes(lower)) {
        await sendMainWelcome(jid, user);
        return;
    }

    const pixMatch = lower.match(/^\/pix\s+([\d.,]+)$/i);
    if (pixMatch) {
        const amount = parseFloat(pixMatch[1].replace(',', '.'));
        await startPixFlow(jid, user, amount);
        return;
    }

    // Estados aguardando resposta (valor PIX personalizado / bônus)
    const cst = customerStates[number];
    if (cst) {
        if (cst.expiresAt && Date.now() > cst.expiresAt) {
            delete customerStates[number];
            await waBridge.sendText(jid, `⏰ SOLICITAÇÃO EXPIRADA!`);
            return;
        }
        if (cst.action === 'await_pix_value') {
            const val = parseFloat(text.replace(',', '.'));
            if (isNaN(val) || val <= 0) return waBridge.sendText(jid, '❌ Valor inválido.');
            delete customerStates[number];
            await startPixFlow(jid, user, val);
            return;
        }
        if (cst.action === 'await_bonus_value') {
            const val = parseFloat(text.replace(',', '.'));
            if (isNaN(val) || val <= 0) return waBridge.sendText(jid, '❌ Valor inválido.');
            if (val > Number(user.bonus)) {
                return waBridge.sendText(jid, `⚠️ SALDO INSUFICIENTE!\n💎 Seu bônus atual: R$ ${money(user.bonus)}`);
            }
            delete customerStates[number];
            const before = Number(user.balance);
            user.bonus = Number((Number(user.bonus) - val).toFixed(2));
            user.balance = Number((before + val).toFixed(2));
            db.save();
            await waBridge.sendText(jid,
                `🎉 *BÔNUS CONVERTIDO!*\n\n💰 Valor convertido: R$ ${money(val)}\n👛 Saldo anterior: R$ ${money(before)}\n💳 Saldo atual: R$ ${money(user.balance)}`
            );
            return;
        }
    }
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

        sock.ev.on('group-participants.update', async (update) => {
            const { id: groupJid, participants, action } = update;
            delete metadataCache[groupJid];
            const st = ensureP3State(db.getState());
            if (groupJid !== st.settings.groupJid && groupJid !== st.settings.channelJid) return;

            for (const p of participants || []) {
                const ids = participantIds(p);
                let num = '';
                for (const id of ids) {
                    const n = cleanNumber(id);
                    if (n && n.length >= 10) { num = n; break; }
                }
                if (!num) continue;

                if (action === 'add') {
                    const status = await checkMembership(num, true);
                    if (status.ok) {
                        const targetJid = pendingLocks[num]?.jid || `${num}@s.whatsapp.net`;
                        const user = db.getOrCreateUser(num);
                        await sendUnlockedAndWelcome(targetJid, user);
                    }
                }
                if (action === 'remove') {
                    delete verifiedUsers[num];
                    const targetJid = pendingLocks[num]?.jid || `${num}@s.whatsapp.net`;
                    const user = db.getOrCreateUser(num);
                    await sendLockMessage(targetJid, user);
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
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID,
                        `🔑 *Código de Pareamento:* \`${code}\`\n\nDigite no WhatsApp em *Aparelhos Conectados > Conectar com número de telefone*`,
                        { parse_mode: 'Markdown' }
                    );
                } catch (err) {
                    pairingCodeRequested = false;
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro ao gerar código: ${err.message}`);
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
        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro na conexão: ${err.message}`);
    }
}

// ---- MONITOR DE ESTOQUE (NOTIFICA CANAL AUTOMATICAMENTE) ----
function startStockMonitor() {
    setInterval(async () => {
        if (!isConnected || !sock) return;
        const st = ensureP3State(db.getState());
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
app.get('/', (req, res) => res.send(`DOGUINHA STORE rodando. WhatsApp: ${isConnected}`));
app.get('/health', (req, res) => res.status(200).send('OK'));

app.post('/webhook/mercadopago', async (req, res) => {
    try {
        const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.body?.id;
        const st = pixService.ensurePixState(db.getState());
        if (paymentId && st.settings.pixToken) {
            const p = (st.payments || []).find(x => String(x.id) === String(paymentId));
            if (p && p.real) {
                const r = await axios.get(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
                    headers: { Authorization: `Bearer ${st.settings.pixToken}` },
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

app.listen(PORT, () => console.log(`Servidor na porta ${PORT}`));

// ---- INICIALIZAÇÃO ----
(async () => {
    await db.initDB();
    await bot.launch();
    console.log('Bot Telegram + Painéis 1, 2 e 3 iniciados.');

    pixService.startPixLoop(waBridge.sendText, bot.telegram);
    startCampaignLoop(waBridge);
    startStockMonitor();

    // Snapshot inicial de estoque para não notificar na subida
    const st = ensureP3State(db.getState());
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
