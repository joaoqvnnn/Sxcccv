const baileys = require('@whiskeysockets/baileys');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    proto,
    generateWAMessageFromContent,
    generateWAMessageContent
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

let promoConfig = {
    title: '🔥 Streamings Grátis / Promoções',
    footer: 'Deslize para o lado 👉',
    cards: [
        { imageUrl: 'https://picsum.photos/800/400?1', text: 'Google Play', buttonText: 'Clica Aqui', buttonUrl: 'https://play.google.com' },
        { imageUrl: 'https://picsum.photos/800/400?2', text: 'Netflix Grátis', buttonText: 'Assinar Agora', buttonUrl: 'https://netflix.com' },
        { imageUrl: 'https://picsum.photos/800/400?3', text: 'Spotify Premium', buttonText: 'Ouvir Agora', buttonUrl: 'https://spotify.com' },
        { imageUrl: 'https://picsum.photos/800/400?4', text: 'Disney+', buttonText: 'Ver Promoção', buttonUrl: 'https://disneyplus.com' },
        { imageUrl: 'https://picsum.photos/800/400?5', text: 'HBO Max', buttonText: 'Aproveitar', buttonUrl: 'https://hbomax.com' },
        { imageUrl: 'https://picsum.photos/800/400?6', text: 'Prime Video', buttonText: 'Conhecer', buttonUrl: 'https://primevideo.com' },
        { imageUrl: 'https://picsum.photos/800/400?7', text: 'Paramount+', buttonText: 'Acessar', buttonUrl: 'https://paramountplus.com' }
    ]
};

if (fs.existsSync(CONFIG_FILE)) {
    try {
        promoConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch (e) {}
}

function saveConfig() {
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(promoConfig, null, 2));
    } catch (e) {}
}

// ---- ESTADO ----
const bot = new Telegraf(TELEGRAM_BOT_TOKEN);
let sock = null;
let isConnected = false;
let connGeneration = 0;
let pendingPairNumber = null;
let pairingCodeRequested = false;
let reconnectTimer = null;
const userState = {};

process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason?.message || reason);
});

// ---- CONEXÃO WHATSAPP ----
function clearAuthDir() {
    try {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    } catch (e) {}
}

async function closeSocket() {
    connGeneration++;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (sock) {
        try {
            sock.ev.removeAllListeners();
            sock.end(undefined);
        } catch (e) {}
        sock = null;
    }
    isConnected = false;
    pairingCodeRequested = false;
}

async function startPairing(phoneNumber) {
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
        try {
            const res = await fetchLatestBaileysVersion();
            version = res.version;
        } catch (e) {
            version = [2, 3000, 1023223821];
        }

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

        sock.ev.on('connection.update', async (update) => {
            if (myGen !== connGeneration) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr && !pairingCodeRequested && !sock.authState.creds.registered && pendingPairNumber) {
                pairingCodeRequested = true;
                try {
                    const code = await sock.requestPairingCode(pendingPairNumber);
                    await bot.telegram.sendMessage(
                        ADMIN_CHAT_ID,
                        `🔑 *Código de Pareamento:* \`${code}\`\n\nDigite no WhatsApp: Aparelhos Conectados > Conectar com número de telefone.`,
                        { parse_mode: 'Markdown' }
                    );
                } catch (error) {
                    pairingCodeRequested = false;
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro ao gerar código: ${error.message}`);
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
                    reconnectTimer = setTimeout(() => {
                        if (myGen === connGeneration) connectToWhatsApp(null);
                    }, 1500);
                } else if ([DisconnectReason.loggedOut, 401, 403].includes(statusCode)) {
                    clearAuthDir();
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, '⚠️ Sessão encerrada. Use /pair para conectar novamente.');
                } else {
                    reconnectTimer = setTimeout(() => {
                        if (myGen === connGeneration) connectToWhatsApp(pendingPairNumber);
                    }, 6000);
                }
            }
        });
    } catch (err) {
        console.error('Erro connectToWhatsApp:', err);
        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro na conexão: ${err.message}`);
    }
}

// ---- DOWNLOAD E MÍDIA ----
async function downloadImageAsBuffer(url) {
    const response = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: 30000,
        headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    return Buffer.from(response.data);
}

async function prepareImageMessage(buffer) {
    try {
        const content = await generateWAMessageContent(
            { image: buffer },
            { upload: sock.waUploadToServer }
        );
        return content.imageMessage || null;
    } catch (e) {
        console.error('Erro prepareImageMessage:', e.message);
        return null;
    }
}

// ---- CARROSSEL NATIVO COM NÓ <biz> ----
async function sendNativeCarousel(jid, config) {
    if (!isConnected || !sock) throw new Error('WhatsApp não conectado.');

    const cardsProto = [];
    for (const card of config.cards) {
        const buffer = await downloadImageAsBuffer(card.imageUrl);
        const imageMessage = await prepareImageMessage(buffer);

        cardsProto.push({
            header: {
                title: card.text,
                hasMediaAttachment: !!imageMessage,
                imageMessage
            },
            body: { text: card.text },
            footer: { text: '' },
            nativeFlowMessage: {
                buttons: [{
                    name: 'cta_url',
                    buttonParamsJson: JSON.stringify({
                        display_text: card.buttonText,
                        url: card.buttonUrl,
                        merchant_url: card.buttonUrl
                    })
                }],
                messageParamsJson: ''
            }
        });
    }

    const interactiveMessage = proto.Message.InteractiveMessage.create({
        body: { text: config.title },
        footer: { text: config.footer },
        header: { title: config.title, hasMediaAttachment: false },
        carouselMessage: {
            cards: cardsProto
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

    await sock.relayMessage(jid, msg.message, {
        messageId: msg.key.id,
        additionalNodes: [
            {
                tag: 'biz',
                attrs: {},
                content: [
                    {
                        tag: 'interactive',
                        attrs: { type: 'native_flow', v: '1' },
                        content: [{ tag: 'native_flow', attrs: { name: 'mixed' } }]
                    }
                ]
            }
        ]
    });
}

// ---- ENVIO GARANTIDO (IMAGEM + LINK/ BOTÃO) ----
async function sendSequentialCards(jid, config) {
    if (!isConnected || !sock) throw new Error('WhatsApp não conectado.');

    await sock.sendMessage(jid, { text: `*${config.title}*\n${config.footer}` });

    for (const card of config.cards) {
        try {
            const buffer = await downloadImageAsBuffer(card.imageUrl);
            const imageMessage = await prepareImageMessage(buffer);

            // Tenta enviar com botão nativo cta_url + nó biz
            if (imageMessage) {
                try {
                    const interactiveMessage = proto.Message.InteractiveMessage.create({
                        body: { text: `*${card.text}*` },
                        footer: { text: config.footer || '' },
                        header: {
                            title: card.text,
                            hasMediaAttachment: true,
                            imageMessage
                        },
                        nativeFlowMessage: {
                            buttons: [{
                                name: 'cta_url',
                                buttonParamsJson: JSON.stringify({
                                    display_text: card.buttonText,
                                    url: card.buttonUrl,
                                    merchant_url: card.buttonUrl
                                })
                            }],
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

                    await sock.relayMessage(jid, msg.message, {
                        messageId: msg.key.id,
                        additionalNodes: [
                            {
                                tag: 'biz',
                                attrs: {},
                                content: [
                                    {
                                        tag: 'interactive',
                                        attrs: { type: 'native_flow', v: '1' },
                                        content: [{ tag: 'native_flow', attrs: { name: 'mixed' } }]
                                    }
                                ]
                            }
                        ]
                    });
                } catch (btnErr) {
                    // Fallback para imagem normal + link no texto
                    await sock.sendMessage(jid, {
                        image: buffer,
                        caption: `*${card.text}*\n\n👉 ${card.buttonText}: ${card.buttonUrl}`
                    });
                }
            } else {
                await sock.sendMessage(jid, {
                    image: buffer,
                    caption: `*${card.text}*\n\n👉 ${card.buttonText}: ${card.buttonUrl}`
                });
            }
        } catch (e) {
            // Fallback final: só texto com link
            await sock.sendMessage(jid, {
                text: `*${card.text}*\n\n👉 ${card.buttonText}: ${card.buttonUrl}`
            });
        }
        await new Promise(r => setTimeout(r, 1000));
    }
}

function parseNumbers(text) {
    return text
        .split(/[\s,;\n]+/)
        .map(n => n.replace(/\D/g, ''))
        .filter(n => n.length >= 10)
        .map(n => `${n}@s.whatsapp.net`);
}

// ---- TELEGRAM ----
bot.start(async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return ctx.reply('Acesso negado.');
    await ctx.reply(
        `🤖 *Painel WhatsApp Promo*\n\n` +
        `Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\n\n` +
        `Comandos:\n/pair - Conectar número\n/desconectar - Limpar sessão\n/status - Ver status\n/cards - Ver cards\n/card - Editar card\n/testcarousel - Carrossel nativo\n/testbotoes - Cards com botão/fallback\n/broadcast - Disparar\n/schedule - Agendar`,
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
    await closeSocket();
    clearAuthDir();
    pendingPairNumber = null;
    await ctx.reply('🧹 Sessão limpa e desconectada.');
});

bot.command('status', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    await ctx.reply(`Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\nPareamento: ${pendingPairNumber || 'nenhum'}`);
});

bot.command('cards', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    let txt = `📋 *Cards (${promoConfig.cards.length})*\n\n`;
    promoConfig.cards.forEach((c, i) => {
        txt += `${i + 1}. *${c.text}*\nBotão: ${c.buttonText} -> ${c.buttonUrl}\nImg: ${c.imageUrl}\n\n`;
    });
    txt += `Formatos aceitos:\n/card 1 | Google Play | Clica Aqui | https://link | https://imagem.jpg\n/card 1 | Google Play | https://link`;
    await ctx.reply(txt, { parse_mode: 'Markdown', disable_web_page_preview: true });
});

bot.command('card', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/card\s*/i, '');
    const parts = raw.split('|').map(s => s.trim());
    if (parts.length < 3) {
        return ctx.reply('Formato: /card 1 | Título | TextoBotão | https://link | https://imagem.jpg\nOu: /card 1 | Título | https://link');
    }
    const idx = parseInt(parts[0], 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= promoConfig.cards.length) {
        return ctx.reply(`Índice inválido. Use 1 a ${promoConfig.cards.length}.`);
    }

    const old = promoConfig.cards[idx];
    let text, buttonText, buttonUrl, imageUrl;

    if (parts.length >= 5) {
        [ , text, buttonText, buttonUrl, imageUrl ] = parts;
    } else if (parts.length === 4) {
        [ , text, buttonText, buttonUrl ] = parts;
        imageUrl = old.imageUrl;
    } else {
        [ , text, buttonUrl ] = parts;
        buttonText = 'Clique Aqui';
        imageUrl = old.imageUrl;
    }

    promoConfig.cards[idx] = { text, buttonText, buttonUrl, imageUrl };
    saveConfig();
    await ctx.reply(`✅ Card ${idx + 1} atualizado!\n*${text}* -> ${buttonText}: ${buttonUrl}`, { parse_mode: 'Markdown' });
});

bot.command('testcarousel', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = TEST_NUMBER || pendingPairNumber || (sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    try {
        await sendNativeCarousel(`${target}@s.whatsapp.net`, promoConfig);
        await ctx.reply('✅ Carrossel nativo enviado!');
    } catch (e) {
        await ctx.reply(`❌ Falha no carrossel: ${e.message}\nUse /testbotoes.`);
    }
});

bot.command('testbotoes', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = TEST_NUMBER || pendingPairNumber || (sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    try {
        await sendSequentialCards(`${target}@s.whatsapp.net`, promoConfig);
        await ctx.reply('✅ Cards sequenciais enviados!');
    } catch (e) {
        await ctx.reply(`❌ Erro: ${e.message}`);
    }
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
        if (phone.length < 10) return ctx.reply('❌ Número inválido. Envie com DDI.');
        await ctx.reply('🔄 Limpando sessão e iniciando pareamento...');
        await startPairing(phone);
    }

    if (state.action === 'broadcast') {
        delete userState[ctx.from.id];
        const jids = parseNumbers(ctx.message.text);
        if (!jids.length) return ctx.reply('Nenhum número válido.');
        await ctx.reply(`🚀 Disparando para ${jids.length} números...`);
        let ok = 0, fail = 0;
        for (const jid of jids) {
            try {
                await sendNativeCarousel(jid, promoConfig).catch(() => sendSequentialCards(jid, promoConfig));
                ok++;
                await new Promise(r => setTimeout(r, 1500));
            } catch (e) {
                fail++;
            }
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
                try {
                    await sendNativeCarousel(jid, promoConfig).catch(() => sendSequentialCards(jid, promoConfig));
                    await new Promise(r => setTimeout(r, 1500));
                } catch (e) {}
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
