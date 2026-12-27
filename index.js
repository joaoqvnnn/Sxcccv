const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    proto
} = require('@whiskeysockets/baileys');
const { Telegraf } = require('telegraf');
const pino = require('pino');
const express = require('express');
const cron = require('node-cron');
const fs = require('fs');
const axios = require('axios'); // Necessário para baixar as imagens

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || '');
const WHATSAPP_NUMBER = (process.env.WHATSAPP_NUMBER || '').replace(/\D/g, '');
const TEST_NUMBER = (process.env.TEST_NUMBER || WHATSAPP_NUMBER).replace(/\D/g, '');
const PORT = process.env.PORT || 3000;

const CONFIG_FILE = 'promo_config.json';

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
    try { promoConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {}
}
function saveConfig() { try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(promoConfig, null, 2)); } catch (e) {} }

const bot = new Telegraf(TELEGRAM_BOT_TOKEN);
let sock = null;
let isConnected = false;
let pairingCodeRequested = false;
let connectionLock = false; // Evita múltiplas conexões simultâneas
const userState = {};

async function connectToWhatsApp() {
    if (connectionLock || isConnected) return; // Evita duplicidade
    connectionLock = true;
    pairingCodeRequested = false;

    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.macOS('Chrome'),
        autoConnect: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !pairingCodeRequested && !sock.authState.creds.registered) {
            pairingCodeRequested = true;
            try {
                const code = await sock.requestPairingCode(WHATSAPP_NUMBER);
                if (ADMIN_CHAT_ID) {
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, `🔑 *Código:* \`${code}\``, { parse_mode: 'Markdown' });
                }
            } catch (error) {
                pairingCodeRequested = false;
                if (ADMIN_CHAT_ID) await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro no pareamento: ${error.message}`);
            }
        }

        if (connection === 'open') {
            isConnected = true;
            connectionLock = false;
            pairingCodeRequested = false;
            if (ADMIN_CHAT_ID) await bot.telegram.sendMessage(ADMIN_CHAT_ID, '✅ WhatsApp conectado com sucesso!');
        }

        if (connection === 'close') {
            isConnected = false;
            connectionLock = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            // Código 515 é normal após pareamento. Só reconecta se não for logout.
            if (statusCode !== DisconnectReason.loggedOut) {
                setTimeout(() => connectToWhatsApp(), 5000);
            } else if (ADMIN_CHAT_ID) {
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, '⚠️ Sessão desconectada. Apague auth_info_baileys e pareie novamente.');
            }
        }
    });

    sock.connect();
}

// Baixa a imagem como Buffer para evitar o erro "fetch failed"
async function downloadImageAsBuffer(url) {
    const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
    return Buffer.from(response.data, 'binary');
}

// Envio garantido: baixa as imagens e envia cada card com botão
async function sendCardsWithButtons(jid, config) {
    if (!isConnected || !sock) throw new Error('WhatsApp não conectado.');
    await sock.sendMessage(jid, { text: `*${config.title}*\n${config.footer}` });

    for (const card of config.cards) {
        try {
            const imageBuffer = await downloadImageAsBuffer(card.imageUrl);
            await sock.sendMessage(jid, {
                image: imageBuffer,
                caption: `*${card.text}*`,
                interactiveButtons: [{
                    name: 'cta_url',
                    buttonParamsJson: JSON.stringify({ display_text: card.buttonText, url: card.buttonUrl })
                }]
            });
        } catch (e) {
            // Fallback: envia texto com o link caso a imagem falhe
            await sock.sendMessage(jid, {
                text: `*${card.text}*\n\n👉 ${card.buttonText}: ${card.buttonUrl}`
            });
        }
        await new Promise(r => setTimeout(r, 800));
    }
}

function parseNumbers(text) {
    return text.split(/[\s,;\n]+/).map(n => n.replace(/\D/g, '')).filter(n => n.length >= 10).map(n => `${n}@s.whatsapp.net`);
}

// ---- COMANDOS TELEGRAM ----
bot.start(async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return ctx.reply('Acesso negado.');
    await ctx.reply(`🤖 *Painel WhatsApp Promo*\n\nStatus: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\n\nComandos: /pair, /status, /cards, /testbotoes, /broadcast, /schedule`, { parse_mode: 'Markdown' });
});

bot.command('pair', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (isConnected) return ctx.reply('✅ Já conectado.');
    await ctx.reply('🔄 Iniciando pareamento...');
    connectToWhatsApp();
});

bot.command('status', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    await ctx.reply(`Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\nNúmero: ${WHATSAPP_NUMBER}`);
});

bot.command('cards', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    let txt = `📋 *Cards (${promoConfig.cards.length})*\n\n`;
    promoConfig.cards.forEach((c, i) => { txt += `${i + 1}. *${c.text}* -> ${c.buttonText}\n${c.buttonUrl}\n\n`; });
    txt += `Para editar: /card 1 | Título | TextoBotão | https://link | https://imagem.jpg`;
    await ctx.reply(txt, { parse_mode: 'Markdown', disable_web_page_preview: true });
});

bot.command('card', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const parts = ctx.message.text.replace(/^\/card\s*/i, '').split('|').map(s => s.trim());
    if (parts.length < 5) return ctx.reply('Formato: /card 1 | Título | TextoBotão | https://link | https://imagem.jpg');
    const idx = parseInt(parts[0], 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= promoConfig.cards.length) return ctx.reply('Índice inválido.');
    promoConfig.cards[idx] = { text: parts[1], buttonText: parts[2], buttonUrl: parts[3], imageUrl: parts[4] };
    saveConfig();
    await ctx.reply(`✅ Card ${idx + 1} atualizado!`);
});

bot.command('testbotoes', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    if (!TEST_NUMBER) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    try {
        await sendCardsWithButtons(`${TEST_NUMBER}@s.whatsapp.net`, promoConfig);
        await ctx.reply('✅ Cards com botões enviados!');
    } catch (e) { await ctx.reply(`❌ Erro: ${e.message}`); }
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
    await ctx.reply('⏰ Envie: HH:MM | 5511999999999, 5511888888888');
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

    if (state.action === 'broadcast') {
        delete userState[ctx.from.id];
        const jids = parseNumbers(ctx.message.text);
        if (!jids.length) return ctx.reply('Nenhum número válido.');
        await ctx.reply(`🚀 Disparando para ${jids.length} números...`);
        let ok = 0, fail = 0;
        for (const jid of jids) {
            try { await sendCardsWithButtons(jid, promoConfig); ok++; await new Promise(r => setTimeout(r, 1500)); }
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
                try { await sendCardsWithButtons(jid, promoConfig); await new Promise(r => setTimeout(r, 1500)); } catch (e) {}
            }
            if (ADMIN_CHAT_ID) bot.telegram.sendMessage(ADMIN_CHAT_ID, '✅ Broadcast agendado executado.');
        }, { timezone: 'America/Sao_Paulo' });
        await ctx.reply(`⏰ Agendado para ${time} para ${jids.length} números.`);
    }
});

const app = express();
app.get('/', (req, res) => res.send(`Bot rodando. Conectado: ${isConnected}`));
app.get('/health', (req, res) => res.status(200).send('OK'));
app.listen(PORT, () => console.log(`Servidor na porta ${PORT}`));

bot.launch().then(() => console.log('Bot Telegram iniciado.'));
connectToWhatsApp();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
