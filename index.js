const baileys = require('@whiskeysockets/baileys');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    proto,
    generateWAMessageFromContent,
    prepareWAMessageMedia
} = baileys;

const { Telegraf } = require('telegraf');
const pino = require('pino');
const express = require('express');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

// ---- CONFIGURAÇÕES ----
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const TEST_NUMBER = (process.env.TEST_NUMBER || '').replace(/\D/g, '');
const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.AUTH_DIR || 'auth_info_baileys';
const CONFIG_FILE = 'promo_config.json';

// Controle de rate-limit para pairing
let lastPairingAttempt = 0;
const PAIRING_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutos entre tentativas

let promoConfig = {
    title: '🔥 Streamings Grátis / Promoções',
    footer: 'Deslize para o lado 👉',
    cards: []
};

if (fs.existsSync(CONFIG_FILE)) {
    try { promoConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {}
}
function saveConfig() {
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(promoConfig, null, 2)); } catch (e) {}
}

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
function clearAuthDir() { try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {} }

async function closeSocket() {
    connGeneration++;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (sock) { try { sock.ev.removeAllListeners(); sock.end(undefined); } catch (e) {} sock = null; }
    isConnected = false;
    pairingCodeRequested = false;
}

async function startPairing(phoneNumber) {
    const now = Date.now();
    if (now - lastPairingAttempt < PAIRING_COOLDOWN_MS) {
        const remaining = Math.ceil((PAIRING_COOLDOWN_MS - (now - lastPairingAttempt)) / 60000);
        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `⏳ Aguarde ${remaining} minuto(s) antes de tentar um novo pareamento (limite do WhatsApp).`);
        return;
    }
    lastPairingAttempt = now;
    await closeSocket();
    clearAuthDir();
    pendingPairNumber = phoneNumber.replace(/\D/g, '');
    await connectToWhatsApp(pendingPairNumber);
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
            const params = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
            return params.id || params.selected_id || null;
        } catch (e) {}
    }
    return null;
}

async function handleButtonReply(msg) {
    const buttonId = extractButtonId(msg);
    if (!buttonId || typeof buttonId !== 'string' || !buttonId.startsWith('card_')) return;
    const idx = parseInt(buttonId.replace('card_', ''), 10);
    const card = promoConfig.cards[idx];
    if (!card) return;

    const jid = msg.key.remoteJid;
    if (!jid) return;

    const texto =
        `🎯 *${card.productName || card.title}*\n\n` +
        `💰 *Valor:* ${card.price || 'Promoção especial'}\n` +
        (card.benefits ? `✨ *Inclui:* ${card.benefits}\n` : '') +
        `\n🔗 *Link direto:*\n${card.link}`;

    try {
        if (card.imageUrl) {
            await sock.sendMessage(jid, { image: { url: card.imageUrl }, caption: texto });
        } else {
            await sock.sendMessage(jid, { text: texto });
        }
    } catch (e) {
        await sock.sendMessage(jid, { text: texto });
    }
}

async function connectToWhatsApp(phoneNumber = null) {
    const myGen = ++connGeneration;
    try {
        if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        let version;
        try { const res = await fetchLatestBaileysVersion(); version = res.version; } catch (e) { version = [2, 3000, 1023223821]; }
        if (myGen !== connGeneration) return;

        sock = makeWASocket({
            version, auth: state, logger: pino({ level: 'silent' }),
            browser: Browsers.ubuntu('Chrome'),
            connectTimeoutMs: 60000, keepAliveIntervalMs: 25000,
            defaultQueryTimeoutMs: 60000, retryRequestDelayMs: 2000,
            syncFullHistory: false, markOnlineOnConnect: false
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify' && type !== 'append') return;
            for (const msg of messages) {
                try { await handleButtonReply(msg); } catch (e) { console.error('Erro botão:', e.message); }
            }
        });

        sock.ev.on('connection.update', async (update) => {
            if (myGen !== connGeneration) return;
            const { connection, lastDisconnect, qr } = update;

            // Só pede o código no PRIMEIRO QR e se ainda não foi pedido
            if (qr && !pairingCodeRequested && !sock.authState.creds.registered && pendingPairNumber) {
                pairingCodeRequested = true;
                try {
                    const code = await sock.requestPairingCode(pendingPairNumber);
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, `🔑 *Código de Pareamento:* \`${code}\`\n\nDigite no WhatsApp: Aparelhos Conectados > Conectar com número de telefone.`, { parse_mode: 'Markdown' });
                } catch (error) {
                    pairingCodeRequested = false;
                    if (error.message?.includes('rate-overlimit')) {
                        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Limite do WhatsApp atingido. Aguarde 15 minutos e use /pair novamente.`);
                    } else {
                        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro ao gerar código: ${error.message}`);
                    }
                }
            }

            if (connection === 'open') {
                isConnected = true; pairingCodeRequested = false; pendingPairNumber = null;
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

// ---- CARROSSEL NATIVO COM NÓ <biz> E messageVersion ----
async function sendNativeCarousel(jid, config) {
    if (!isConnected || !sock) throw new Error('WhatsApp não conectado.');
    if (!config.cards || config.cards.length < 2) throw new Error('Configure pelo menos 2 cards.');
    if (config.cards.length > 10) throw new Error('Máximo de 10 cards no carrossel.');

    const cardsProto = [];
    for (const card of config.cards) {
        const buffer = await axios.get(card.imageUrl, { responseType: 'arraybuffer', timeout: 30000 }).then(r => Buffer.from(r.data));
        const media = await prepareWAMessageMedia({ image: buffer }, { upload: sock.waUploadToServer });

        cardsProto.push({
            header: {
                title: card.title,
                hasMediaAttachment: true,
                imageMessage: media.imageMessage
            },
            body: { text: card.body || card.title },
            footer: { text: card.footer || 'Promoção exclusiva' },
            nativeFlowMessage: {
                buttons: [{
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({ id: `card_${cardsProto.length}`, display_text: card.buttonText })
                }],
                messageParamsJson: ''
            }
        });
        await new Promise(r => setTimeout(r, 300));
    }

    const interactiveMessage = proto.Message.InteractiveMessage.create({
        body: { text: config.title },
        footer: { text: config.footer },
        header: { title: config.title, hasMediaAttachment: false },
        carouselMessage: { cards: cardsProto }
    });

    const msg = generateWAMessageFromContent(jid, {
        viewOnceMessage: {
            message: {
                messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
                interactiveMessage
            }
        }
    }, { userJid: sock.user.id });

    // NÓ <biz> CORRETO: inclui o atributo v="1" e messageVersion
    const bizNode = {
        tag: 'biz',
        attrs: {},
        content: [{
            tag: 'interactive',
            attrs: { type: 'native_flow', v: '1' },
            content: [{ tag: 'native_flow', attrs: { name: 'mixed' } }]
        }]
    };

    // Adiciona messageVersion: 1 no payload (obrigatório para WhatsApp Web)
    msg.message.viewOnceMessage.message.interactiveMessage.messageVersion = 1;

    await sock.relayMessage(jid, msg.message, {
        messageId: msg.key.id,
        additionalNodes: [bizNode]
    });
    console.log(`Carrossel enviado para ${jid}`);
}

function parseNumbers(text) {
    return text.split(/[\s,;\n]+/).map(n => n.replace(/\D/g, '')).filter(n => n.length >= 10).map(n => `${n}@s.whatsapp.net`);
}

// ---- COMANDOS TELEGRAM ----
bot.start(async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return ctx.reply('Acesso negado.');
    await ctx.reply(
        `🤖 *Painel do Carrossel WhatsApp*\n\n` +
        `Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\n\n` +
        `Comandos:\n` +
        `/pair - Conectar WhatsApp\n` +
        `/settitle - Trocar título do carrossel\n` +
        `/setfooter - Trocar rodapé\n` +
        `/card - Editar card (1 a 10)\n` +
        `/addcard - Adicionar card\n` +
        `/delcard - Remover último card\n` +
        `/cards - Ver todos os cards\n` +
        `/testcarousel - Testar no seu número\n` +
        `/broadcast - Enviar para lista\n` +
        `/schedule - Agendar envio`,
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

bot.command('settitle', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/settitle\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /settitle Seu título aqui');
    promoConfig.title = raw; saveConfig();
    await ctx.reply(`✅ Título atualizado:\n${raw}`);
});

bot.command('setfooter', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setfooter\s*/i, '').trim();
    promoConfig.footer = raw; saveConfig();
    await ctx.reply(`✅ Rodapé atualizado:\n${raw || '(vazio)'}`);
});

bot.command('cards', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!promoConfig.cards.length) return ctx.reply('Nenhum card configurado. Use /addcard.');
    let txt = `📋 *Cards (${promoConfig.cards.length})*\n\n`;
    promoConfig.cards.forEach((c, i) => {
        txt += `${i + 1}. *${c.title}*\n   Corpo: ${c.body}\n   Botão: ${c.buttonText}\n   Resposta: ${c.productName} | ${c.price}\n   Benefícios: ${c.benefits || '-'}\n   Link: ${c.link}\n\n`;
    });
    txt += `Editar:\n/card 1 | Título | Corpo | Botão | Produto | Preço | Benefícios | Link | Imagem`;
    await ctx.reply(txt, { parse_mode: 'Markdown', disable_web_page_preview: true });
});

bot.command('card', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/card\s*/i, '');
    const parts = raw.split('|').map(s => s.trim());
    if (parts.length < 9) return ctx.reply('Formato:\n/card 1 | Título | Corpo | Botão | Produto | Preço | Benefícios | Link | Imagem');
    const idx = parseInt(parts[0], 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= promoConfig.cards.length) return ctx.reply(`Índice inválido. Use 1 a ${promoConfig.cards.length}.`);
    const [, title, body, buttonText, productName, price, benefits, link, imageUrl] = parts;
    promoConfig.cards[idx] = { title, body, buttonText, productName, price, benefits, link, imageUrl };
    saveConfig();
    await ctx.reply(`✅ Card ${idx + 1} atualizado!`);
});

bot.command('addcard', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (promoConfig.cards.length >= 10) return ctx.reply('⚠️ Limite do WhatsApp é 10 cards.');
    const raw = ctx.message.text.replace(/^\/addcard\s*/i, '');
    const parts = raw.split('|').map(s => s.trim());
    if (parts.length < 8) return ctx.reply('Formato:\n/addcard Título | Corpo | Botão | Produto | Preço | Benefícios | Link | Imagem');
    const [title, body, buttonText, productName, price, benefits, link, imageUrl] = parts;
    promoConfig.cards.push({ title, body, buttonText, productName, price, benefits, link, imageUrl });
    saveConfig();
    await ctx.reply(`✅ Card adicionado! Total: ${promoConfig.cards.length}/10`);
});

bot.command('delcard', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (promoConfig.cards.length <= 2) return ctx.reply('⚠️ Mínimo de 2 cards.');
    promoConfig.cards.pop(); saveConfig();
    await ctx.reply(`🗑️ Removido. Total: ${promoConfig.cards.length}`);
});

bot.command('testcarousel', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = TEST_NUMBER || pendingPairNumber || (sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    try {
        await sendNativeCarousel(`${target}@s.whatsapp.net`, promoConfig);
        await ctx.reply('✅ Carrossel enviado! Clique em um botão no WhatsApp.');
    } catch (e) { await ctx.reply(`❌ Falha: ${e.message}`); }
});

bot.command('broadcast', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    userState[ctx.from.id] = { action: 'broadcast' };
    await ctx.reply('📤 Envie os números separados por vírgula:');
});

bot.command('schedule', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    userState[ctx.from.id] = { action: 'schedule_time' };
    await ctx.reply('⏰ Envie: HH:MM | 573180771569, 5511999999999');
});

bot.command('cancel', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    delete userState[ctx.from.id];
    await ctx.reply('Cancelado.');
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

    if (state.action === 'broadcast') {
        delete userState[ctx.from.id];
        const jids = parseNumbers(ctx.message.text);
        if (!jids.length) return ctx.reply('Nenhum número válido.');
        await ctx.reply(`🚀 Disparando para ${jids.length} números...`);
        let ok = 0, fail = 0;
        for (const jid of jids) {
            try { await sendNativeCarousel(jid, promoConfig); ok++; await new Promise(r => setTimeout(r, 1500)); }
            catch (e) { fail++; }
        }
        await ctx.reply(`✅ Finalizado: ${ok} enviados, ${fail} falhas.`);
    }

    if (state.action === 'schedule_time') {
        delete userState[ctx.from.id];
        const parts = ctx.message.text.split('|').map(s => s.trim());
        if (parts.length < 2) return ctx.reply('Formato inválido.');
        const time = parts[0];
        const jids = parseNumbers(parts[1]);
        if (!/^\d{2}:\d{2}$/.test(time) || !jids.length) return ctx.reply('Horário ou números inválidos.');
        const [hour, minute] = time.split(':').map(Number);
        cron.schedule(`${minute} ${hour} * * *`, async () => {
            for (const jid of jids) {
                try { await sendNativeCarousel(jid, promoConfig); await new Promise(r => setTimeout(r, 1500)); } catch (e) {}
            }
            if (ADMIN_CHAT_ID) bot.telegram.sendMessage(ADMIN_CHAT_ID, '✅ Broadcast agendado executado.');
        }, { timezone: 'America/Sao_Paulo' });
        await ctx.reply(`⏰ Agendado para ${time} para ${jids.length} números.`);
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
