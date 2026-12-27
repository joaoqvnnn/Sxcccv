const baileys = require('@whiskeysockets/baileys');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    proto,
    generateWAMessageFromContent
} = baileys;
const { Telegraf } = require('telegraf');
const pino = require('pino');
const express = require('express');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const https = require('https');
const axios = require('axios');

// ---- CONFIGURAÇÕES ----
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const PORT = process.env.PORT || 3000;

// Pasta de sessão (use /var/data/auth_info_baileys se tiver Persistent Disk no Render)
const AUTH_DIR = process.env.AUTH_DIR || 'auth_info_baileys';
const CONFIG_FILE = 'promo_config.json';

// Agente IPv4 para evitar ENETUNREACH / ETIMEDOUT no Render
const ipv4HttpsAgent = new https.Agent({
    family: 4,
    keepAlive: true,
    timeout: 60000
});

// Configuração padrão dos 7 cards (editável pelo Telegram com /card)
let promoConfig = {
    title: '🔥 Streamings Grátis / Promoções',
    footer: 'Deslize para o lado 👉',
    cards: [
        { imageUrl: 'https://images.unsplash.com/photo-1574375927938-d5a98e8ffe85?w=800', text: 'Netflix Grátis', buttonText: 'Assinar Agora', buttonUrl: 'https://seu-link.com/netflix' },
        { imageUrl: 'https://images.unsplash.com/photo-1614680376593-902f74cf0d41?w=800', text: 'Spotify Premium', buttonText: 'Ouvir Agora', buttonUrl: 'https://seu-link.com/spotify' },
        { imageUrl: 'https://images.unsplash.com/photo-1611162617213-7d7a39e9b1d7?w=800', text: 'Disney+', buttonText: 'Ver Promoção', buttonUrl: 'https://seu-link.com/disney' },
        { imageUrl: 'https://images.unsplash.com/photo-1593784991095-a205069470b6?w=800', text: 'HBO Max', buttonText: 'Aproveitar', buttonUrl: 'https://seu-link.com/hbo' },
        { imageUrl: 'https://images.unsplash.com/photo-1574375927938-d5a98e8ffe85?w=800', text: 'Prime Video', buttonText: 'Conhecer', buttonUrl: 'https://seu-link.com/prime' },
        { imageUrl: 'https://images.unsplash.com/photo-1611162616475-46b635cb6868?w=800', text: 'Apple TV+', buttonText: 'Saiba Mais', buttonUrl: 'https://seu-link.com/appletv' },
        { imageUrl: 'https://images.unsplash.com/photo-1611162618071-b39a2ec055fb?w=800', text: 'Paramount+', buttonText: 'Acessar', buttonUrl: 'https://seu-link.com/paramount' }
    ]
};

if (fs.existsSync(CONFIG_FILE)) {
    try {
        promoConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch (e) {
        console.error('Erro ao ler promo_config.json, usando padrão.');
    }
}

function saveConfig() {
    try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(promoConfig, null, 2));
    } catch (e) {
        console.error('Erro ao salvar config:', e.message);
    }
}

// ---- ESTADO GLOBAL ----
const bot = new Telegraf(TELEGRAM_BOT_TOKEN);
let sock = null;
let isConnected = false;
let connGeneration = 0; // Evita eventos duplicados de conexões antigas
let pendingPairNumber = null;
let pairingCodeRequested = false;
let reconnectTimer = null;
const userState = {};

// Evita que erros não tratados de WebSocket derrubem o processo no Render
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
    } catch (e) {
        console.error('Erro ao limpar auth:', e.message);
    }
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
            agent: ipv4HttpsAgent,
            fetchAgent: ipv4HttpsAgent,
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

            // Só pede código quando QR é gerado (socket pronto) e ainda não registrado
            if (qr && !pairingCodeRequested && !sock.authState.creds.registered && pendingPairNumber) {
                pairingCodeRequested = true;
                try {
                    const code = await sock.requestPairingCode(pendingPairNumber);
                    console.log('Código gerado:', code);
                    await bot.telegram.sendMessage(
                        ADMIN_CHAT_ID,
                        `🔑 *Código de Pareamento:* \`${code}\`\n\nDigite no WhatsApp do celular em:\n*Aparelhos Conectados > Conectar com número de telefone*\n\nNúmero: ${pendingPairNumber}`,
                        { parse_mode: 'Markdown' }
                    );
                } catch (error) {
                    console.error('Erro pairing:', error);
                    pairingCodeRequested = false;
                    await bot.telegram.sendMessage(
                        ADMIN_CHAT_ID,
                        `❌ Erro ao gerar código: ${error.message}\n\nSe for rate-overlimit, aguarde 15 minutos e use /pair novamente.`
                    );
                }
            }

            if (connection === 'open') {
                isConnected = true;
                pairingCodeRequested = false;
                pendingPairNumber = null;
                const userJid = sock.user?.id || '';
                await bot.telegram.sendMessage(
                    ADMIN_CHAT_ID,
                    `✅ WhatsApp conectado com sucesso!\nID: ${userJid}`
                );
            }

            if (connection === 'close') {
                isConnected = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                console.log('Conexão fechada. Código:', statusCode);

                // 515 / restartRequired: normal após digitar o código. Reconecta com creds salvas!
                if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, '🔄 Código aceito! Finalizando conexão...');
                    reconnectTimer = setTimeout(() => {
                        if (myGen === connGeneration) connectToWhatsApp(null);
                    }, 1500);
                } else if (
                    statusCode === DisconnectReason.loggedOut ||
                    statusCode === 401 ||
                    statusCode === 403
                ) {
                    clearAuthDir();
                    await bot.telegram.sendMessage(
                        ADMIN_CHAT_ID,
                        '⚠️ Sessão encerrada/bloqueada. Use /pair para conectar novamente.'
                    );
                } else {
                    // Timeout / queda de rede: tenta reconectar sem apagar creds
                    const delay = 6000;
                    reconnectTimer = setTimeout(() => {
                        if (myGen === connGeneration) connectToWhatsApp(pendingPairNumber);
                    }, delay);
                }
            }
        });
    } catch (err) {
        console.error('Erro connectToWhatsApp:', err);
        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro na conexão: ${err.message}`);
    }
}

// ---- DOWNLOAD E ENVIO DE CARDS ----
async function downloadImageAsBuffer(url) {
    const response = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: 30000,
        httpsAgent: ipv4HttpsAgent,
        headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    return Buffer.from(response.data, 'binary');
}

async function uploadImageToWA(buffer) {
    if (typeof baileys.prepareWAMessageMedia !== 'function') return null;
    try {
        const media = await baileys.prepareWAMessageMedia(
            { image: buffer },
            { upload: sock.waUploadToServer }
        );
        return media.imageMessage || null;
    } catch (e) {
        console.error('Erro upload mídia WA:', e.message);
        return null;
    }
}

// Envia cada card com imagem + botão nativo de link direto (mais garantido no WhatsApp comum)
async function sendSequentialCards(jid, config) {
    if (!isConnected || !sock) throw new Error('WhatsApp não conectado.');
    await sock.sendMessage(jid, { text: `*${config.title}*\n${config.footer}` });

    for (const card of config.cards) {
        try {
            const buffer = await downloadImageAsBuffer(card.imageUrl);
            const imageMessage = await uploadImageToWA(buffer);

            if (imageMessage) {
                const msg = generateWAMessageFromContent(jid, {
                    viewOnceMessage: {
                        message: {
                            messageContextInfo: {
                                deviceListMetadata: {},
                                deviceListMetadataVersion: 2
                            },
                            interactiveMessage: proto.Message.InteractiveMessage.fromObject({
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
                                    }]
                                }
                            })
                        }
                    }
                }, { userJid: sock.user.id });

                await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
            } else {
                // Fallback: imagem normal com botão/link no texto
                await sock.sendMessage(jid, {
                    image: buffer,
                    caption: `*${card.text}*\n\n👉 ${card.buttonText}: ${card.buttonUrl}`
                });
            }
        } catch (e) {
            await sock.sendMessage(jid, {
                text: `*${card.text}*\n\n👉 ${card.buttonText}: ${card.buttonUrl}`
            });
        }
        await new Promise(r => setTimeout(r, 1000));
    }
}

// Tenta enviar carrossel nativo (deslizável) em uma única mensagem
async function sendNativeCarousel(jid, config) {
    if (!isConnected || !sock) throw new Error('WhatsApp não conectado.');

    const cardsProto = [];
    for (const card of config.cards) {
        const buffer = await downloadImageAsBuffer(card.imageUrl);
        const imageMessage = await uploadImageToWA(buffer);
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
                }]
            }
        });
    }

    const msg = generateWAMessageFromContent(jid, {
        viewOnceMessage: {
            message: {
                messageContextInfo: {
                    deviceListMetadata: {},
                    deviceListMetadataVersion: 2
                },
                interactiveMessage: proto.Message.InteractiveMessage.fromObject({
                    body: { text: config.title },
                    footer: { text: config.footer },
                    header: { title: config.title, hasMediaAttachment: false },
                    carouselMessage: { cards: cardsProto }
                })
            }
        }
    }, { userJid: sock.user.id });

    await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
}

function parseNumbers(text) {
    return text
        .split(/[\s,;\n]+/)
        .map(n => n.replace(/\D/g, ''))
        .filter(n => n.length >= 10)
        .map(n => `${n}@s.whatsapp.net`);
}

// ---- COMANDOS TELEGRAM ----
bot.start(async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return ctx.reply('Acesso negado.');
    await ctx.reply(
        `🤖 *Painel WhatsApp Promo*\n\n` +
        `Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\n\n` +
        `Comandos:\n` +
        `/pair - Conectar número\n` +
        `/desconectar - Limpar sessão\n` +
        `/status - Ver status\n` +
        `/cards - Ver/editar os 7 cards\n` +
        `/testcarousel - Testar carrossel nativo\n` +
        `/testbotoes - Testar 7 cards com botão (garantido)\n` +
        `/broadcast - Disparar para lista\n` +
        `/schedule - Agendar disparo\n` +
        `/cancel - Cancelar`,
        { parse_mode: 'Markdown' }
    );
});

bot.command('pair', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (isConnected) return ctx.reply('✅ Já conectado. Use /desconectar antes se quiser trocar de número.');
    userState[ctx.from.id] = { action: 'awaiting_phone' };
    await ctx.reply('📱 Envie o número do WhatsApp com DDI, apenas dígitos.\nExemplo: `573180771569`', { parse_mode: 'Markdown' });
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
    await ctx.reply(`Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\nNúmero em pareamento: ${pendingPairNumber || 'nenhum'}`);
});

bot.command('cards', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    let txt = `📋 *Cards (${promoConfig.cards.length})*\n\n`;
    promoConfig.cards.forEach((c, i) => {
        txt += `${i + 1}. *${c.text}*\nBotão: ${c.buttonText} -> ${c.buttonUrl}\nImg: ${c.imageUrl}\n\n`;
    });
    txt += `Para editar:\n/card 1 | Título | TextoBotão | https://link | https://imagem.jpg`;
    await ctx.reply(txt, { parse_mode: 'Markdown', disable_web_page_preview: true });
});

bot.command('card', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const parts = ctx.message.text.replace(/^\/card\s*/i, '').split('|').map(s => s.trim());
    if (parts.length < 5) return ctx.reply('Formato: /card 1 | Título | TextoBotão | https://link | https://imagem.jpg');
    const idx = parseInt(parts[0], 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= promoConfig.cards.length) return ctx.reply('Índice inválido.');
    promoConfig.cards[idx] = {
        text: parts[1],
        buttonText: parts[2],
        buttonUrl: parts[3],
        imageUrl: parts[4]
    };
    saveConfig();
    await ctx.reply(`✅ Card ${idx + 1} atualizado!`);
});

bot.command('testbotoes', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = (process.env.TEST_NUMBER || pendingPairNumber || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    try {
        await sendSequentialCards(`${target}@s.whatsapp.net`, promoConfig);
        await ctx.reply('✅ 7 cards com botões enviados!');
    } catch (e) {
        await ctx.reply(`❌ Erro: ${e.message}`);
    }
});

bot.command('testcarousel', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = (process.env.TEST_NUMBER || pendingPairNumber || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    try {
        await sendNativeCarousel(`${target}@s.whatsapp.net`, promoConfig);
        await ctx.reply('✅ Carrossel nativo enviado!');
    } catch (e) {
        await ctx.reply(`❌ Falha no carrossel nativo: ${e.message}\nUse /testbotoes.`);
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
        await ctx.reply('🔄 Limpando sessão antiga e iniciando pareamento...');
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
                await sendSequentialCards(jid, promoConfig);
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
                    await sendSequentialCards(jid, promoConfig);
                    await new Promise(r => setTimeout(r, 1500));
                } catch (e) {}
            }
            if (ADMIN_CHAT_ID) bot.telegram.sendMessage(ADMIN_CHAT_ID, '✅ Broadcast agendado executado.');
        }, { timezone: 'America/Sao_Paulo' });
        await ctx.reply(`⏰ Agendado para ${time} para ${jids.length} números.`);
    }
});

// ---- EXPRESS PARA O RENDER ----
const app = express();
app.get('/', (req, res) => res.send(`Bot rodando. Conectado: ${isConnected}`));
app.get('/health', (req, res) => res.status(200).send('OK'));
app.listen(PORT, () => console.log(`Servidor na porta ${PORT}`));

// Auto-ping opcional para manter o Render acordado se RENDER_EXTERNAL_URL existir
if (process.env.RENDER_EXTERNAL_URL) {
    setInterval(() => {
        axios.get(`${process.env.RENDER_EXTERNAL_URL}/health`, {
            timeout: 15000,
            httpsAgent: ipv4HttpsAgent
        }).catch(() => {});
    }, 4 * 60 * 1000);
}

// ---- INICIALIZAÇÃO ----
bot.launch().then(() => console.log('Bot Telegram iniciado.'));

// Só tenta conectar automaticamente se já existir sessão registrada
(async () => {
    try {
        if (fs.existsSync(AUTH_DIR)) {
            const credsFile = path.join(AUTH_DIR, 'creds.json');
            if (fs.existsSync(credsFile)) {
                const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
                if (creds.registered) {
                    await connectToWhatsApp(null);
                }
            }
        }
    } catch (e) {}
})();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
