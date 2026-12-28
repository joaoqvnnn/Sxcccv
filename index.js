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

const { Telegraf, Markup } = require('telegraf');
const pino = require('pino');
const express = require('express');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const crypto = require('crypto');
const QRCode = require('qrcode');

// ---- CONFIGURAÇÕES ----
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.AUTH_DIR || 'auth_info_baileys';
const DB_FILE = process.env.DB_FILE || 'database.json';

// ---- BANCO DE DADOS JSON ----
const defaultDB = {
    config: {
        storeName: 'DOGUINHA STORE',
        telegramLink: 't.me/aurora_digital_bot',
        welcomeText:
            '🎉 *BEM-VINDO(A) À {store}!*\n' +
            '━━━━━━━━━━━━━━━━━━━━\n' +
            '👤 *NÚMERO:* {number}\n' +
            '💰 *SALDO:* R$ {balance}\n' +
            '━━━━━━━━━━━━━━━━━━━━\n' +
            '🚀 *STREAMINGS COM PREÇO DE REVENDA!*\n\n' +
            'Tenha acesso a contas de diversos serviços com preços especiais para uso próprio ou revenda. 💰\n\n' +
            '⚠️ *Reembolso somente em saldo no bot.*\n\n' +
            '🤖 *CONHEÇA NOSSO BOT NO TELEGRAM TAMBÉM:*\n' +
            '🔗 {telegramLink}',
        mainButtons: [
            { id: 'btn_add_balance', text: '💸 Adicionar Saldo' },
            { id: 'btn_premium', text: '🛍️ Assinaturas Premium' },
            { id: 'btn_account', text: '👤 Minha conta' },
            { id: 'btn_associate', text: '💼 Area do Associado' },
            { id: 'btn_support', text: '🆘 Contato do Suporte' },
            { id: 'btn_creator', text: '👨‍💻 Criador do Bot' }
        ],
        pixMenuText:
            '💸 *MENU DE OPÇÕES DE PIX* 💸\n\n' +
            'Escolha um dos valores disponíveis para recarregar sua conta ou selecione "Digite outro valor" para inserir um valor personalizado.',
        pixCustomGuideText:
            '💰 *DESEJA ADICIONAR SALDO? RECARREGAR VIA PIX?*\n\n' +
            'Vou te ensinar! Confira os exemplos abaixo:\n\n' +
            '💸 *Para adicionar R$ 8,00, digite:*\n' +
            '/pix 8\n\n' +
            '💸 *Para adicionar R$ 15,00, digite:*\n' +
            '/pix 15\n\n' +
            '💸 *Para adicionar R$ 20,00, digite:*\n' +
            '/pix 20\n\n' +
            'Escolha o valor desejado e recarregue sua conta de forma rápida e segura! 🚀',
        pixCustomButtonText: '💠 Digite outro valor',
        pixPresetValues: [5, 8, 20],
        pixPresetPrefix: '💠 PIX R$ *{value}*',
        generatingPixText: '⏳ *Gerando PIX...*\n\nAguarde um momento! 💰',
        pixDetailsText:
            '💰 *ADICIONAR SALDO COM PIX AUTOMÁTICO* 💎\n\n' +
            '⚠️ Você está prestes a adicionar saldo ao bot!\n\n' +
            'Escaneie o *QR Code* acima ou utilize o código PIX enviado abaixo.\n\n' +
            'O PIX expira em *30 minutos*, pague dentro do prazo.\n\n' +
            'O saldo será creditado em até *1 minuto* após o pagamento.\n\n' +
            '⚠️ *ADICIONE APENAS O QUE FOR USAR!*\n' +
            '_Não realizamos reembolsos._\n\n' +
            '━━━━━━━━━━(✳)\n' +
            '🆔 *ID da Compra:* {txid}\n' +
            '💰 *Valor:* R$ {amount}\n' +
            '📅 *Vencimento:* {expiry}\n' +
            '━━━━━━━━━━(✳)\n\n' +
            '🔑 *O código PIX foi enviado abaixo para facilitar o pagamento!*',
        approvedText:
            '✅ *Pagamento aprovado com sucesso!*\n\n' +
            '💰 Valor adicionado: R$ {amount}\n' +
            '💳 Novo saldo: R$ {balance}\n\n' +
            'Obrigado pela preferência! 💜',
        accountText:
            '👤 *MINHA CONTA*\n\n' +
            '📱 Número: {number}\n' +
            '💰 Saldo: R$ {balance}\n' +
            '🆔 ID: {id}',
        supportText: '🆘 *Suporte*\n\nFale com nosso suporte clicando no link ou enviando mensagem.',
        associateText: '💼 *ÁREA DO ASSOCIADO*\n\nEm breve seus dados de revenda aparecerão aqui.',
        creatorText: '👨‍💻 *Criador do Bot*\n\nDesenvolvido para gestão automática de vendas.',
        premiumText: '🛍️ *ASSINATURAS PREMIUM*\n\nUse o saldo para adquirir seus streamings.',
        mercadoPagoToken: '',
        mpPayerEmail: 'cliente@email.com',
        mpWebhookUrl: ''
    },
    users: {},
    pendingPayments: {}
};

let db = JSON.parse(JSON.stringify(defaultDB));

function loadDB() {
    if (fs.existsSync(DB_FILE)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
            db = {
                config: { ...defaultDB.config, ...(parsed.config || {}) },
                users: parsed.users || {},
                pendingPayments: parsed.pendingPayments || {}
            };
        } catch (e) {
            console.error('[DB] Erro ao carregar, usando padrão:', e.message);
        }
    }
}
function saveDB() {
    try {
        fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
    } catch (e) {
        console.error('[DB] Erro ao salvar:', e.message);
    }
}
loadDB();

function fmtMoney(v) {
    return Number(v || 0).toFixed(2).replace('.', ',');
}

function cleanNumber(raw) {
    return String(raw || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function getOrCreateUser(jidOrNumber) {
    const number = cleanNumber(jidOrNumber);
    const key = number || 'unknown';
    if (!db.users[key]) {
        db.users[key] = {
            number: key,
            jid: key.includes('@') ? jidOrNumber : `${key}@s.whatsapp.net`,
            balance: 1.00, // igual ao print (R$ 1,00 inicial) — pode alterar no painel
            id: 'USR' + Math.floor(1000 + Math.random() * 9000),
            createdAt: Date.now()
        };
        saveDB();
    }
    return db.users[key];
}

// ---- ESTADO GLOBAL ----
const bot = new Telegraf(TELEGRAM_BOT_TOKEN, { handlerTimeout: 15000 });
let sock = null;
let isConnected = false;
let connGeneration = 0;
let pendingPairNumber = null;
let pairingCodeRequested = false;
let reconnectTimer = null;
let paymentTimer = null;
let lastPairingAttempt = 0;
const PAIRING_COOLDOWN_MS = 10 * 60 * 1000;
const adminState = {}; // chatId -> { action, meta }

bot.catch((err, ctx) => console.error('[TG-ERR]', err?.message || err));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e?.message || e));
process.on('unhandledRejection', (r) => console.error('[unhandledRejection]', r?.message || r));

// ---- HELPERS BAILEYS ----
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

    const msg = proto.Message.InteractiveMessage.create({
        body: { text: body },
        footer: { text: footer || '' },
        nativeFlowMessage: { buttons: nativeButtons, messageParamsJson: '' }
    });

    if (title) {
        msg.header = { title, hasMediaAttachment: false };
    }
    return msg;
}

async function sendInteractive(jid, opts, quoted = null) {
    if (!sock) throw new Error('WhatsApp não conectado');
    const interactiveMessage = buildInteractiveMessage(opts);
    const msg = generateWAMessageFromContent(jid, { interactiveMessage }, { userJid: sock.user.id });
    if (msg.message?.interactiveMessage) msg.message.interactiveMessage.messageVersion = 1;

    const options = {
        messageId: msg.key.id,
        additionalNodes: [getBizNode()]
    };
    if (quoted) options.quoted = quoted;

    await sock.relayMessage(jid, msg.message, options);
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

// ---- FLUXO WHATSAPP (IGUAL AOS PRINTS) ----
async function sendMainWelcome(jid, user, quoted = null) {
    const c = db.config;
    const text = c.welcomeText
        .replace(/{store}/g, c.storeName)
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, fmtMoney(user.balance))
        .replace(/{telegramLink}/g, c.telegramLink);

    const buttons = c.mainButtons.map(b => ({
        type: 'quick_reply',
        id: b.id,
        text: b.text
    }));

    await sendInteractive(jid, {
        body: text,
        buttons
    }, quoted);
}

async function sendPixMenu(jid, user, quoted = null) {
    const c = db.config;
    const buttons = c.pixPresetValues.map(v => ({
        type: 'quick_reply',
        id: `pix_val_${v}`,
        text: c.pixPresetPrefix.replace('{value}', fmtMoney(v))
    }));
    buttons.push({
        type: 'quick_reply',
        id: 'pix_custom',
        text: c.pixCustomButtonText
    });

    await sendInteractive(jid, {
        body: c.pixMenuText,
        buttons
    }, quoted);
}

async function sendCustomPixGuide(jid, user, quotedMsg = null, editKey = null) {
    const c = db.config;
    const text = c.pixCustomGuideText;

    // Se recebeu uma mensagem pra citar (igual print 3/4) e/ou uma chave pra editar (igual "Editada 20:08")
    if (editKey) {
        try {
            await sock.sendMessage(jid, { text, edit: editKey });
            return;
        } catch (e) {}
    }

    if (quotedMsg) {
        const sent = await sock.sendMessage(jid, { text }, { quoted: quotedMsg });
        // Também tenta editar logo em seguida para aparecer "Editada" como no print
        try {
            await sock.sendMessage(jid, { text, edit: sent.key });
        } catch (e) {}
        return sent;
    }

    const sent = await sock.sendMessage(jid, { text });
    try {
        await sock.sendMessage(jid, { text, edit: sent.key });
    } catch (e) {}
    return sent;
}

function formatExpiry(date) {
    const d = new Date(date);
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${dd}/${mm}/${yyyy}, às ${hh}:${min}:${ss}`;
}

function buildFakePixCode(amount, txid) {
    const amt = Number(amount).toFixed(2);
    return `00020126580014BR.GOV.BCB.PIX0136${txid}520400005303986540${amt.length.toString().padStart(2, '0')}${amt}5802BR5915${db.config.storeName.slice(0, 15)}6009SAO PAULO62070503***6304ABCD`;
}

async function createPixCharge(amount) {
    const c = db.config;
    const txid = String(Math.floor(100000000000 + Math.random() * 899999999999));
    const expiresAt = Date.now() + 30 * 60 * 1000;

    if (c.mercadoPagoToken) {
        try {
            const res = await axios.post('https://api.mercadopago.com/v1/payments', {
                transaction_amount: Number(amount),
                description: `Recarga ${c.storeName}`,
                payment_method_id: 'pix',
                payer: { email: c.mpPayerEmail || 'cliente@email.com' },
                external_reference: txid,
                date_of_expiration: new Date(expiresAt).toISOString().replace('Z', '-03:00'),
                ...(c.mpWebhookUrl ? { notification_url: c.mpWebhookUrl } : {})
            }, {
                headers: {
                    Authorization: `Bearer ${c.mercadoPagoToken}`,
                    'Content-Type': 'application/json',
                    'X-Idempotency-Key': crypto.randomUUID()
                },
                timeout: 15000
            });
            const d = res.data;
            const txData = d.point_of_interaction?.transaction_data || {};
            return {
                paymentId: String(d.id),
                txid: String(d.id),
                amount: Number(amount),
                qrCode: txData.qr_code || buildFakePixCode(amount, txid),
                ticketUrl: txData.ticket_url || '',
                expiresAt: d.date_of_expiration ? new Date(d.date_of_expiration).getTime() : expiresAt,
                real: true
            };
        } catch (e) {
            console.error('[MP] Erro ao gerar PIX real, usando simulação:', e.response?.data || e.message);
        }
    }

    return {
        paymentId: `SIM_${txid}`,
        txid,
        amount: Number(amount),
        qrCode: buildFakePixCode(amount, txid),
        ticketUrl: '',
        expiresAt,
        real: false
    };
}

async function startPixFlow(jid, user, amount, quotedMsg = null) {
    const c = db.config;
    const loadingMsg = await sock.sendMessage(jid, { text: c.generatingPixText }, quotedMsg ? { quoted: quotedMsg } : {});
    const loadingKey = loadingMsg.key;

    const charge = await createPixCharge(amount);

    // Salva pendência no banco
    db.pendingPayments[charge.paymentId] = {
        paymentId: charge.paymentId,
        number: user.number,
        jid,
        amount: charge.amount,
        qrCode: charge.qrCode,
        expiresAt: charge.expiresAt,
        real: charge.real,
        createdAt: Date.now()
    };
    saveDB();

    // Monta texto dos detalhes (igual print 7)
    const detailsText = c.pixDetailsText
        .replace(/{txid}/g, charge.txid)
        .replace(/{amount}/g, fmtMoney(charge.amount))
        .replace(/{expiry}/g, formatExpiry(charge.expiresAt))
        .replace(/{balance}/g, fmtMoney(user.balance));

    // EDITA a mensagem "Gerando PIX..." para os detalhes (aparece "Editada")
    try {
        await sock.sendMessage(jid, { text: detailsText, edit: loadingKey });
    } catch (e) {
        await sock.sendMessage(jid, { text: detailsText });
    }

    // Gera imagem do QR Code e envia
    try {
        const qrBuffer = await QRCode.toBuffer(charge.qrCode, { width: 600, margin: 2 });
        const caption = c.pixDetailsText
            .replace(/{txid}/g, charge.txid)
            .replace(/{amount}/g, fmtMoney(charge.amount))
            .replace(/{expiry}/g, formatExpiry(charge.expiresAt));

        await sock.sendMessage(jid, {
            image: qrBuffer,
            caption: `💰 *ADICIONAR SALDO COM PIX AUTOMÁTICO* 💎\n\nEscaneie o QR Code acima ou utilize o código PIX enviado abaixo.\n\n🆔 *ID da Compra:* ${charge.txid}\n💰 *Valor:* R$ ${fmtMoney(charge.amount)}\n📅 *Vencimento:* ${formatExpiry(charge.expiresAt)}`
        });
    } catch (e) {
        console.error('[QR] Erro ao gerar imagem QR:', e.message);
    }

    // Envia o Copia e Cola (igual print final)
    await sock.sendMessage(jid, {
        text: `🔑 *Código PIX Copia e Cola:*\n\n\`${charge.qrCode}\``
    });

    return charge;
}

async function approvePayment(paymentId) {
    const p = db.pendingPayments[paymentId];
    if (!p) return false;
    const user = getOrCreateUser(p.number);
    user.balance = Number((Number(user.balance) + Number(p.amount)).toFixed(2));
    delete db.pendingPayments[paymentId];
    saveDB();

    const text = db.config.approvedText
        .replace(/{amount}/g, fmtMoney(p.amount))
        .replace(/{balance}/g, fmtMoney(user.balance));

    try {
        await sock.sendMessage(p.jid, { text });
    } catch (e) {}
    return true;
}

// ---- POLLING MERCADO PAGO ----
function startPaymentPolling() {
    if (paymentTimer) clearInterval(paymentTimer);
    paymentTimer = setInterval(async () => {
        if (!isConnected || !sock) return;
        const c = db.config;
        for (const id of Object.keys(db.pendingPayments)) {
            const p = db.pendingPayments[id];
            if (!p) continue;
            if (Date.now() > p.expiresAt) {
                delete db.pendingPayments[id];
                saveDB();
                continue;
            }
            if (p.real && c.mercadoPagoToken) {
                try {
                    const res = await axios.get(`https://api.mercadopago.com/v1/payments/${id}`, {
                        headers: { Authorization: `Bearer ${c.mercadoPagoToken}` },
                        timeout: 10000
                    });
                    if (res.data?.status === 'approved') {
                        await approvePayment(id);
                    }
                } catch (e) {}
            }
        }
    }, 10000);
}

// ---- PROCESSAMENTO WHATSAPP ----
async function handleIncomingMessage(msg) {
    const jid = msg.key.remoteJid;
    if (!jid || jid === 'status@broadcast' || jid.endsWith('@g.us') || msg.key.fromMe) return;

    // Número real (evita LID quando senderPn está disponível)
    const realNumber = cleanNumber(msg.key.senderPn) || cleanNumber(msg.key.remoteJidAlt) || cleanNumber(jid);
    const user = getOrCreateUser(realNumber);
    user.jid = jid;

    // 1. Clique em botão
    const btnId = extractButtonId(msg);
    if (btnId) {
        if (btnId === 'btn_add_balance') {
            await sendPixMenu(jid, user, msg);
            return;
        }
        if (btnId === 'btn_account') {
            const txt = db.config.accountText
                .replace(/{number}/g, user.number)
                .replace(/{balance}/g, fmtMoney(user.balance))
                .replace(/{id}/g, user.id);
            await sock.sendMessage(jid, { text: txt }, { quoted: msg });
            return;
        }
        if (btnId === 'btn_premium') {
            await sock.sendMessage(jid, { text: db.config.premiumText }, { quoted: msg });
            return;
        }
        if (btnId === 'btn_associate') {
            await sock.sendMessage(jid, { text: db.config.associateText }, { quoted: msg });
            return;
        }
        if (btnId === 'btn_support') {
            await sock.sendMessage(jid, { text: db.config.supportText }, { quoted: msg });
            return;
        }
        if (btnId === 'btn_creator') {
            await sock.sendMessage(jid, { text: db.config.creatorText }, { quoted: msg });
            return;
        }
        if (btnId.startsWith('pix_val_')) {
            const val = parseFloat(btnId.replace('pix_val_', ''));
            if (val > 0) await startPixFlow(jid, user, val, msg);
            return;
        }
        if (btnId === 'pix_custom') {
            await sendCustomPixGuide(jid, user, msg);
            return;
        }
        return;
    }

    // 2. Texto
    const content = normalizeMessageContent(msg.message);
    if (!content) return;
    const text = (content.conversation || content.extendedTextMessage?.text || '').trim();
    if (!text) return;
    const lower = text.toLowerCase();

    if (['oi', 'olá', 'ola', 'menu', '/menu', '/start', 'start', 'menu de opções'].includes(lower)) {
        await sendMainWelcome(jid, user, msg);
        return;
    }

    // Comando /pix 8
    const pixMatch = lower.match(/^\/?pix\s+([\d.,]+)$/i);
    if (pixMatch) {
        const amount = parseFloat(pixMatch[1].replace(',', '.'));
        if (isNaN(amount) || amount < 1) {
            await sock.sendMessage(jid, { text: '❌ Valor inválido. Use por exemplo: /pix 8' }, { quoted: msg });
            return;
        }
        await startPixFlow(jid, user, amount, msg);
        return;
    }
}

// ---- CONEXÃO WHATSAPP ----
function clearAuthDir() { try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {} }

async function closeSocket() {
    connGeneration++;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (paymentTimer) { clearInterval(paymentTimer); paymentTimer = null; }
    if (sock) { try { sock.ev.removeAllListeners(); sock.end(undefined); } catch (e) {} sock = null; }
    isConnected = false;
    pairingCodeRequested = false;
}

async function startPairing(phoneNumber) {
    const now = Date.now();
    if (now - lastPairingAttempt < PAIRING_COOLDOWN_MS) {
        const rem = Math.ceil((PAIRING_COOLDOWN_MS - (now - lastPairingAttempt)) / 60000);
        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `⏳ Aguarde ${rem} min(s) antes de tentar parear novamente.`);
        return;
    }
    lastPairingAttempt = now;
    await closeSocket();
    clearAuthDir();
    pendingPairNumber = phoneNumber.replace(/\D/g, '');
    await connectToWhatsApp(pendingPairNumber);
}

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

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify' && type !== 'append') return;
            for (const msg of messages) {
                if (!msg.message) continue;
                try { await handleIncomingMessage(msg); }
                catch (e) { console.error('[MSG-ERR]', e.message); }
            }
        });

        sock.ev.on('connection.update', async (update) => {
            if (myGen !== connGeneration) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr && !pairingCodeRequested && !sock.authState.creds.registered && pendingPairNumber) {
                pairingCodeRequested = true;
                try {
                    const code = await sock.requestPairingCode(pendingPairNumber);
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, `🔑 *Código de Pareamento:* \`${code}\`\n\nDigite no WhatsApp em: *Aparelhos Conectados > Conectar com número de telefone*`, { parse_mode: 'Markdown' });
                } catch (err) {
                    pairingCodeRequested = false;
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro ao gerar código: ${err.message}`);
                }
            }

            if (connection === 'open') {
                isConnected = true;
                pairingCodeRequested = false;
                pendingPairNumber = null;
                startPaymentPolling();
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, `✅ WhatsApp conectado!\nID: ${sock.user?.id || ''}`);
            }

            if (connection === 'close') {
                isConnected = false;
                if (paymentTimer) { clearInterval(paymentTimer); paymentTimer = null; }
                const code = lastDisconnect?.error?.output?.statusCode;
                if (code === DisconnectReason.restartRequired || code === 515) {
                    reconnectTimer = setTimeout(() => { if (myGen === connGeneration) connectToWhatsApp(null); }, 1500);
                } else if ([DisconnectReason.loggedOut, 401, 403].includes(code)) {
                    clearAuthDir();
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, '⚠️ Sessão encerrada. Use o painel para conectar novamente.');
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

// ---- PAINEL ADMINISTRATIVO TELEGRAM (TUDO POR BOTÕES) ----
function mainPanelKeyboard() {
    return Markup.inlineKeyboard([
        [Markup.button.callback('🎨 Textos e Mensagens', 'panel_texts'), Markup.button.callback('🔘 Editar Botões', 'panel_buttons')],
        [Markup.button.callback('💠 Valores PIX', 'panel_pix_values'), Markup.button.callback('💳 Mercado Pago', 'panel_mp')],
        [Markup.button.callback('👥 Usuários / Saldo', 'panel_users'), Markup.button.callback('🧪 Testar Fluxo', 'panel_test')],
        [Markup.button.callback('📱 Conectar WhatsApp', 'panel_pair'), Markup.button.callback('📡 Status', 'panel_status')]
    ]);
}

function backKeyboard() {
    return Markup.inlineKeyboard([[Markup.button.callback('⬅️ Voltar ao Painel', 'panel_home')]]);
}

async function showMainPanel(ctx) {
    const text =
        `🛠️ *PAINEL ADMINISTRATIVO — ${db.config.storeName}*\n\n` +
        `📡 WhatsApp: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\n` +
        `💳 Mercado Pago: ${db.config.mercadoPagoToken ? '✅ Configurado' : '⚠️ Simulação'}\n` +
        `👥 Usuários no Banco: ${Object.keys(db.users).length}\n` +
        `💠 Valores PIX: ${db.config.pixPresetValues.map(v => 'R$ ' + fmtMoney(v)).join(' | ')}\n\n` +
        `Escolha uma opção abaixo para editar:`;
    const kb = mainPanelKeyboard();
    if (ctx.callbackQuery) {
        await ctx.editMessageText(text, { parse_mode: 'Markdown', ...kb }).catch(() => ctx.reply(text, { parse_mode: 'Markdown', ...kb }));
    } else {
        await ctx.reply(text, { parse_mode: 'Markdown', ...kb });
    }
}

const TEXT_FIELDS = {
    edit_storename: { key: 'storeName', label: '🏪 Nome da Loja' },
    edit_telegramlink: { key: 'telegramLink', label: '🔗 Link do Telegram' },
    edit_welcome: { key: 'welcomeText', label: '👋 Texto Boas-Vindas' },
    edit_pixmenu: { key: 'pixMenuText', label: '💸 Texto Menu PIX' },
    edit_pixguide: { key: 'pixCustomGuideText', label: '⌨️ Texto Digite Outro Valor' },
    edit_generating: { key: 'generatingPixText', label: '⏳ Texto Gerando PIX' },
    edit_pixdetails: { key: 'pixDetailsText', label: '🧾 Texto Detalhes PIX' },
    edit_approved: { key: 'approvedText', label: '✅ Texto Pagamento Aprovado' },
    edit_account: { key: 'accountText', label: '👤 Texto Minha Conta' },
    edit_support: { key: 'supportText', label: '🆘 Texto Suporte' },
    edit_creator: { key: 'creatorText', label: '👨‍💻 Texto Criador' }
};

bot.start(async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return ctx.reply('Acesso negado.');
    adminState[ctx.from.id] = null;
    await showMainPanel(ctx);
});

bot.action('panel_home', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    adminState[ctx.from.id] = null;
    await showMainPanel(ctx);
});

bot.action('panel_texts', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const kb = Markup.inlineKeyboard([
        [Markup.button.callback('🏪 Nome da Loja', 'edit_storename'), Markup.button.callback('🔗 Link Telegram', 'edit_telegramlink')],
        [Markup.button.callback('👋 Boas-Vindas', 'edit_welcome'), Markup.button.callback('💸 Menu PIX', 'edit_pixmenu')],
        [Markup.button.callback('⌨️ Digite Outro Valor', 'edit_pixguide'), Markup.button.callback('⏳ Gerando PIX', 'edit_generating')],
        [Markup.button.callback('🧾 Detalhes PIX', 'edit_pixdetails'), Markup.button.callback('✅ Aprovado', 'edit_approved')],
        [Markup.button.callback('👤 Minha Conta', 'edit_account'), Markup.button.callback('🆘 Suporte', 'edit_support')],
        [Markup.button.callback('⬅️ Voltar', 'panel_home')]
    ]);
    await ctx.editMessageText('🎨 *EDITAR TEXTOS E MENSAGENS*\n\nClique em qual texto você quer alterar:', { parse_mode: 'Markdown', ...kb });
});

for (const [action, info] of Object.entries(TEXT_FIELDS)) {
    bot.action(action, async (ctx) => {
        if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
        adminState[ctx.from.id] = { action: 'set_text', field: info.key, label: info.label };
        await ctx.answerCbQuery();
        await ctx.reply(
            `✏️ *Editando:* ${info.label}\n\nValor atual:\n\`\`\`\n${db.config[info.key]}\n\`\`\`\n\nDigite e envie o novo texto abaixo:`,
            { parse_mode: 'Markdown', reply_markup: { force_reply: true, selective: true } }
        );
    });
}

bot.action('panel_buttons', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const rows = db.config.mainButtons.map((b, i) => [
        Markup.button.callback(`✏️ ${i + 1}. ${b.text}`, `edit_btn_${i}`)
    ]);
    rows.push([Markup.button.callback('⬅️ Voltar', 'panel_home')]);
    await ctx.editMessageText('🔘 *EDITAR BOTÕES DO MENU PRINCIPAL*\n\nClique em um botão para alterar o texto dele:', {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard(rows)
    });
});

db.config.mainButtons.forEach((_, i) => {
    bot.action(`edit_btn_${i}`, async (ctx) => {
        if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
        adminState[ctx.from.id] = { action: 'set_btn', index: i };
        await ctx.answerCbQuery();
        await ctx.reply(`✏️ Envie o novo texto para o botão *${db.config.mainButtons[i].text}*:`, {
            parse_mode: 'Markdown',
            reply_markup: { force_reply: true }
        });
    });
});

bot.action('panel_pix_values', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const rows = db.config.pixPresetValues.map((v, i) => [
        Markup.button.callback(`💠 R$ ${fmtMoney(v)}`, `edit_pix_val_${i}`),
        Markup.button.callback(`🗑️ Remover`, `del_pix_val_${i}`)
    ]);
    rows.push([Markup.button.callback('➕ Adicionar Valor', 'add_pix_val')]);
    rows.push([Markup.button.callback('⬅️ Voltar', 'panel_home')]);
    await ctx.editMessageText(
        `💠 *VALORES PIX DISPONÍVEIS*\n\nAtuais: ${db.config.pixPresetValues.map(v => 'R$ ' + fmtMoney(v)).join(', ')}`,
        { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }
    );
});

db.config.pixPresetValues.forEach((_, i) => {
    bot.action(`edit_pix_val_${i}`, async (ctx) => {
        if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
        adminState[ctx.from.id] = { action: 'set_pix_val', index: i };
        await ctx.answerCbQuery();
        await ctx.reply(`✏️ Envie o novo valor (ex: 10 ou 15,50) para substituir R$ ${fmtMoney(db.config.pixPresetValues[i])}:`, {
            reply_markup: { force_reply: true }
        });
    });
    bot.action(`del_pix_val_${i}`, async (ctx) => {
        if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
        db.config.pixPresetValues.splice(i, 1);
        saveDB();
        await ctx.answerCbQuery('Removido');
        await ctx.editMessageText('✅ Valor removido. Abra o painel novamente.', backKeyboard());
    });
});

bot.action('add_pix_val', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    adminState[ctx.from.id] = { action: 'add_pix_val' };
    await ctx.answerCbQuery();
    await ctx.reply('➕ Envie o valor para adicionar (ex: 30 ou 9,90):', { reply_markup: { force_reply: true } });
});

bot.action('panel_mp', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    await ctx.editMessageText(
        `💳 *MERCADO PAGO*\n\nToken: ${db.config.mercadoPagoToken ? '✅ Configurado' : '❌ Não configurado (usando simulação)'}\nE-mail pagador: ${db.config.mpPayerEmail}`,
        {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [Markup.button.callback('🔑 Editar Token', 'edit_mp_token')],
                [Markup.button.callback('📧 Editar E-mail', 'edit_mp_email')],
                [Markup.button.callback('⬅️ Voltar', 'panel_home')]
            ])
        }
    );
});

bot.action('edit_mp_token', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    adminState[ctx.from.id] = { action: 'set_mp_token' };
    await ctx.answerCbQuery();
    await ctx.reply('🔑 Envie o Access Token do Mercado Pago (ou envie "off" para simular):', { reply_markup: { force_reply: true } });
});

bot.action('edit_mp_email', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    adminState[ctx.from.id] = { action: 'set_mp_email' };
    await ctx.answerCbQuery();
    await ctx.reply('📧 Envie o e-mail do pagador:', { reply_markup: { force_reply: true } });
});

bot.action('panel_users', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const list = Object.values(db.users).slice(-10);
    let txt = `👥 *USUÁRIOS NO BANCO (${Object.keys(db.users).length})*\n\n`;
    list.forEach(u => { txt += `📱 ${u.number} — Saldo: R$ ${fmtMoney(u.balance)}\n`; });
    txt += `\nClique abaixo para definir/adicionar saldo de um número:`;
    await ctx.editMessageText(txt, {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
            [Markup.button.callback('💰 Definir Saldo de um Número', 'set_user_balance')],
            [Markup.button.callback('⬅️ Voltar', 'panel_home')]
        ])
    });
});

bot.action('set_user_balance', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    adminState[ctx.from.id] = { action: 'set_user_balance' };
    await ctx.answerCbQuery();
    await ctx.reply('💰 Envie no formato: `5544999999999 | 50,00` (número | novo saldo)', { parse_mode: 'Markdown', reply_markup: { force_reply: true } });
});

bot.action('panel_test', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    await ctx.editMessageText(
        `🧪 *TESTAR FLUXO NO WHATSAPP*\n\nOs testes vão para o seu próprio número conectado (ou `TEST_NUMBER`).`,
        {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [Markup.button.callback('👋 Testar Boas-Vindas', 'test_welcome')],
                [Markup.button.callback('💸 Testar Menu PIX', 'test_pixmenu')],
                [Markup.button.callback('⌨️ Testar Digite Outro Valor', 'test_custom')],
                [Markup.button.callback('💠 Simular PIX R$ 8,00', 'test_pix8')],
                [Markup.button.callback('✅ Simular Pagamento Aprovado', 'test_approve')],
                [Markup.button.callback('⬅️ Voltar', 'panel_home')]
            ])
        }
    );
});

function getSelfJid() {
    const num = (process.env.TEST_NUMBER || sock?.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    return num ? `${num}@s.whatsapp.net` : null;
}

bot.action('test_welcome', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const jid = getSelfJid();
    if (!isConnected || !jid) return ctx.answerCbQuery('Conecte o WhatsApp primeiro');
    const user = getOrCreateUser(jid);
    await sendMainWelcome(jid, user);
    await ctx.answerCbQuery('Enviado!');
});

bot.action('test_pixmenu', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const jid = getSelfJid();
    if (!isConnected || !jid) return ctx.answerCbQuery('Conecte o WhatsApp primeiro');
    const user = getOrCreateUser(jid);
    await sendPixMenu(jid, user);
    await ctx.answerCbQuery('Enviado!');
});

bot.action('test_custom', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const jid = getSelfJid();
    if (!isConnected || !jid) return ctx.answerCbQuery('Conecte o WhatsApp primeiro');
    const user = getOrCreateUser(jid);
    await sendCustomPixGuide(jid, user);
    await ctx.answerCbQuery('Enviado!');
});

bot.action('test_pix8', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const jid = getSelfJid();
    if (!isConnected || !jid) return ctx.answerCbQuery('Conecte o WhatsApp primeiro');
    const user = getOrCreateUser(jid);
    await startPixFlow(jid, user, 8);
    await ctx.answerCbQuery('PIX enviado!');
});

bot.action('test_approve', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const ids = Object.keys(db.pendingPayments);
    if (!ids.length) return ctx.answerCbQuery('Nenhum PIX pendente');
    await approvePayment(ids[ids.length - 1]);
    await ctx.answerCbQuery('Pagamento aprovado e saldo creditado!');
});

bot.action('panel_status', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    await ctx.answerCbQuery();
    await ctx.reply(`📡 Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\nID: ${sock?.user?.id || '-'}\nBanco: ${DB_FILE}`);
});

bot.action('panel_pair', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    adminState[ctx.from.id] = { action: 'pair_phone' };
    await ctx.answerCbQuery();
    await ctx.reply('📱 Envie o número com DDI (apenas dígitos) para gerar o código de 8 dígitos:', { reply_markup: { force_reply: true } });
});

// Respostas de texto do Admin (ForceReply)
bot.on('text', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const state = adminState[ctx.from.id];
    if (!state) return;
    const text = ctx.message.text.trim();

    if (state.action === 'set_text') {
        db.config[state.field] = text.replace(/\\n/g, '\n');
        saveDB();
        adminState[ctx.from.id] = null;
        return ctx.reply(`✅ *${state.label}* atualizado com sucesso!`, { parse_mode: 'Markdown', ...backKeyboard() });
    }

    if (state.action === 'set_btn') {
        db.config.mainButtons[state.index].text = text;
        saveDB();
        adminState[ctx.from.id] = null;
        return ctx.reply(`✅ Botão atualizado para: *${text}*`, { parse_mode: 'Markdown', ...backKeyboard() });
    }

    if (state.action === 'set_pix_val') {
        const val = parseFloat(text.replace(',', '.'));
        if (isNaN(val) || val <= 0) return ctx.reply('❌ Valor inválido.');
        db.config.pixPresetValues[state.index] = val;
        saveDB();
        adminState[ctx.from.id] = null;
        return ctx.reply(`✅ Valor atualizado para R$ ${fmtMoney(val)}`, backKeyboard());
    }

    if (state.action === 'add_pix_val') {
        const val = parseFloat(text.replace(',', '.'));
        if (isNaN(val) || val <= 0) return ctx.reply('❌ Valor inválido.');
        db.config.pixPresetValues.push(val);
        saveDB();
        adminState[ctx.from.id] = null;
        return ctx.reply(`✅ Valor R$ ${fmtMoney(val)} adicionado!`, backKeyboard());
    }

    if (state.action === 'set_mp_token') {
        db.config.mercadoPagoToken = text.toLowerCase() === 'off' ? '' : text;
        saveDB();
        adminState[ctx.from.id] = null;
        return ctx.reply('✅ Token atualizado!', backKeyboard());
    }

    if (state.action === 'set_mp_email') {
        db.config.mpPayerEmail = text;
        saveDB();
        adminState[ctx.from.id] = null;
        return ctx.reply('✅ E-mail atualizado!', backKeyboard());
    }

    if (state.action === 'set_user_balance') {
        const parts = text.split('|').map(s => s.trim());
        if (parts.length < 2) return ctx.reply('Use: numero | saldo');
        const num = cleanNumber(parts[0]);
        const val = parseFloat(parts[1].replace(',', '.'));
        if (!num || isNaN(val)) return ctx.reply('❌ Formato inválido.');
        const u = getOrCreateUser(num);
        u.balance = val;
        saveDB();
        adminState[ctx.from.id] = null;
        return ctx.reply(`✅ Saldo de ${num} definido para R$ ${fmtMoney(val)}`, backKeyboard());
    }

    if (state.action === 'pair_phone') {
        const phone = text.replace(/\D/g, '');
        if (phone.length < 10) return ctx.reply('❌ Número inválido.');
        adminState[ctx.from.id] = null;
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
        if (paymentId && db.config.mercadoPagoToken) {
            const r = await axios.get(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
                headers: { Authorization: `Bearer ${db.config.mercadoPagoToken}` }
            });
            if (r.data?.status === 'approved') await approvePayment(String(paymentId));
        }
        res.sendStatus(200);
    } catch (e) {
        res.sendStatus(200);
    }
});

app.listen(PORT, () => console.log(`Servidor na porta ${PORT}`));

// ---- INICIALIZAÇÃO ----
bot.launch().then(() => console.log('Bot Telegram iniciado.'));

(async () => {
    try {
        const credsFile = path.join(AUTH_DIR, 'creds.json');
        if (fs.existsSync(credsFile)) {
            const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
            if (creds.registered) await connectToWhatsApp(null);
        }
    } catch (e) {}
})();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
