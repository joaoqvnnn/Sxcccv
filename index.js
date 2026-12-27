// 1. IMPORTAÇÕES
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const { Telegraf } = require('telegraf');
const pino = require('pino');
const express = require('express');
const cron = require('node-cron');

// 2. CONFIGURAÇÕES (via variáveis de ambiente do Render)
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;
const WHATSAPP_NUMBER = process.env.WHATSAPP_NUMBER?.replace(/\D/g, ''); // Apenas dígitos
const TEST_NUMBER = process.env.TEST_NUMBER?.replace(/\D/g, '');
const PORT = process.env.PORT || 3000;

// 3. INICIALIZAÇÃO DO BOT DO TELEGRAM
const bot = new Telegraf(TELEGRAM_BOT_TOKEN);

// 4. ESTADO GLOBAL DO WHATSAPP
let sock = null;
let isConnected = false;
let pairingCodeRequested = false; // Evita múltiplos pedidos de código

// 5. FUNÇÃO PARA CONECTAR AO WHATSAPP (COM CORREÇÕES)
async function connectToWhatsApp() {
    pairingCodeRequested = false;

    // Dica: Em produção no Render, use um disco persistente (ex: /var/data)
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        // Correção crítica: macOS evita bloqueios (erro 405) do WhatsApp
        browser: Browsers.macOS('Chrome'),
        // OBRIGATÓRIO: autoConnect: false para controlar o momento exato do pareamento
        autoConnect: false,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        // 1. O código SÓ deve ser pedido aqui: quando o primeiro QR é gerado (socket pronto)
        if (qr && !pairingCodeRequested && !sock.authState.creds.registered) {
            pairingCodeRequested = true;
            try {
                if (!WHATSAPP_NUMBER) {
                    console.error('WHATSAPP_NUMBER não configurado.');
                    return;
                }

                // A API do Baileys já aguarda a resposta do WhatsApp e rejeita se houver erro
                const code = await sock.requestPairingCode(WHATSAPP_NUMBER);
                console.log(`Código de Pareamento: ${code}`);

                // Envia o código para o seu painel no Telegram
                if (ADMIN_CHAT_ID) {
                    await bot.telegram.sendMessage(
                        ADMIN_CHAT_ID,
                        `🔑 *Código de Pareamento:* \`${code}\`\n\nDigite no WhatsApp do celular em: Aparelhos Conectados > Conectar com número de telefone.`,
                        { parse_mode: 'Markdown' }
                    );
                }
            } catch (error) {
                console.error('Erro ao solicitar código de pareamento:', error);
                pairingCodeRequested = false; // Permite tentar novamente no próximo QR
                if (ADMIN_CHAT_ID) {
                    await bot.telegram.sendMessage(ADMIN_CHAT_ID, `❌ Falha ao gerar código: ${error.message}`);
                }
            }
        }

        if (connection === 'open') {
            console.log('✅ WhatsApp conectado!');
            isConnected = true;
            pairingCodeRequested = false;
            if (ADMIN_CHAT_ID) await bot.telegram.sendMessage(ADMIN_CHAT_ID, '✅ WhatsApp conectado com sucesso!');
        }

        if (connection === 'close') {
            isConnected = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            console.log(`Conexão fechada. Código: ${statusCode}. Reconectando: ${shouldReconnect}`);

            if (shouldReconnect) {
                // Se fechar com 515 (restartRequired após digitar o código), reconecta normalmente
                setTimeout(() => connectToWhatsApp(), 5000);
            } else {
                if (ADMIN_CHAT_ID) await bot.telegram.sendMessage(ADMIN_CHAT_ID, '⚠️ Sessão desconectada. Apague a pasta auth_info_baileys e pareie novamente.');
            }
        }
    });

    // Inicia a conexão após registrar todos os listeners
    sock.connect();
}

// 6. FUNÇÃO PARA ENVIAR CARROSSEL (FORMATO ATUALIZADO PARA BAILEYS 7.x)
async function sendCarousel(jid, cards) {
    if (!isConnected || !sock) {
        throw new Error('WhatsApp não está conectado.');
    }

    const message = {
        interactive: {
            body: 'Confira as promoções de streaming!',
            carousel: {
                cards: cards.map(card => ({
                    header: {
                        image: { url: card.imageUrl }
                    },
                    body: card.text,
                    footer: card.footer || '',
                    buttons: [
                        {
                            type: 'cta_url',
                            text: card.buttonText,
                            url: card.buttonUrl
                        }
                    ]
                }))
            }
        }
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

bot.start(async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) {
        return ctx.reply('Acesso negado.');
    }
    await ctx.reply('🤖 *Painel Administrativo do WhatsApp*\n\nUse /pair para conectar seu número.\nUse /testcarousel para enviar o carrossel de teste.', { parse_mode: 'Markdown' });
});

bot.command('pair', async (ctx) => {
    if (String(ctx.from.id) !== ADMIN_CHAT_ID) return;

    if (isConnected) {
        return ctx.reply('✅ O WhatsApp já está conectado.');
    }
    if (pairingCodeRequested) {
        return ctx.reply('🔄 O código de pareamento já foi solicitado. Verifique a mensagem anterior.');
    }
    await ctx.reply('🔄 Iniciando processo de conexão... O código de pareamento será enviado em breve.');
    connectToWhatsApp();
});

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
        const recipientJid = `${TEST_NUMBER}@s.whatsapp.net`;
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
