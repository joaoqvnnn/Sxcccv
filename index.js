const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    proto,
    generateWAMessageFromContent,
    getInteractiveResponse,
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
    // Bloqueio
    lockMessage:
        '🔒 *Atenção!*\n\nPara utilizar nosso serviço é obrigatório se inscrever no nosso *Canal* e no nosso *Grupo*.\n\n1️⃣ Entre no Canal\n2️⃣ Entre no Grupo\n\nDepois clique em *Já entrei* ou envie *oi* novamente.',
    lockFooter: 'Acesso liberado após entrar nos dois',
    channelButtonText: '📢 Entrar no Canal',
    groupButtonText: '👥 Entrar no Grupo',
    verifyButtonText: '✅ Já entrei, verificar',
    showVerifyButton: true,

    // Links e JIDs
    channelLink: 'https://whatsapp.com/channel/SEU_CANAL',
    channelJid: '', // opcional: 123456@newsletter ou 120363...@g.us
    groupLink: 'https://chat.whatsapp.com/SEU_GRUPO',
    groupJid: '', // 120363...@g.us (coloque o JID do grupo para verificação automática)

    // Boas-vindas
    welcomeText:
        '👋 Olá! Bem-vindo(a) ao nosso canal de ofertas.\n\nAqui você confere seu saldo e escolhe os melhores serviços.',
    welcomeFooter: 'Toque em uma opção abaixo:',
    buyButtonText: '🛒 Comprar Produto',
    profileButtonText: '👤 Perfil',

    // Menu de compra
    buyMenuText:
        '🛒 *Comprar Produto*\n\n📱 Número: {number}\n💰 Saldo: R$ {balance}\n\nToque em "📂 Ver Serviços" para conferir os produtos disponíveis.',
    buyMenuFooter: 'Promoções por tempo limitado',
    servicesButtonText: '📂 Ver Serviços',

    // Perfil e confirmação
    profileText:
        '👤 *Seu Perfil*\n\n📱 Número: {number}\n💰 Saldo: R$ {balance}\n🆔 ID: {id}',
    confirmText:
        '✅ *Pedido Confirmado!*\n\n🎯 Produto: {product}\n💰 Valor: R$ {price}\n\nEm breve enviaremos o link de acesso.',

    services: [
        { id: 'netflix', title: 'Netflix 4K', description: 'R$ 19,90/mês - 4 telas + Ultra HD', price: 19.90 },
        { id: 'spotify', title: 'Spotify Premium', description: 'R$ 14,90/mês - Sem anúncios', price: 14.90 },
        { id: 'disney', title: 'Disney+ Premium', description: 'R$ 24,90/mês - 4K UHD', price: 24.90 }
    ]
};

if (fs.existsSync(CONFIG_FILE)) {
    try {
        botConfig = { ...botConfig, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
    } catch (e) {}
}
function saveConfig() {
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(botConfig, null, 2)); } catch (e) {}
}

// ---- DADOS DE USUÁRIOS E BLOQUEIOS ----
const users = {};
const pendingLocks = {}; // number -> { jid, key }
const channelClicked = {}; // number -> true (para canal @newsletter)

function getUser(jid) {
    const number = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (!users[number]) {
        users[number] = {
            number,
            balance: (Math.random() * 100 + 10).toFixed(2),
            id: 'USR' + Math.floor(Math.random() * 9000 + 1000)
        };
    }
    return users[number];
}

// ---- ESTADO GLOBAL ----
const bot = new Telegraf(TELEGRAM_BOT_TOKEN);
let sock = null;
let isConnected = false;
let connGeneration = 0;
let pendingPairNumber = null;
let pairingCodeRequested = false;
let reconnectTimer = null;
const userState = {};

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err?.message || err));
process.on('unhandledRejection', (reason) => console.error('[unhandledRejection]', reason?.message || reason));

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

// ---- NÓ <biz> PARA BOTÕES INTERATIVOS ----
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

// ---- VERIFICAÇÃO DE CANAL E GRUPO ----
function normalizeNumber(s) {
    return String(s || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

async function checkInGroup(groupJid, userNumber, msgKey) {
    if (!groupJid) return true;
    try {
        const meta = await sock.groupMetadata(groupJid);
        const participants = meta.participants || [];
        return participants.some(p => {
            const ids = [p.id, p.phoneNumber, p.jid, p.lid].filter(Boolean).map(normalizeNumber);
            return ids.includes(userNumber);
        });
    } catch (e) {
        console.warn('Erro ao verificar grupo:', e.message);
        return false;
    }
}

async function checkMembership(userNumber, msgKey) {
    // Grupo
    let inGroup = true;
    if (botConfig.groupJid) {
        inGroup = await checkInGroup(botConfig.groupJid, userNumber, msgKey);
    }

    // Canal
    let inChannel = true;
    if (botConfig.channelJid) {
        if (botConfig.channelJid.endsWith('@g.us')) {
            inChannel = await checkInGroup(botConfig.channelJid, userNumber, msgKey);
        } else if (botConfig.channelJid.endsWith('@newsletter')) {
            // WhatsApp não expõe lista de seguidores de @newsletter
            inChannel = !!channelClicked[userNumber];
        }
    } else {
        // Sem channelJid configurado: exige clique em verificar/entrar
        inChannel = !!channelClicked[userNumber];
    }

    return { inGroup, inChannel, ok: inGroup && inChannel };
}

// ---- MENSAGENS INTERATIVAS ----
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

    const sent = await sock.relayMessage(jid, msg.message, {
        messageId: msg.key.id,
        additionalNodes: [getBizNode()]
    });

    return { key: { remoteJid: jid, id: msg.key.id, fromMe: true } };
}

async function sendLockMessage(jid, user) {
    const buttons = [
        { type: 'cta_url', text: botConfig.channelButtonText, url: botConfig.channelLink },
        { type: 'cta_url', text: botConfig.groupButtonText, url: botConfig.groupLink }
    ];
    if (botConfig.showVerifyButton) {
        buttons.push({ type: 'quick_reply', id: 'verify_join', text: botConfig.verifyButtonText });
    }

    const sent = await sendInteractiveButtons(jid, {
        title: '🔒 Acesso Restrito',
        body: botConfig.lockMessage,
        footer: botConfig.lockFooter,
        buttons
    });

    pendingLocks[user.number] = { jid, key: sent.key };
}

async function editLockToUnlocked(jid, user) {
    const pending = pendingLocks[user.number];
    if (!pending || !pending.key) return;
    try {
        await sock.sendMessage(jid, {
            text: '✅ *Inscrição confirmada!*\nAcesso liberado com sucesso.',
            edit: pending.key
        });
    } catch (e) {
        console.warn('Não foi possível editar mensagem de bloqueio:', e.message);
    }
    delete pendingLocks[user.number];
}

async function sendWelcome(jid, user) {
    const text = botConfig.welcomeText
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, user.balance);

    await sendInteractiveButtons(jid, {
        title: '🤖 Atendimento',
        body: text,
        footer: botConfig.welcomeFooter,
        buttons: [
            { type: 'quick_reply', id: 'menu_buy', text: botConfig.buyButtonText },
            { type: 'quick_reply', id: 'menu_profile', text: botConfig.profileButtonText }
        ]
    });
}

async function sendBuyMenu(jid, user) {
    const text = botConfig.buyMenuText
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, user.balance);

    await sock.sendMessage(jid, {
        list: {
            title: '🛒 Comprar Produto',
            body: text,
            footer: botConfig.buyMenuFooter,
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
    const text = botConfig.profileText
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, user.balance)
        .replace(/{id}/g, user.id);
    await sock.sendMessage(jid, { text });
}

async function sendConfirmation(jid, product) {
    const text = botConfig.confirmText
        .replace(/{product}/g, product.title)
        .replace(/{price}/g, product.price.toFixed(2).replace('.', ','));
    await sock.sendMessage(jid, { text });
}

// ---- FLUXO PRINCIPAL DE ENTRADA ----
async function handleEntry(jid, user, msgKey) {
    const status = await checkMembership(user.number, msgKey);

    if (!status.ok) {
        await sendLockMessage(jid, user);
        return;
    }

    // Se havia bloqueio pendente, edita a mensagem e depois envia o boas-vindas
    if (pendingLocks[user.number]) {
        await editLockToUnlocked(jid, user);
    }
    await sendWelcome(jid, user);
}

async function unlockAndWelcome(jid, user) {
    await editLockToUnlocked(jid, user);
    await sendWelcome(jid, user);
}

// ---- MANIPULADOR DE RESPOSTAS INTERATIVAS ----
async function handleInteractiveReply(msg) {
    const response = getInteractiveResponse(msg);
    if (!response) return;

    const jid = msg.key.remoteJid;
    const user = getUser(jid);

    if (response.type === 'template') {
        if (response.id === 'verify_join') {
            channelClicked[user.number] = true;
            const status = await checkMembership(user.number, msg.key);
            if (status.ok) {
                await unlockAndWelcome(jid, user);
            } else {
                await sendLockMessage(jid, user);
            }
            return;
        }
        if (response.id === 'menu_buy') {
            await sendBuyMenu(jid, user);
            return;
        }
        if (response.id === 'menu_profile') {
            await sendProfile(jid, user);
            return;
        }
    }

    if (response.type === 'list') {
        const selectedId = response.id;
        if (selectedId && selectedId.startsWith('buy_')) {
            const serviceId = selectedId.replace('buy_', '');
            const service = botConfig.services.find(s => s.id === serviceId);
            if (service) await sendConfirmation(jid, service);
        }
    }
}

async function handleTextMessage(msg) {
    const jid = msg.key.remoteJid;
    const content = normalizeMessageContent(msg.message);
    if (!content) return;
    const text = (content.conversation || content.extendedTextMessage?.text || '').trim().toLowerCase();
    if (!text) return;

    const user = getUser(jid);

    if (['oi', 'olá', 'ola', 'menu', '/menu', '/start', 'start', 'enu', 'já entrei', 'ja entrei'].includes(text)) {
        await handleEntry(jid, user, msg.key);
    }
}

// ---- EVENTO DE ENTRADA EM GRUPO (VERIFICAÇÃO AUTOMÁTICA) ----
async function handleGroupParticipantsUpdate(update) {
    if (update.action !== 'add') return;
    const changedGroup = update.id;
    const participants = update.participants || [];

    for (const p of participants) {
        const pNumber = normalizeNumber(typeof p === 'string' ? p : p.id);
        if (!pNumber) continue;

        // Verifica se esse número tem um bloqueio pendente
        const pending = pendingLocks[pNumber];
        const targetJid = pending?.jid || `${pNumber}@s.whatsapp.net`;
        const user = getUser(targetJid);

        // Se entrou no grupo ou canal configurado, checa se já completou tudo
        if (changedGroup === botConfig.groupJid || changedGroup === botConfig.channelJid) {
            const status = await checkMembership(pNumber, null);
            if (status.ok) {
                await unlockAndWelcome(targetJid, user);
            }
        }
    }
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

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify' && type !== 'append') return;
            for (const msg of messages) {
                if (!msg.message) continue;
                if (msg.key.fromMe) continue;
                try {
                    const interactive = getInteractiveResponse(msg);
                    if (interactive) {
                        await handleInteractiveReply(msg);
                        continue;
                    }
                    await handleTextMessage(msg);
                } catch (e) {
                    console.error('Erro mensagem:', e.message);
                }
            }
        });

        sock.ev.on('group-participants.update', async (update) => {
            try {
                await handleGroupParticipantsUpdate(update);
            } catch (e) {
                console.error('Erro group-participants:', e.message);
            }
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
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, `✅ WhatsApp conectado com sucesso!\nID: ${sock.user?.id || ''}`);
            }

            if (connection === 'close') {
                isConnected = false;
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
        `🤖 *Painel do Bot de Vendas*\n\nStatus: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\n\n` +
        `*Comandos:*\n` +
        `/pair - Conectar WhatsApp\n` +
        `/desconectar - Limpar sessão\n` +
        `/status - Ver status\n` +
        `/setchannel - Link do Canal\n` +
        `/setchanneljid - JID do Canal (para verificação automática)\n` +
        `/setgroup - Link do Grupo\n` +
        `/setgroupjid - JID do Grupo (para verificação automática)\n` +
        `/setlockmsg - Texto da mensagem de bloqueio\n` +
        `/setchannelbtn - Texto do botão Canal\n` +
        `/setgroupbtn - Texto do botão Grupo\n` +
        `/setverifybtn - Texto do botão Verificar\n` +
        `/toggleverify - Mostrar/ocultar botão Verificar\n` +
        `/setwelcome - Texto de boas-vindas\n` +
        `/setbuybutton - Texto do botão Comprar\n` +
        `/setprofilebutton - Texto do botão Perfil\n` +
        `/setservices - Editar lista de serviços\n` +
        `/config - Ver configurações\n` +
        `/test - Testar fluxo no seu número`,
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
    await ctx.reply(`Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}`);
});

bot.command('setchannel', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setchannel\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setchannel https://whatsapp.com/channel/...');
    botConfig.channelLink = raw; saveConfig();
    await ctx.reply('✅ Link do Canal atualizado.');
});

bot.command('setchanneljid', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setchanneljid\s*/i, '').trim();
    botConfig.channelJid = raw; saveConfig();
    await ctx.reply(`✅ JID do Canal atualizado: ${raw || '(vazio)'}`);
});

bot.command('setgroup', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setgroup\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setgroup https://chat.whatsapp.com/...');
    botConfig.groupLink = raw; saveConfig();
    await ctx.reply('✅ Link do Grupo atualizado.');
});

bot.command('setgroupjid', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setgroupjid\s*/i, '').trim();
    botConfig.groupJid = raw; saveConfig();
    await ctx.reply(`✅ JID do Grupo atualizado: ${raw || '(vazio)'}`);
});

bot.command('setlockmsg', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setlockmsg\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setlockmsg Seu texto de bloqueio');
    botConfig.lockMessage = raw; saveConfig();
    await ctx.reply('✅ Mensagem de bloqueio atualizada.');
});

bot.command('setchannelbtn', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setchannelbtn\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setchannelbtn Novo texto');
    botConfig.channelButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Canal atualizado.');
});

bot.command('setgroupbtn', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setgroupbtn\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setgroupbtn Novo texto');
    botConfig.groupButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Grupo atualizado.');
});

bot.command('setverifybtn', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setverifybtn\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setverifybtn Novo texto');
    botConfig.verifyButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Verificar atualizado.');
});

bot.command('toggleverify', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    botConfig.showVerifyButton = !botConfig.showVerifyButton; saveConfig();
    await ctx.reply(`Botão Verificar: ${botConfig.showVerifyButton ? 'ON ✅' : 'OFF ❌'}`);
});

bot.command('setwelcome', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setwelcome\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setwelcome Seu texto');
    botConfig.welcomeText = raw; saveConfig();
    await ctx.reply('✅ Boas-vindas atualizado.');
});

bot.command('setbuybutton', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setbuybutton\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setbuybutton Novo texto');
    botConfig.buyButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Comprar atualizado.');
});

bot.command('setprofilebutton', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setprofilebutton\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setprofilebutton Novo texto');
    botConfig.profileButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Perfil atualizado.');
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
    if (!newServices.length) return ctx.reply('Formato inválido: id|Título|Descrição|Preço');
    botConfig.services = newServices; saveConfig();
    await ctx.reply(`✅ Serviços atualizados (${newServices.length} itens).`);
});

bot.command('config', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    let txt = `⚙️ *Configurações*\n\n`;
    txt += `*Canal:* ${botConfig.channelLink}\nJID Canal: ${botConfig.channelJid || '(vazio)'}\n\n`;
    txt += `*Grupo:* ${botConfig.groupLink}\nJID Grupo: ${botConfig.groupJid || '(vazio)'}\n\n`;
    txt += `*Botões:* ${botConfig.channelButtonText} | ${botConfig.groupButtonText} | ${botConfig.verifyButtonText}\n`;
    txt += `*Boas-vindas:* ${botConfig.welcomeText}\n`;
    await ctx.reply(txt, { parse_mode: 'Markdown', disable_web_page_preview: true });
});

bot.command('test', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = TEST_NUMBER || (sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    const jid = `${target}@s.whatsapp.net`;
    const user = getUser(jid);
    await handleEntry(jid, user, null);
    await ctx.reply('✅ Fluxo de teste disparado!');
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
