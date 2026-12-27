const baileys = require('@whiskeysockets/baileys');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    proto,
    generateWAMessageFromContent,
    getInteractiveResponse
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

// Configuração padrão editável
let promoConfig = {
    title: '🔥 Streamings Grátis / Promoções',
    footer: 'Deslize para o lado 👉',
    cards: [
        { imageUrl: 'https://picsum.photos/800/400?1', title: 'Google Play', body: 'Google Play', buttonText: 'Clica Aqui', productName: 'Google Play', price: 'R$ 0,00', link: 'https://play.google.com' },
        { imageUrl: 'https://picsum.photos/800/400?2', title: 'Netflix Grátis', body: 'Netflix Grátis', buttonText: 'Assinar Agora', productName: 'Netflix', price: 'R$ 19,90/mês', link: 'https://netflix.com' }
    ]
};

if (fs.existsSync(CONFIG_FILE)) {
    try { promoConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) {}
}
function saveConfig() {
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(promoConfig, null, 2)); } catch (e) {}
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
function clearAuthDir() { try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {} }
async function closeSocket() {
    connGeneration++;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (sock) { try { sock.ev.removeAllListeners(); sock.end(undefined); } catch (e) {} sock = null; }
    isConnected = false;
    pairingCodeRequested = false;
}
async function startPairing(phoneNumber) {
    await closeSocket(); clearAuthDir();
    pendingPairNumber = phoneNumber.replace(/\D/g, '');
    await connectToWhatsApp(pendingPairNumber);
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

        sock.ev.on('connection.update', async (update) => {
            if (myGen !== connGeneration) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr && !pairingCodeRequested && !sock.authState.creds.registered && pendingPairNumber) {
                pairingCodeRequested = true;
                try {
                    const code = await sock.requestPairingCode(pendingPairNumber);
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, `🔑 *Código de Pareamento:* \`${code}\`\n\nDigite no WhatsApp: Aparelhos Conectados > Conectar com número de telefone.`, { parse_mode: 'Markdown' });
                } catch (error) {
                    pairingCodeRequested = false;
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Erro ao gerar código: ${error.message}`);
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

// ---- DOWNLOAD E MÍDIA ----
async function downloadImageAsBuffer(url) {
    const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000, maxRedirects: 5, headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 12)' } });
    return Buffer.from(response.data);
}

// ---- CARROSSEL NATIVO COM BOTÕES QUICK_REPLY ----
async function sendNativeCarousel(jid, config) {
    if (!isConnected || !sock) throw new Error('WhatsApp não conectado.');
    if (!config.cards || config.cards.length < 2) throw new Error('Use entre 2 e 10 cards.');
    if (config.cards.length > 10) throw new Error('Máximo de 10 cards no carrossel.');

    const cards = [];
    for (let i = 0; i < config.cards.length; i++) {
        const card = config.cards[i];
        const imageBuffer = await downloadImageAsBuffer(card.imageUrl);

        cards.push({
            header: {
                image: imageBuffer
            },
            body: card.body || card.title,
            footer: 'Promoção exclusiva',
            buttons: [
                {
                    type: 'quick_reply',
                    id: `card_${i}`,
                    text: card.buttonText
                }
            ]
        });
        await new Promise(r => setTimeout(r, 300));
    }

    await sock.sendMessage(jid, {
        interactive: {
            body: config.title,
            footer: config.footer,
            carousel: { cards }
        }
    });
    console.log(`Carrossel nativo enviado para ${jid}`);
}

// ---- RESPOSTA AO CLIQUE DO BOTÃO (QUICK_REPLY) ----
sock?.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
        if (!msg.message) continue;
        const response = getInteractiveResponse(msg);
        if (!response) continue;

        // Só trata quick_reply de carrossel (type === 'template')
        if (response.type !== 'template') continue;

        const id = response.id; // ex: "card_0"
        if (typeof id !== 'string' || !id.startsWith('card_')) continue;

        const idx = parseInt(id.replace('card_', ''), 10);
        const card = promoConfig.cards[idx];
        if (!card) continue;

        const replyJid = msg.key.remoteJid;
        const textoResposta = `✅ *${card.productName}*\n💰 Valor: ${card.price}\n🔗 Link: ${card.link}`;

        await sock.sendMessage(replyJid, { text: textoResposta });
    }
});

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
        `/cards - Ver todos os cards\n` +
        `/card - Editar um card (completo)\n` +
        `/addcard - Adicionar card\n` +
        `/delcard - Remover último card\n` +
        `/settitle - Editar título do carrossel\n` +
        `/setfooter - Editar rodapé do carrossel\n` +
        `/testcarousel - Enviar carrossel deslizável\n` +
        `/broadcast - Disparar para lista\n` +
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

bot.command('status', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    await ctx.reply(`Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}`);
});

bot.command('settitle', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/settitle\s*/i, '');
    if (!raw) return ctx.reply('Use: /settitle Seu título aqui');
    promoConfig.title = raw;
    saveConfig();
    await ctx.reply(`✅ Título atualizado para:\n${raw}`);
});

bot.command('setfooter', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setfooter\s*/i, '');
    promoConfig.footer = raw;
    saveConfig();
    await ctx.reply(`✅ Rodapé atualizado para:\n${raw || '(vazio)'}`);
});

bot.command('cards', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    let txt = `📋 *Cards (${promoConfig.cards.length})*\n\n`;
    promoConfig.cards.forEach((c, i) => {
        txt += `${i + 1}. *${c.title}*\n   Botão: ${c.buttonText}\n   Produto: ${c.productName} | ${c.price}\n   Link: ${c.link}\n   Img: ${c.imageUrl}\n\n`;
    });
    txt += `Editar card:\n/card 1 | Título | TextoBotão | NomeProduto | Preço | Link | Imagem`;
    await ctx.reply(txt, { parse_mode: 'Markdown', disable_web_page_preview: true });
});

bot.command('card', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/card\s*/i, '');
    const parts = raw.split('|').map(s => s.trim());
    if (parts.length < 7) {
        return ctx.reply('Formato: /card 1 | Título | TextoBotão | NomeProduto | Preço | Link | Imagem');
    }
    const idx = parseInt(parts[0], 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= promoConfig.cards.length) {
        return ctx.reply(`Índice inválido. Use 1 a ${promoConfig.cards.length}.`);
    }
    const [, title, buttonText, productName, price, link, imageUrl] = parts;
    promoConfig.cards[idx] = { title, buttonText, productName, price, link, imageUrl, body: title };
    saveConfig();
    await ctx.reply(`✅ Card ${idx + 1} atualizado!`);
});

bot.command('addcard', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (promoConfig.cards.length >= 10) return ctx.reply('⚠️ Limite do WhatsApp é 10 cards.');
    const raw = ctx.message.text.replace(/^\/addcard\s*/i, '');
    const parts = raw.split('|').map(s => s.trim());
    if (parts.length < 6) {
        return ctx.reply('Formato: /addcard Título | TextoBotão | NomeProduto | Preço | Link | Imagem');
    }
    const [title, buttonText, productName, price, link, imageUrl] = parts;
    promoConfig.cards.push({ title, buttonText, productName, price, link, imageUrl, body: title });
    saveConfig();
    await ctx.reply(`✅ Card adicionado! Total: ${promoConfig.cards.length}/10`);
});

bot.command('delcard', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (promoConfig.cards.length <= 2) return ctx.reply('⚠️ Mínimo de 2 cards para carrossel.');
    promoConfig.cards.pop();
    saveConfig();
    await ctx.reply(`🗑️ Último card removido. Total: ${promoConfig.cards.length}`);
});

bot.command('testcarousel', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = TEST_NUMBER || pendingPairNumber || (sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    try {
        await sendNativeCarousel(`${target}@s.whatsapp.net`, promoConfig);
        await ctx.reply('✅ Carrossel nativo enviado!');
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

function parseNumbers(text) {
    return text.split(/[\s,;\n]+/).map(n => n.replace(/\D/g, '')).filter(n => n.length >= 10).map(n => `${n}@s.whatsapp.net`);
}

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
