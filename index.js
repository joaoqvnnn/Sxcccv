const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    getInteractiveResponse
} = require('@whiskeysockets/baileys');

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
const CONFIG_FILE = 'bot_config.json';

// Controle anti rate-overlimit
let lastPairingAttempt = 0;
const PAIRING_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutos

// Configuração padrão (editável pelo Telegram)
let botConfig = {
    welcomeText: '👋 Olá! Bem-vindo(a) ao nosso canal de ofertas.\n\nAqui você confere seu saldo e escolhe os melhores serviços.',
    welcomeFooter: 'Toque em uma opção abaixo:',
    buyButtonText: '🛒 Comprar Produto',
    profileButtonText: '👤 Perfil',
    buyMenuText: '🛒 *Comprar Produto*\n\n📱 Número: {number}\n💰 Saldo: R$ {balance}\n\nToque em "📂 Ver Serviços" para conferir os produtos disponíveis.',
    buyMenuFooter: 'Promoções por tempo limitado',
    servicesButtonText: '📂 Ver Serviços',
    servicesListTitle: '📂 Serviços Disponíveis',
    servicesListBody: 'Escolha um produto para ver os detalhes:',
    servicesListFooter: 'Toque em um item para selecionar',
    confirmText: '✅ *Pedido Confirmado!*\n\n🎯 Produto: {product}\n💰 Valor: R$ {price}\n\nEm breve enviaremos o link de acesso.',
    profileText: '👤 *Seu Perfil*\n\n📱 Número: {number}\n💰 Saldo: R$ {balance}\n🆔 ID: {id}',
    services: [
        { id: 'netflix', title: 'Netflix 4K', description: 'R$ 19,90/mês - 4 telas + Ultra HD', price: 19.90 },
        { id: 'spotify', title: 'Spotify Premium', description: 'R$ 14,90/mês - Sem anúncios', price: 14.90 },
        { id: 'disney', title: 'Disney+ Premium', description: 'R$ 24,90/mês - 4K UHD', price: 24.90 }
    ]
};

if (fs.existsSync(CONFIG_FILE)) {
    try { botConfig = { ...botConfig, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch (e) {}
}
function saveConfig() {
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(botConfig, null, 2)); } catch (e) {}
}

// Dados de usuários (simulado - em produção use banco de dados)
const users = {};

function getUser(jid) {
    const number = jid.split('@')[0];
    if (!users[number]) {
        users[number] = {
            number: number,
            balance: (Math.random() * 100 + 10).toFixed(2), // Saldo aleatório entre 10 e 110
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
        await bot.telegram.sendMessage(ADMIN_CHAT_ID, `⏳ Aguarde ${remaining} minuto(s) antes de tentar parear novamente.`);
        return;
    }
    lastPairingAttempt = now;
    await closeSocket();
    clearAuthDir();
    pendingPairNumber = phoneNumber.replace(/\D/g, '');
    await connectToWhatsApp(pendingPairNumber);
}

// ---- FUNÇÕES DE ENVIO DE MENSAGENS INTERATIVAS ----
async function sendWelcome(jid, user) {
    const text = botConfig.welcomeText.replace('{number}', user.number).replace('{balance}', user.balance);
    await sock.sendMessage(jid, {
        interactive: {
            header: { title: '🤖 Atendimento' },
            body: { text },
            footer: { text: botConfig.welcomeFooter },
            nativeFlow: {
                buttons: [
                    { type: 'quick_reply', id: 'menu_buy', text: botConfig.buyButtonText },
                    { type: 'quick_reply', id: 'menu_profile', text: botConfig.profileButtonText }
                ]
            }
        }
    });
}

async function sendBuyMenu(jid, user) {
    const text = botConfig.buyMenuText
        .replace('{number}', user.number)
        .replace('{balance}', user.balance);

    await sock.sendMessage(jid, {
        list: {
            title: '🛒 Comprar Produto',
            body: text,
            footer: botConfig.buyMenuFooter,
            buttonText: botConfig.servicesButtonText,
            sections: [
                {
                    title: 'Serviços',
                    rows: botConfig.services.map(s => ({
                        id: 'buy_' + s.id,
                        title: s.title,
                        description: s.description
                    }))
                }
            ]
        }
    });
}

async function sendProfile(jid, user) {
    const text = botConfig.profileText
        .replace('{number}', user.number)
        .replace('{balance}', user.balance)
        .replace('{id}', user.id);
    await sock.sendMessage(jid, { text });
}

async function sendConfirmation(jid, product) {
    const text = botConfig.confirmText
        .replace('{product}', product.title)
        .replace('{price}', product.price.toFixed(2).replace('.', ','));
    await sock.sendMessage(jid, { text });
}

// ---- MANIPULADOR DE RESPOSTAS INTERATIVAS ----
async function handleInteractiveReply(msg) {
    const response = getInteractiveResponse(msg);
    if (!response) return;

    const jid = msg.key.remoteJid;
    if (!jid) return;
    const user = getUser(jid);

    // Respostas de quick_reply (botões do menu principal)
    if (response.type === 'template') {
        if (response.id === 'menu_buy') {
            await sendBuyMenu(jid, user);
        } else if (response.id === 'menu_profile') {
            await sendProfile(jid, user);
        }
        return;
    }

    // Respostas de lista (seleção de serviço)
    if (response.type === 'list') {
        const selectedId = response.id;
        if (selectedId && selectedId.startsWith('buy_')) {
            const serviceId = selectedId.replace('buy_', '');
            const service = botConfig.services.find(s => s.id === serviceId);
            if (service) {
                await sendConfirmation(jid, service);
            }
        }
        return;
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

        // Escuta todas as mensagens
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify' && type !== 'append') return;
            for (const msg of messages) {
                if (!msg.message) continue;
                try {
                    // Verifica se é uma resposta interativa (botão ou lista)
                    const interactive = getInteractiveResponse(msg);
                    if (interactive) {
                        await handleInteractiveReply(msg);
                        continue;
                    }

                    // Se for mensagem de texto comum, verifica comandos simples
                    const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
                    const jid = msg.key.remoteJid;
                    if (!jid) continue;

                    if (text.toLowerCase() === 'menu' || text.toLowerCase() === 'oi' || text.toLowerCase() === 'olá') {
                        const user = getUser(jid);
                        await sendWelcome(jid, user);
                    }
                } catch (e) {
                    console.error('Erro ao processar mensagem:', e.message);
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
                    await bot.telegram.sendMessage(
                        ADMIN_CHAT_ID,
                        `🔑 *Código de Pareamento:* \`${code}\`\n\nDigite no WhatsApp em:\n*Aparelhos Conectados > Conectar com número de telefone*`,
                        { parse_mode: 'Markdown' }
                    );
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

// ---- COMANDOS DO TELEGRAM (PAINEL ADMIN) ----
bot.start(async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return ctx.reply('Acesso negado.');
    await ctx.reply(
        `🤖 *Painel do Bot de Vendas*\n\n` +
        `Status: ${isConnected ? '✅ Conectado' : '❌ Desconectado'}\n\n` +
        `*Comandos:*\n` +
        `/pair - Conectar WhatsApp\n` +
        `/desconectar - Limpar sessão\n` +
        `/status - Ver status\n` +
        `/config - Ver configurações atuais\n` +
        `/setwelcome - Editar texto de boas-vindas\n` +
        `/setbuybutton - Editar texto do botão Comprar\n` +
        `/setprofilebutton - Editar texto do botão Perfil\n` +
        `/setbuytext - Editar texto da tela de compra\n` +
        `/setservicesbutton - Editar texto do botão Ver Serviços\n` +
        `/setservices - Editar lista de serviços\n` +
        `/setconfirm - Editar texto de confirmação\n` +
        `/setprofiletext - Editar texto do perfil\n` +
        `/test - Enviar mensagem de teste para você`,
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

bot.command('config', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    let txt = `⚙️ *Configurações Atuais*\n\n`;
    txt += `*Boas-vindas:*\n${botConfig.welcomeText}\n\n`;
    txt += `*Botão Comprar:* ${botConfig.buyButtonText}\n`;
    txt += `*Botão Perfil:* ${botConfig.profileButtonText}\n`;
    txt += `*Botão Ver Serviços:* ${botConfig.servicesButtonText}\n\n`;
    txt += `*Serviços (${botConfig.services.length}):*\n`;
    botConfig.services.forEach(s => { txt += `- ${s.title} (${s.id}): R$ ${s.price}\n`; });
    await ctx.reply(txt, { parse_mode: 'Markdown' });
});

bot.command('setwelcome', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setwelcome\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setwelcome Seu texto aqui');
    botConfig.welcomeText = raw; saveConfig();
    await ctx.reply('✅ Texto de boas-vindas atualizado.');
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

bot.command('setbuytext', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setbuytext\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setbuytext Texto da tela de compra');
    botConfig.buyMenuText = raw; saveConfig();
    await ctx.reply('✅ Texto da tela de compra atualizado.');
});

bot.command('setservicesbutton', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setservicesbutton\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setservicesbutton Novo texto');
    botConfig.servicesButtonText = raw; saveConfig();
    await ctx.reply('✅ Botão Ver Serviços atualizado.');
});

bot.command('setservices', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setservices\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setservices id|Título|Descrição|Preço (um por linha)');
    const lines = raw.split('\n').map(l => l.trim()).filter(l => l);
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
    if (!newServices.length) return ctx.reply('Formato inválido. Use: id|Título|Descrição|Preço');
    botConfig.services = newServices; saveConfig();
    await ctx.reply(`✅ Lista de serviços atualizada (${newServices.length} itens).`);
});

bot.command('setconfirm', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setconfirm\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setconfirm Texto de confirmação');
    botConfig.confirmText = raw; saveConfig();
    await ctx.reply('✅ Texto de confirmação atualizado.');
});

bot.command('setprofiletext', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    const raw = ctx.message.text.replace(/^\/setprofiletext\s*/i, '').trim();
    if (!raw) return ctx.reply('Use: /setprofiletext Texto do perfil');
    botConfig.profileText = raw; saveConfig();
    await ctx.reply('✅ Texto do perfil atualizado.');
});

bot.command('test', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) return ctx.reply('❌ WhatsApp não conectado.');
    const target = TEST_NUMBER || (sock.user?.id?.split(':')[0] || '').replace(/\D/g, '');
    if (!target) return ctx.reply('❌ Configure TEST_NUMBER no Render.');
    const user = getUser(`${target}@s.whatsapp.net`);
    await sendWelcome(`${target}@s.whatsapp.net`, user);
    await ctx.reply('✅ Mensagem de boas-vindas enviada!');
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

// ---- EXPRESS PARA RENDER ----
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
