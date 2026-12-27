// 1. IMPORTAÇÕES
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const { Telegraf } = require('telegraf');
const pino = require('pino');
const express = require('express');
const cron = require('node-cron');

// 2. CONFIGURAÇÕES (via variáveis de ambiente do Render)
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;
const PORT = process.env.PORT || 3000;

// 3. INICIALIZAÇÃO DO BOT DO TELEGRAM
const bot = new Telegraf(TELEGRAM_BOT_TOKEN);

// 4. ESTADO GLOBAL DO WHATSAPP
let sock = null;
let isConnected = false;
let qrCode = null;
let pairingCode = null;

// 5. FUNÇÃO PARA CONECTAR AO WHATSAPP (COM AS CORREÇÕES)
async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        // CORREÇÃO 1: Usar a plataforma macOS para evitar erro 405
        browser: Browsers.macOS('Google Chrome'),
        // Permite que o Baileys gerencie a reconexão automaticamente
        autoConnect: false,
    });

    // Salva as credenciais sempre que forem atualizadas
    sock.ev.on('creds.update', saveCreds);

    // CORREÇÃO 2: Aguardar o evento de conexão para solicitar o código
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            qrCode = qr;
            console.log('QR Code recebido. Use /qr no Telegram para visualizar.');
        }

        if (connection === 'connecting') {
            console.log('Conectando ao WhatsApp...');
            // Se não estiver registrado, solicita o código de pareamento aqui
            if (!sock.authState.creds.registered && !pairingCode) {
                // O número deve ser apenas dígitos, com código do país (ex: 5511999999999)
                const phoneNumber = process.env.WHATSAPP_NUMBER; 
                if (phoneNumber) {
                    try {
                        // CORREÇÃO 2: Solicitar o código somente agora
                        pairingCode = await sock.requestPairingCode(phoneNumber);
                        console.log(`Código de Pareamento: ${pairingCode}`);
                        // Opcional: Enviar o código para o Telegram
                        if (ADMIN_CHAT_ID) {
                            await bot.telegram.sendMessage(ADMIN_CHAT_ID, `🔑 *Código de Pareamento:* \`${pairingCode}\`\n\nDigite no WhatsApp do seu celular.`, { parse_mode: 'Markdown' });
                        }
                    } catch (error) {
                        console.error('Erro ao solicitar código de pareamento:', error);
                    }
                }
            }
        }

        if (connection === 'open') {
            console.log('✅ WhatsApp conectado com sucesso!');
            isConnected = true;
            pairingCode = null;
            if (ADMIN_CHAT_ID) {
                await bot.telegram.sendMessage(ADMIN_CHAT_ID, '✅ WhatsApp conectado com sucesso!');
            }
        }

        if (connection === 'close') {
            isConnected = false;
            const statusCode = (lastDisconnect.error)?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log(`Conexão fechada. Código: ${statusCode}. Reconectando: ${shouldReconnect}`);

            // Código 515 é normal após o pareamento. O Baileys vai reconectar.
            if (shouldReconnect) {
                // Recria o socket para tentar novamente
                setTimeout(() => connectToWhatsApp(), 5000);
            } else {
                console.log('Dispositivo deslogado. Apague a pasta auth_info_baileys e pareie novamente.');
            }
        }
    });
}

// 6. FUNÇÃO PARA ENVIAR CARROSSEL (Exemplo com 7 cards)
async function sendCarousel(jid, cards) {
    if (!isConnected || !sock) {
        throw new Error('WhatsApp não está conectado.');
    }

    // A estrutura do carrossel no Baileys
    const message = {
        text: 'Confira as promoções de streaming!',
        footer: 'Clique em um card para saber mais.',
        cards: cards.map(card => ({
            image: { url: card.imageUrl },
            body: card.text,
            footer: card.footer || '',
            buttons: [
                {
                    type: 'cta_url',
                    text: card.buttonText,
                    url: card.buttonUrl,
                }
            ]
        }))
    };

    try {
        await sock.sendMessage(jid, message);
        console.log(`Carrossel enviado para ${jid}`);
    } catch (error) {
        console.error('Erro ao enviar carrossel:', error);
        throw error;
    }
}

// 7. COMANDOS DO TELEGRAM (PAINEL ADMIN)

// Inicia o bot e mostra o menu
bot.start(async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) {
        return ctx.reply('Acesso negado.');
    }
    await ctx.reply('🤖 *Painel Administrativo do WhatsApp*\n\nUse /pair para conectar seu número.', { parse_mode: 'Markdown' });
});

// Comando para iniciar o pareamento
bot.command('pair', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    
    if (isConnected) {
        return ctx.reply('✅ O WhatsApp já está conectado.');
    }
    if (pairingCode) {
        return ctx.reply(`🔑 *Código de Pareamento:* \`${pairingCode}\`\n\nDigite no WhatsApp do seu celular.`, { parse_mode: 'Markdown' });
    }
    await ctx.reply('🔄 Iniciando processo de conexão... O código de pareamento será enviado em breve.');
    connectToWhatsApp();
});

// Comando para visualizar o QR Code (se o pareamento por código falhar)
bot.command('qr', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (qrCode) {
        // Você pode usar uma biblioteca como 'qrcode' para gerar uma imagem do QR Code
        // e enviar como foto. Exemplo simplificado:
        await ctx.reply('QR Code disponível. Use uma biblioteca como "qrcode" para gerar a imagem.');
    } else {
        await ctx.reply('Nenhum QR Code disponível no momento.');
    }
});

// Comando para enviar o carrossel de teste
bot.command('testcarousel', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;
    if (!isConnected) {
        return ctx.reply('❌ WhatsApp não está conectado. Use /pair primeiro.');
    }

    const cards = [
        { imageUrl: 'https://exemplo.com/netflix.jpg', text: 'Netflix Grátis', buttonText: 'Assinar', buttonUrl: 'https://seu-link-de-afiliado.com/netflix' },
        { imageUrl: 'https://exemplo.com/spotify.jpg', text: 'Spotify Premium', buttonText: 'Ouvir Agora', buttonUrl: 'https://seu-link-de-afiliado.com/spotify' },
        { imageUrl: 'https://exemplo.com/disney.jpg', text: 'Disney+', buttonText: 'Ver Promoção', buttonUrl: 'https://seu-link-de-afiliado.com/disney' },
        { imageUrl: 'https://exemplo.com/hbo.jpg', text: 'HBO Max', buttonText: 'Aproveitar', buttonUrl: 'https://seu-link-de-afiliado.com/hbo' },
        { imageUrl: 'https://exemplo.com/prime.jpg', text: 'Prime Video', buttonText: 'Conhecer', buttonUrl: 'https://seu-link-de-afiliado.com/prime' },
        { imageUrl: 'https://exemplo.com/apple.jpg', text: 'Apple TV+', buttonText: 'Saiba Mais', buttonUrl: 'https://seu-link-de-afiliado.com/appletv' },
        { imageUrl: 'https://exemplo.com/paramount.jpg', text: 'Paramount+', buttonText: 'Acessar', buttonUrl: 'https://seu-link-de-afiliado.com/paramount' }
    ];

    try {
        // Substitua pelo número do destinatário no formato: 5511999999999@s.whatsapp.net
        const recipientJid = `${process.env.TEST_NUMBER}@s.whatsapp.net`;
        await sendCarousel(recipientJid, cards);
        await ctx.reply('✅ Carrossel de teste enviado com sucesso!');
    } catch (error) {
        await ctx.reply(`❌ Erro ao enviar carrossel: ${error.message}`);
    }
});

// 8. SERVIDOR EXPRESS PARA O RENDER
const app = express();
app.get('/', (req, res) => {
    res.send(`WhatsApp Bot está rodando. Conectado: ${isConnected}`);
});
app.get('/health', (req, res) => {
    res.status(200).send('OK');
});
app.listen(PORT, () => {
    console.log(`Servidor Express rodando na porta ${PORT}`);
});

// 9. INICIALIZAÇÃO
console.log('🚀 Iniciando o bot...');
bot.launch().then(() => {
    console.log('Bot do Telegram iniciado.');
});

// Inicia a conexão com o WhatsApp automaticamente na inicialização
connectToWhatsApp();

// Habilita o encerramento gracioso
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
