
import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import fs from 'node:fs/promises';
import { Telegraf, Markup } from 'telegraf';

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';

// ======================================
// CONFIGURAÇÕES
// ======================================

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_TELEGRAM_ID || '');
const SESSION_DIR = process.env.SESSION_DIR || '/var/data/auth';
const PORT = process.env.PORT || 3000;

if (!TOKEN || !OWNER_ID) {
  throw new Error(
    'Configure TELEGRAM_BOT_TOKEN e OWNER_TELEGRAM_ID.'
  );
}

const logger = pino({ level: 'warn' });

const bot = new Telegraf(TOKEN);
const app = express();

let sock = null;
let initializing = null;
let pairingBusy = false;
let intentionalDisconnect = false;
let connectionState = 'close';

// ======================================
// SERVIDOR
// ======================================

app.get('/', (_, res) => {
  res.send('WhatsApp Test Bot online!');
});

app.get('/health', (_, res) => {
  res.json({
    status: 'online',
    whatsapp: Boolean(sock?.user),
    connection: connectionState
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor iniciado na porta ${PORT}`);
});

// ======================================
// MENU TELEGRAM
// ======================================

function isOwner(ctx) {
  return String(ctx.from?.id) === OWNER_ID;
}

const mainMenu = Markup.inlineKeyboard([
  [Markup.button.callback('📱 Conectar WhatsApp', 'connect')],
  [Markup.button.callback('🔌 Desconectar WhatsApp', 'disconnect')],
  [Markup.button.callback('📊 Status', 'status')],
  [Markup.button.callback('🧪 Testar menu', 'testmenu')]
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

// ======================================
// COMANDOS
// ======================================

bot.command('conectar', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text
    .split(' ')
    .slice(1)
    .join('')
    .replace(/\D/g, '');

  if (!number) {
    return ctx.reply(
      '📱 Envie seu número com DDI e DDD.\n\n' +
      'Exemplo:\n' +
      '/conectar 5511999999999'
    );
  }

  await pairing(ctx, number);
});

bot.action('connect', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  await ctx.reply(
    '📱 Envie seu número internacional.\n' +
    'Exemplo: 5511999999999'
  );
});

bot.command('status', async ctx => {
  if (!isOwner(ctx)) return;
  await showStatus(ctx);
});

bot.action('status', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  await showStatus(ctx);
});

async function showStatus(ctx) {
  if (sock?.user) {
    return ctx.reply(
      '✅ WHATSAPP CONECTADO\n\n' +
      `Conta: ${sock.user.id}`,
      mainMenu
    );
  }

  await ctx.reply(
    '⚪ WHATSAPP DESCONECTADO\n' +
    `Estado: ${connectionState}`,
    mainMenu
  );
}

// ======================================
// DESCONECTAR
// ======================================

bot.command('desconectar', async ctx => {
  if (!isOwner(ctx)) return;

  await disconnectWhatsApp(ctx);
});

bot.action('disconnect', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  await disconnectWhatsApp(ctx);
});

async function disconnectWhatsApp(ctx) {
  if (pairingBusy) {
    return ctx.reply(
      'Aguarde a solicitação de pareamento terminar.'
    );
  }

  intentionalDisconnect = true;

  const oldSocket = sock;
  sock = null;
  connectionState = 'close';

  try {
    if (oldSocket) {
      try {
        if (oldSocket.user) {
          await oldSocket.logout();
        } else {
          oldSocket.end(
            new Error('Desconexão solicitada.')
          );
        }
      } catch (error) {
        console.log('Aviso ao fechar:', error.message);
      }
    }

    await fs.rm(SESSION_DIR, {
      recursive: true,
      force: true
    });

    await ctx.reply(
      '🔌 WHATSAPP DESCONECTADO\n\n' +
      'Sessão local removida.\n' +
      'Você pode solicitar um novo pareamento.',
      mainMenu
    );

  } catch (error) {
    console.error('ERRO AO DESCONECTAR:', error);

    await ctx.reply(
      'Não foi possível limpar a sessão. Confira os logs.'
    );

  } finally {
    intentionalDisconnect = false;
  }
}

// ======================================
// ESPERAR CONEXÃO
// ======================================

function waitForPairingReady(socket, timeout = 30000) {
  return new Promise((resolve, reject) => {
    if (socket !== sock) {
      return reject(new Error('Socket substituído.'));
    }

    if (
      connectionState === 'connecting' ||
      connectionState === 'open'
    ) {
      return resolve();
    }

    const timer = setTimeout(() => {
      socket.ev.off('connection.update', handler);

      reject(
        new Error(
          'Tempo esgotado aguardando inicialização do WhatsApp.'
        )
      );
    }, timeout);

    function handler(update) {
      if (
        update.connection === 'connecting' ||
        update.qr ||
        update.connection === 'open'
      ) {
        clearTimeout(timer);
        socket.ev.off('connection.update', handler);
        resolve();
      }

      if (update.connection === 'close') {
        clearTimeout(timer);
        socket.ev.off('connection.update', handler);

        reject(
          new Error('WhatsApp encerrou a conexão.')
        );
      }
    }

    socket.ev.on('connection.update', handler);
  });
}

// ======================================
// CONECTAR WHATSAPP
// ======================================

async function connectWhatsApp() {
  if (sock?.user) return sock;

  if (initializing) return initializing;

  initializing = (async () => {
    await fs.mkdir(SESSION_DIR, {
      recursive: true
    });

    const { state, saveCreds } =
      await useMultiFileAuthState(SESSION_DIR);

    if (state.creds.registered) {
      throw new Error(
        'Sessão já registrada. Use /desconectar antes de parear novamente.'
      );
    }

    const { version } =
      await fetchLatestBaileysVersion();

    console.log('Versão Baileys:', version);

    const newSocket = makeWASocket({
      version,
      auth: state,
      logger,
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
    connectionState = 'connecting';

    newSocket.ev.on('creds.update', saveCreds);

    newSocket.ev.on('connection.update', async update => {
      const {
        connection,
        lastDisconnect
      } = update;

      if (connection) {
        connectionState = connection;
      }

      console.log(
        'ESTADO WHATSAPP:',
        connection || 'atualização'
      );

      if (connection === 'open') {
        console.log('WhatsApp conectado!');

        try {
          await bot.telegram.sendMessage(
            OWNER_ID,
            '✅ WHATSAPP CONECTADO COM SUCESSO!',
            mainMenu
          );
        } catch (error) {
          console.error('Erro Telegram:', error.message);
        }
      }

      if (connection === 'close') {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        console.error(
          'CONEXÃO ENCERRADA:',
          statusCode,
          lastDisconnect?.error?.message
        );

        if (sock === newSocket) {
          sock = null;
        }

        connectionState = 'close';

        if (
          !intentionalDisconnect &&
          statusCode !== DisconnectReason.loggedOut
        ) {
          setTimeout(() => {
            connectWhatsApp().catch(error => {
              console.error('ERRO RECONEXÃO:', error);
            });
          }, 5000);
        }
      }
    });

    return newSocket;
  })();

  try {
    return await initializing;
  } finally {
    initializing = null;
  }
}

// ======================================
// SOLICITAR PAREAMENTO
// ======================================

async function pairing(ctx, number) {
  if (pairingBusy) {
    return ctx.reply(
      '⏳ Já existe uma solicitação em andamento.'
    );
  }

  if (!/^\d{10,15}$/.test(number)) {
    return ctx.reply(
      '❌ Número inválido. Use DDI + DDD + número.'
    );
  }

  pairingBusy = true;

  try {
    if (sock?.user) {
      return ctx.reply(
        '✅ Já existe um WhatsApp conectado.',
        mainMenu
      );
    }

    await ctx.reply(
      '⏳ Inicializando conexão com WhatsApp...'
    );

    const currentSocket = await connectWhatsApp();

    await waitForPairingReady(currentSocket);

    if (currentSocket !== sock) {
      throw new Error('Socket não está mais ativo.');
    }

    if (currentSocket.user) {
      return ctx.reply('✅ WhatsApp já conectado!');
    }

    console.log(
      'Solicitando código para número:',
      `***${number.slice(-4)}`
    );

    const code =
      await currentSocket.requestPairingCode(number);

    console.log('Código de pareamento gerado.');

    await ctx.reply(
      '🔐 CÓDIGO DE PAREAMENTO\n\n' +
      `${code}\n\n` +
      'No WhatsApp:\n\n' +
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
      '❌ FALHA NO PAREAMENTO\n\n' +
      'Consulte os logs do Render para identificar o erro.'
    );

  } finally {
    pairingBusy = false;
  }
}

// ======================================
// RECEBER NÚMERO PELO TELEGRAM
// ======================================

bot.on('text', async ctx => {
  if (!isOwner(ctx)) return;

  const text = ctx.message.text.trim();

  if (text.startsWith('/')) return;

  const number = text.replace(/\D/g, '');

  if (
    number.length < 10 ||
    number.length > 15
  ) {
    return;
  }

  await pairing(ctx, number);
});

// ======================================
// MENU DE TESTE WHATSAPP
// ======================================

bot.action('testmenu', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  if (!sock?.user) {
    return ctx.reply('Conecte o WhatsApp primeiro.');
  }

  try {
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
            displayText: '🆘 Suporte'
          },
          type: 1
        }
      ],

      headerType: 1
    });

    await ctx.reply('✅ Menu enviado ao WhatsApp.');

  } catch (error) {
    console.error('ERRO MENU:', error);

    await ctx.reply(
      'Falha ao enviar o menu. Confira os logs.'
    );
  }
});

// ======================================
// INICIAR TELEGRAM
// ======================================

bot.catch(error => {
  console.error('ERRO TELEGRAM:', error);
});

await bot.launch();

console.log('🤖 TELEGRAM BOT INICIADO!');

process.once('SIGINT', () => {
  bot.stop('SIGINT');
});

process.once('SIGTERM', () => {
  bot.stop('SIGTERM');
});
