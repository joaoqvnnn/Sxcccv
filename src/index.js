
import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import fs from 'node:fs';

import { Telegraf, Markup } from 'telegraf';

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';

// CONFIGURAÇÕES

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_TELEGRAM_ID || '');
const SESSION_DIR = process.env.SESSION_DIR || './auth';
const PORT = process.env.PORT || 3000;

if (!TOKEN || !OWNER_ID) {
  throw new Error(
    'Configure TELEGRAM_BOT_TOKEN e OWNER_TELEGRAM_ID.'
  );
}

// SERVIDOR

const app = express();

app.get('/', (req, res) => {
  res.send('WhatsApp Test Bot online!');
});

app.get('/health', (req, res) => {
  res.json({
    status: 'online',
    whatsapp: Boolean(sock?.user)
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor iniciado na porta ${PORT}`);
});

// TELEGRAM

const bot = new Telegraf(TOKEN);

let sock = null;
let pairingBusy = false;
let initializing = false;

function isOwner(ctx) {
  return String(ctx.from?.id) === OWNER_ID;
}

const mainMenu = Markup.inlineKeyboard([
  [
    Markup.button.callback(
      '📱 Conectar WhatsApp',
      'connect'
    )
  ],
  [
    Markup.button.callback(
      '📊 Status',
      'status'
    )
  ],
  [
    Markup.button.callback(
      '🧪 Testar menu',
      'testmenu'
    )
  ]
]);

bot.start(async ctx => {
  if (!isOwner(ctx)) {
    return ctx.reply('Acesso não autorizado.');
  }

  await ctx.reply(
    '🤖 PAINEL DE TESTE\n\nEscolha uma opção:',
    mainMenu
  );
});

bot.command('conectar', async ctx => {
  if (!isOwner(ctx)) return;

  await ctx.reply(
    '📱 Envie seu número com DDI e DDD.\n\n' +
    'Exemplo: 5511999999999'
  );
});

bot.action('connect', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  await ctx.reply(
    '📱 Envie seu número com DDI e DDD.\n\n' +
    'Exemplo: 5511999999999'
  );
});

bot.action('status', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  if (sock?.user) {
    await ctx.reply(
      '✅ WhatsApp conectado!\n\n' +
      `Conta: ${sock.user.id}`,
      mainMenu
    );
  } else {
    await ctx.reply(
      '⚪ WhatsApp desconectado.',
      mainMenu
    );
  }
});

bot.action('testmenu', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  if (!sock?.user) {
    return ctx.reply('Conecte o WhatsApp primeiro.');
  }

  try {
    await sendTestMenu();

    await ctx.reply(
      '✅ Menu de teste enviado para seu WhatsApp.'
    );
  } catch (error) {
    console.error('Erro ao enviar menu:', error);

    await ctx.reply(
      'Não foi possível enviar o menu.'
    );
  }
});

// INICIALIZAÇÃO DO WHATSAPP

async function connectWhatsApp() {
  if (sock?.user) return sock;

  if (initializing) {
    throw new Error('Inicialização já em andamento.');
  }

  initializing = true;

  try {
    fs.mkdirSync(SESSION_DIR, {
      recursive: true
    });

    const { state, saveCreds } =
      await useMultiFileAuthState(SESSION_DIR);

    const { version } =
      await fetchLatestBaileysVersion();

    const newSocket = makeWASocket({
      version,
      auth: state,
      logger: pino({
        level: 'warn'
      }),
      printQRInTerminal: false,
      browser: [
        'WhatsApp Test Bot',
        'Chrome',
        '1.0.0'
      ],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000
    });

    sock = newSocket;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async update => {
      const {
        connection,
        lastDisconnect
      } = update;

      console.log(
        'Estado da conexão WhatsApp:',
        connection
      );

      if (connection === 'open') {
        console.log('WhatsApp conectado!');

        try {
          await bot.telegram.sendMessage(
            OWNER_ID,
            '✅ WhatsApp conectado com sucesso!',
            mainMenu
          );
        } catch (error) {
          console.error(error);
        }
      }

      if (connection === 'close') {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        console.error(
          'Conexão encerrada:',
          statusCode,
          lastDisconnect?.error?.message
        );

        if (sock === newSocket) {
          sock = null;
        }

        if (
          statusCode !== DisconnectReason.loggedOut
        ) {
          setTimeout(() => {
            connectWhatsApp().catch(error => {
              console.error(
                'Erro ao reconectar:',
                error
              );
            });
          }, 5000);
        }
      }
    });

    return sock;

  } finally {
    initializing = false;
  }
}

// RECEBIMENTO DO NÚMERO

bot.on('text', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text.replace(/\D/g, '');

  if (
    number.length < 10 ||
    number.length > 15
  ) {
    return;
  }

  if (pairingBusy) {
    return ctx.reply(
      '⏳ Já existe um pareamento em andamento.'
    );
  }

  pairingBusy = true;

  try {
    if (sock?.user) {
      return ctx.reply(
        '✅ WhatsApp já está conectado!',
        mainMenu
      );
    }

    await ctx.reply(
      '⏳ Inicializando conexão com WhatsApp...'
    );

    const currentSocket = await connectWhatsApp();

    // Aguarda a inicialização do socket.
    await new Promise(resolve =>
      setTimeout(resolve, 3000)
    );

    if (currentSocket.user) {
      return ctx.reply(
        '✅ WhatsApp já está conectado!'
      );
    }

    const code =
      await currentSocket.requestPairingCode(number);

    await ctx.reply(
      '🔐 CÓDIGO DE PAREAMENTO\n\n' +
      `${code}\n\n` +
      'No WhatsApp:\n' +
      '1. Abra Configurações.\n' +
      '2. Entre em Dispositivos conectados.\n' +
      '3. Toque em Conectar dispositivo.\n' +
      '4. Escolha conectar com número de telefone.\n' +
      '5. Digite o código apresentado.\n\n' +
      '⚠️ Não compartilhe seu código.'
    );

  } catch (error) {
    console.error(
      'ERRO NO PAREAMENTO:',
      error?.stack || error
    );

    await ctx.reply(
      '❌ Não foi possível gerar o código.\n\n' +
      'Consulte os logs do Render para identificar o erro.'
    );

  } finally {
    pairingBusy = false;
  }
});

// MENU DE TESTE

async function sendTestMenu() {
  if (!sock?.user) {
    throw new Error('WhatsApp desconectado.');
  }

  const jid =
    sock.user.id.split(':')[0] + '@s.whatsapp.net';

  await sock.sendMessage(jid, {
    text:
      '🤖 BOT DE TESTE\n\n' +
      'Olá! Escolha uma opção abaixo:',

    footer: 'Demonstração',

    buttons: [
      {
        buttonId: 'services',
        buttonText: {
          displayText: '🛍️ Assinaturas Premium'
        },
        type: 1
      },
      {
        buttonId: 'account',
        buttonText: {
          displayText: '👤 Minha conta'
        },
        type: 1
      },
      {
        buttonId: 'support',
        buttonText: {
          displayText: '🆘 Contato do Suporte'
        },
        type: 1
      }
    ],

    headerType: 1
  });
}

// TRATAMENTO DE ERROS

bot.catch(error => {
  console.error(
    'ERRO NO TELEGRAM:',
    error
  );
});

// INICIAR BOT

bot.launch();

console.log(
  '🤖 Telegram Test Bot iniciado!'
);

process.once('SIGINT', () => {
  bot.stop('SIGINT');
});

process.once('SIGTERM', () => {
  bot.stop('SIGTERM');
});
