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

// ---- CONFIGURAÇÕES ----
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const TEST_NUMBER = (process.env.TEST_NUMBER || '').replace(/\D/g, '');
const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.AUTH_DIR || 'auth_info_baileys';
const CONFIG_FILE = 'bot_config.json';

let lastPairingAttempt = 0;
const PAIRING_COOLDOWN_MS = 10 * 60 * 1000;

let botConfig = {
    lockMessage:
        '🔒 *ACESSO RESTRITO*\n\nPara utilizar nosso serviço é obrigatório se inscrever no nosso *Canal* e no nosso *Grupo*.\n\n1️⃣ Entre no Canal\n2️⃣ Entre no Grupo\n\n⚡ A liberação é automática assim que você entrar nos dois!',
    lockFooter: '🔐 Verificação automática de acesso',
    channelButtonText: '📢 Entrar no Canal',
    groupButtonText: '👥 Entrar no Grupo',

    channelLink: 'https://whatsapp.com/channel/SEU_CANAL',
    channelJid: '', // @g.us (para detectar entrada/saída) ou @newsletter
    groupLink: 'https://chat.whatsapp.com/SEU_GRUPO',
    groupJid: '', // 120363...@g.us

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

// ---- IDENTIDADES (suporta @s.whatsapp.net e @lid) ----
function cleanJid(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (!s.includes('@')) return '';
    const [local, server] = s.split('@');
    const localNoDevice = local.split(':')[0];
    return `${localNoDevice}@${server}`;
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
        if (d) {
            set.add(d);
            set.add(`${d}@s.whatsapp.net`);
        }
    }
}

function participantIdentities(p) {
    const set = new Set();
    if (!p) return set;
    if (typeof p === 'string') {
        addIdentity(set, p);
        return set;
    }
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

// ---- USUÁRIOS ----
const users = {}; // idKey -> user
const pendingLocks = {}; // idKey -> { jid, key, timestamp }
const verifiedUsers = {}; // idKey -> { jid, verifiedAt }
let metadataCache = {}; // groupJid -> { timestamp, participants }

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
            jid, // JID para responder no privado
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
const bot = new Telegraf(TELEGRAM_BOT_TOKEN);
let sock = null;
let isConnected = false;
let connGeneration = 0;
let pendingPairNumber = null;
let pairingCodeRequested = false;
let reconnectTimer = null;
let autoVerifyTimer = null;
let recheckTimer = null;
const userState = {};

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err?.message || err));
process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason?.message || reason));

// ---- CONEXÃO ----
function clearAuthDir() {
    try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {}
}

async function closeSocket() {
    connGeneration++;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (autoVerifyTimer) { clearInterval(autoVerifyTimer); autoVerifyTimer = null; }
    if (recheckTimer) { clearInterval(recheckTimer); recheckTimer = null; }
    if (sock) {
        try { sock.ev.removeAllListeners(); sock.end(undefined); } catch (e) {}
        sock = null;
    }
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

async function sendInteractiveButtons(jid, { title, body, footer, buttons }) {
    const nativeButtons = buttons.map(b => {
        if (b.type === 'cta_url') {
            return {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                    display_text: b.text,
                    url: b.url,
                    merchant_url: b.url
                })
            };
        }
        return {
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({
                display_text: b.text,
                id: b.id
            })
        };
    });

    const interactiveMessage = proto.Message.InteractiveMessage.create({
        header: { title: title || '', hasMediaAttachment: false },
        body: { text: body },
        footer: { text: footer || '' },
        nativeFlowMessage: {
            buttons: nativeButtons,
            messageParamsJson: ''
        }
    });

    const msg = generateWAMessageFromContent(jid, {
        viewOnceMessage: {
            message: {
                messageContextInfo: {
                    deviceListMetadata: {},
                    deviceListMetadataVersion: 2
                },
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

// ---- VERIFICAÇÃO DE MEMBROS ----
async function getGroupParticipants(groupJid, force = false) {
    if (!groupJid || !groupJid.endsWith('@g.us')) return null;
    const cached = metadataCache[groupJid];
    if (!force && cached && Date.now() - cached.timestamp < 3000) {
        return cached.participants;
    }
    try {
        const meta = await sock.groupMetadata(groupJid);
        const participants = meta.participants || [];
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
        const pIds = participantIdentities(p);
        if (intersects(user.identities, pIds)) return true;
    }
    return false;
}

async function checkMembership(user, force = false) {
    const hasGroup = !!botConfig.groupJid;
    const hasChannel = !!botConfig.channelJid;

    if (!hasGroup && !hasChannel) {
        return { ok: false, reason: 'no_config', inGroup: false, inChannel: false };
    }

    let inGroup = true;
    if (hasGroup) {
        inGroup = await isUserInGroup(botConfig.groupJid, user, force);
    }

    let inChannel = true;
    if (hasChannel) {
        if (botConfig.channelJid.endsWith('@g.us')) {
            inChannel = await isUserInGroup(botConfig.channelJid, user, force);
        } else if (botConfig.channelJid.endsWith('@newsletter')) {
            // Baileys não expõe lista de seguidores de @newsletter.
            // Para detectar saída automaticamente, use um grupo/Comunidade (@g.us) como canal.
            inChannel = true;
            console.warn('[VERIFY] channelJid é @newsletter: não é possível verificar seguidores/ saída automaticamente.');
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

    pendingLocks[user.idKey] = {
        jid,
        key: sent.key,
        timestamp: Date.now()
    };
    delete verifiedUsers[user.idKey];
    console.log(`[LOCK] Enviado bloqueio para ${user.idKey} (${jid})`);
}

async function deletePreviousLock(user) {
    const pending = pendingLocks[user.idKey];
    if (pending?.key) {
        try {
            await sock.sendMessage(pending.jid, { delete: pending.key });
        } catch (e) {
            console.warn('[LOCK] Falha ao apagar bloqueio:', e.message);
        }
    }
    delete pendingLocks[user.idKey];
}

async function unlockAndWelcome(jid, user) {
    await deletePreviousLock(user);
    await sendWelcome(jid, user);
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

// ---- FLUXO DE ENTRADA ----
async function handleEntry(jid, user) {
    console.log(`[ENTRY] ${user.idKey} -> checkMembership`);
    const status = await checkMembership(user, true);

    if (!status.ok) {
        const pending = pendingLocks[user.idKey];
        if (!pending || Date.now() - pending.timestamp > 30 * 1000) {
            await sendLockMessage(jid, user);
        }
        return;
    }

    await unlockAndWelcome(jid, user);
}

// ---- EXTRAIR RESPOSTA INTERATIVA ----
function extractInteractiveResponse(msg) {
    let m = msg.message;
    if (!m) return null;
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;

    if (m.buttonsResponseMessage?.selectedButtonId) {
        return { type: 'template', id: m.buttonsResponseMessage.selectedButtonId };
    }
    if (m.templateButtonReplyMessage?.selectedId) {
        return { type: 'template', id: m.templateButtonReplyMessage.selectedId };
    }
    if (m.listResponseMessage?.singleSelectReply?.selectedRowId) {
        return { type: 'list', id: m.listResponseMessage.singleSelectReply.selectedRowId };
    }
    if (m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
        try {
            const params = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
            const id = params.id || params.selected_id || params.buttonId || params.selectedId;
            if (id) return { type: 'template', id };
        } catch (e) {}
    }
    return null;
}

// ---- RESPOSTAS DE BOTÕES / LISTAS ----
async function handleInteractiveReply(msg, jid, user) {
    const response = extractInteractiveResponse(msg);
    if (!response) return false;

    const status = await checkMembership(user, true);
    if (!status.ok) {
        await sendLockMessage(jid, user);
        return true;
    }

    if (response.type === 'template') {
        if (response.id === 'menu_buy') {
            await sendBuyMenu(jid, user);
            return true;
        }
        if (response.id === 'menu_profile') {
            await sendProfile(jid, user);
            return true;
        }
    }

    if (response.type === 'list') {
        const selectedId = response.id;
        if (selectedId && selectedId.startsWith('buy_')) {
            const serviceId = selectedId.replace('buy_', '');
            const service = botConfig.services.find(s => s.id === serviceId);
            if (service) await sendConfirmation(jid, service);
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

    // Se estiver bloqueado ou pendente, verifica a cada mensagem
    if (pendingLocks[user.idKey] || !verifiedUsers[user.idKey]) {
        const status = await checkMembership(user, true);
        if (status.ok) {
            await unlockAndWelcome(jid, user);
        } else {
            const pending = pendingLocks[user.idKey];
            if (!pending || Date.now() - pending.timestamp > 30 * 1000) {
                await sendLockMessage(jid, user);
            }
        }
    }
}

// ---- SAÍDA/ENTRADA EM GRUPO ----
async function handleGroupParticipantsUpdate(update) {
    const { id: groupJid, participants, action } = update;
    console.log(`[GROUP-UPDATE] action=${action} groupJid=${groupJid} participants=${(participants || []).map(p => typeof p === 'string' ? p : p.id).join(', ')}`);

    delete metadataCache[groupJid];

    const isTrackedGroup = groupJid === botConfig.groupJid || groupJid === botConfig.channelJid;
    if (!isTrackedGroup) return;

    for (const p of participants || []) {
        const user = findUserByParticipant(p);

        if (action === 'add') {
            if (!user) continue;
            const status = await checkMembership(user, true);
            if (status.ok) {
                console.log(`[AUTO-UNLOCK] ${user.idKey} entrou em ${groupJid} e completou requisitos`);
                await unlockAndWelcome(user.jid, user);
            }
        }

        if (action === 'remove') {
            if (!user) continue;
            console.log(`[AUTO-REVOKE] ${user.idKey} saiu de ${groupJid}`);
            delete verifiedUsers[user.idKey];
            // Apaga bloqueio antigo se existir e manda novo bloqueio no privado
            await deletePreviousLock(user);
            await sendLockMessage(user.jid, user);
        }
    }
}

// ---- VERIFICAÇÃO PERIÓDICA ----
function startBackgroundChecks() {
    if (autoVerifyTimer) clearInterval(autoVerifyTimer);
    if (recheckTimer) clearInterval(recheckTimer);

    // 1) Usuários com bloqueio pendente: verifica se já entraram
    autoVerifyTimer = setInterval(async () => {
        if (!isConnected || !sock) return;
        for (const key of Object.keys(pendingLocks)) {
            const pending = pendingLocks[key];
            const user = users[key];
            if (!pending || !user) continue;
            if (Date.now() - pending.timestamp < 4000) continue;
            try {
                const status = await checkMembership(user, true);
                if (status.ok) {
                    await unlockAndWelcome(pending.jid, user);
                }
            } catch (e) {
                console.warn('[AUTO-VERIFY] erro:', e.message);
            }
        }
    }, 5000);

    // 2) Usuários já liberados: se saíram do grupo/canal, revoga e bloqueia de novo
    recheckTimer = setInterval(async () => {
        if (!isConnected || !sock) return;
        for (const key of Object.keys(verifiedUsers)) {
            const v = verifiedUsers[key];
            const user = users[key];
            if (!user || !v) continue;
            try {
                const status = await checkMembership(user, true);
                if (!status.ok) {
                    console.log(`[RECHECK-REVOKE] ${key} não está mais nos requisitos`);
                    delete verifiedUsers[key];
                    await deletePreviousLock(user);
                    await sendLockMessage(user.jid, user);
                }
            } catch (e) {
                console.warn('[RECHECK] erro:', e.message);
            }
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
        try { const res = await fetchLatestBaileysVersion(); version = res.version; } catch (e) { version = [2, 3000, 1023223821]; }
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

        // Debug de grupos ao carregar/atualizar
        sock.ev.on('groups.upsert', (groups) => {
            for (const g of groups) {
                console.log(`[DEBUG-GRUPO-UPSERT] JID=${g.id} | Nome=${g.subject}`);
            }
        });
        sock.ev.on('groups.update', (updates) => {
            for (const g of updates) {
                console.log(`[DEBUG-GRUPO-UPDATE] JID=${g.id} | Nome=${g.subject}`);
            }
        });

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify' && type !== 'append') return;
            for (const msg of messages) {
                if (!msg.message) continue;
                const jid = msg.key.remoteJid;
                if (!jid) continue;

                const content = normalizeMessageContent(msg.message);
                const textPreview = content?.conversation || content?.extendedTextMessage?.text || '';

                // Log de JID para grupos (ajuda a pegar o JID no Render)
                if (jid.endsWith('@g.us')) {
                    console.log(`[DEBUG-GROUP-MSG] groupJid=${jid} | autor=${msg.key.participant || ''} | fromMe=${!!msg.key.fromMe} | texto=${String(textPreview).slice(0, 50)}`);
                    continue;
                }

                if (jid === 'status@broadcast') continue;
                if (msg.key.fromMe) continue;

                // Log de DM / LID
                console.log(`[DEBUG-DM] remoteJid=${jid} | senderPn=${msg.key.senderPn || ''} | participant=${msg.key.participant || ''}`);

                const user = findOrCreateUser(jid, msg.key);
                try {
                    const handledInteractive = await handleInteractiveReply(msg, jid, user);
                    if (!handledInteractive) {
                        await handleTextMessage(msg, jid, user);
                    }
                } catch (e) {
                    console.error('Erro ao processar msg:', e.message);
                }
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
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, `✅ WhatsApp conectado!\nID: ${sock.user?.id || ''}\n\nUse /listgroups para ver os JIDs dos grupos.`);
                // Loga todos os grupos no Render assim que conectar
                try {
                    const groups = await sock.groupFetchAllParticipating();
                    for (const g of Object.values(groups)) {
                        console.log(`[DEBUG-GRUPO] JID=${g.id} | Nome=${g.subject}`);
                    }
                } catch (e) {}
            }

            if (connection === 'close') {
                isConnected = false;
                if (autoVerifyTimer) { clearInterval(autoVerifyTimer); autoVerifyTimer = null; }
                if (recheckTimer) { clearInterval(recheckTimer); recheckTimer = null; }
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
        `🤖 *Painel do Bot (Verificação Automática)*\n\nStatus: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\n\n` +
        `*Principais comandos:*\n` +
        `/pair - Conectar WhatsApp (código 8 dígitos)\n` +
        `/listgroups - Listar grupos e JIDs\n` +
        `/setgroupjid - Definir JID do Grupo\n` +
        `/setchanneljid - Definir JID do Canal (@g.us)\n` +
        `/setgroup - Link do Grupo\n` +
        `/setchannel - Link do Canal\n` +
        `/testlock - Testar mensagem de bloqueio\n` +
        `/testwelcome - Testar boas-vindas\n` +
        `/config - Ver tudo configurado\n` +
        `/desconectar - Limpar sessão\n` +
        `/status - Ver status`,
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
    await ctx.reply(`Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\nGrupo JID: ${botConfig.groupJid || '(vazio)'}\nCanal JID: ${botConfig.channelJid || '(vazio)'}`);
});

bot.command('listgroups', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected || !sock) return ctx.reply('❌ WhatsApp não conectado.');
    try {
        const groups = await sock.groupFetchAllParticipating();
        const list = Object.values(groups);
        if (!list.length) return ctx.reply('Nenhum grupo encontrado. Entre com a conta conectada em um grupo primeiro.');
        console.log('==== LISTA DE GRUPOS ====');
        let txt = `📋 *Grupos (${list.length})*\n\n`;
        for (const g of list) {
            console.log(`[GRUPO] JID=${g.id} | Nome=${g.subject} | Participantes=${g.participants?.length || 0}`);
            txt += `*${g.subject || 'Sem nome'}*\n\`${g.id}\`\nParticipantes: ${g.participants?.length || 0}\n\n`;
        }
        txt += `Copie o JID e use:\n/setgroupjid 120363...@g.us\n/setchanneljid 120363...@g.us`;
        // Telegram limita 4096 chars; envia em pedaços se necessário
        if (txt.length <= 4000) {
            await ctx.reply(txt, { parse_mode: 'Markdown' });
        } else {
            for (let i = 0; i < txt.length; i += 3800) {
                await ctx.reply(txt.slice(i, i + 3800), { parse_mode: 'Markdown' });
            }
        }
    } catch (e) {
        await ctx.reply(`❌ Erro ao listar grupos: ${e.message}`);
    }
});

bot.command('setgroupjid', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setgroupjid\s*/i, '').trim();
    botConfig.groupJid = raw;
    saveConfig();
    await ctx.reply(`✅ JID do Grupo salvo:\n\`${raw || '(vazio)'}\``, { parse_mode: 'Markdown' });
});

bot.command('setchanneljid', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setchanneljid\s*/i, '').trim();
    botConfig.channelJid = raw;
    saveConfig();
    await ctx.reply(`✅ JID do Canal salvo:\n\`${raw || '(vazio)'}\`\n\nDica: use um grupo/Comunidade (@g.us) para detectar saída automaticamente.`, { parse_mode: 'Markdown' });
});

bot.command('setgroup', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setgroup\s*/i, '').trim();
    botConfig.groupLink = raw;
    saveConfig();
    await ctx.reply('✅ Link do botão Grupo atualizado.');
});

bot.command('setchannel', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setchannel\s*/i, '').trim();
    botConfig.channelLink = raw;
    saveConfig();
    await ctx.reply('✅ Link do botão Canal atualizado.');
});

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
                id: parts[0],
                title: parts[1],
                description: parts[2],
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
    let txt = `⚙️ *Configurações*\n\n`;
    txt += `*Grupo JID:* \`${botConfig.groupJid || '(vazio)'}\`\n`;
    txt += `*Canal JID:* \`${botConfig.channelJid || '(vazio)'}\`\n`;
    txt += `*Link Grupo:* ${botConfig.groupLink}\n`;
    txt += `*Link Canal:* ${botConfig.channelLink}\n\n`;
    txt += `*Botões Bloqueio:* ${botConfig.channelButtonText} | ${botConfig.groupButtonText}\n`;
    txt += `*Botões Welcome:* ${botConfig.buyButtonText} | ${botConfig.profileButtonText}\n`;
    txt += `*Serviços:* ${botConfig.services.length}`;
    await ctx.reply(txt, { parse_mode: 'Markdown', disable_web_page_preview: true });
});

bot.command('testlock', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = TEST_NUMBER || (sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    const jid = `${target}@s.whatsapp.net`;
    const user = findOrCreateUser(jid);
    await sendLockMessage(jid, user);
    await ctx.reply('✅ Mensagem de bloqueio enviada!');
});

bot.command('testwelcome', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = TEST_NUMBER || (sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    const jid = `${target}@s.whatsapp.net`;
    const user = findOrCreateUser(jid);
    await sendWelcome(jid, user);
    await ctx.reply('✅ Boas-vindas enviado!');
});

bot.command('test', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = TEST_NUMBER || (sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    const jid = `${target}@s.whatsapp.net`;
    const user = findOrCreateUser(jid);
    await handleEntry(jid, user);
    await ctx.reply('✅ Fluxo de verificação disparado!');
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

// ---- EXPRESS ----
const app = express();
app.get('/', (req, res) => res.send(`Bot rodando. Conectado: ${isConnected}`));
app.get('/health', (req, res) => res.status(200).send('OK'));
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
