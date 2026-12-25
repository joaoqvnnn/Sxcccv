
import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Telegraf, Markup } from 'telegraf';

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';

// ==============================
// CONFIGURAÇÕES
// ==============================

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_TELEGRAM_ID || '');
const SESSION_DIR = process.env.SESSION_DIR || '/var/data/auth';
const PORT = process.env.PORT || 3000;

if (!TOKEN || !OWNER_ID) {
  throw new Error('Configure as variáveis do Telegram.');
}

// ==============================
// SERVIDOR
// ==============================

const app = express();

app.get('/', (_, res) => {
  res.send('WhatsApp Test Bot online!');
});

app.get('/health', (_, res) => {
  res.json({
    status: 'online',
    whatsapp: Boolean(sock?.user)
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor online na porta ${PORT}`);
});

// ==============================
// TELEGRAM
// ==============================

const bot = new Telegraf(TOKEN);

let sock = null;
let initializing = null;
let pairingBusy = false;
let intentionalDisconnect = false;

const logger = pino({ level: 'warn' });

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
    '🤖 PAINEL DE CONTROLE\n\nEscolha uma opção:',
    mainMenu
  );
});

// ==============================
// COMANDO CONECTAR
// ==============================

bot.command('conectar', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text
    .split(' ')
    .slice(1)
    .join('')
    .replace(/\D/g, '');

  if (!number) {
    return ctx.reply(
      '📱 Envie seu número internacional.\n\n' +
      'Exemplo:\n' +
      '/conectar 5511999999999\n\n' +
      'Não use +, espaços ou traços.'
    );
  }

  await pairing(ctx, number);
});

// Botão conectar

bot.action('connect', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  await ctx.reply(
    '📱 Digite seu número com DDI e DDD.\n\n' +
    'Exemplo: 5511999999999\n\n' +
    'Use somente números.'
  );
});

// ==============================
// STATUS
// ==============================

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
    '⚪ WHATSAPP DESCONECTADO',
    mainMenu
  );
}

// ==============================
// DESCONECTAR
// ==============================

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
  intentionalDisconnect = true;

  const oldSocket = sock;
  sock = null;

  try {
    if (oldSocket) {
      try {
        if (oldSocket.user) {
          await oldSocket.logout();
        } else {
          oldSocket.end(
            new Error('Desconexão solicitada pelo proprietário.')
          );
        }
      } catch (error) {
        console.log(
          'Aviso ao encerrar sessão:',
          error.message
        );
      }
    }

    // Remove as credenciais antigas para novo pareamento.
    await fs.rm(SESSION_DIR, {
      recursive: true,
      force: true
    });

    await ctx.reply(
      '🔌 WHATSAPP DESCONECTADO\n\n' +
      'Sessão local removida.\n' +
      'Você poderá solicitar um novo pareamento.',
      mainMenu
    );

  } catch (error) {
    console.error('Erro ao desconectar:', error);

    await ctx.reply(
      'Não foi possível limpar a sessão. Verifique os logs.'
    );
  } finally {
    intentionalDisconnect = false;
  }
}

// ==============================
// INICIAR SOCKET
// ==============================

async function connectWhatsApp() {
  if (sock?.user) return sock;

  if (initializing) {
    return initializing;
  }

  initializing = (async () => {
    await fs.mkdir(SESSION_DIR, {
      recursive: true
    });

    const { state, saveCreds } =
      await useMultiFileAuthState(SESSION_DIR);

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

    newSocket.ev.on('creds.update', saveCreds);

    newSocket.ev.on('connection.update', async update => {
      const {
        connection,
        lastDisconnect
      } = update;

      console.log('WhatsApp:', connection);

      if (connection === 'open') {
        console.log('WhatsApp conectado com sucesso.');

        try {
          await bot.telegram.sendMessage(
            OWNER_ID,
            '✅ WHATSAPP CONECTADO!',
            mainMenu
          );
        } catch (error) {
          console.error('Telegram:', error.message);
        }
      }

      if (connection === 'close') {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        console.log(
          'Conexão encerrada:',
          statusCode,
          lastDisconnect?.error?.message
        );

        if (sock === newSocket) {
          sock = null;
        }

        if (
          !intentionalDisconnect &&
          statusCode !== DisconnectReason.loggedOut
        ) {
          setTimeout(() => {
            connectWhatsApp().catch(error => {
              console.error('Reconexão:', error);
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

// ==============================
// PAREAMENTO
// ==============================

async function pairing(ctx, number) {
  if (pairingBusy) {
    return ctx.reply(
      '⏳ Já existe uma solicitação de pareamento.'
    );
  }

  if (!/^\d{10,15}$/.test(number)) {
    return ctx.reply(
      '❌ Número inválido.\n' +
      'Use DDI + DDD + número, somente dígitos.'
    );
  }

  pairingBusy = true;

  try {
    if (sock?.user) {
      return ctx.reply(
        '✅ Já existe um WhatsApp conectado.\n' +
        'Use /desconectar antes de conectar outro.'
      );
    }

    await ctx.reply(
      '⏳ Inicializando conexão com WhatsApp...'
    );

    const currentSocket = await connectWhatsApp();

    // Aguarda a abertura do transporte.
    await new Promise(resolve =>
      setTimeout(resolve, 5000)
    );

    if (currentSocket !== sock) {
      throw new Error('Socket foi encerrado durante o pareamento.');
    }

    if (currentSocket.user) {
      return ctx.reply('✅ WhatsApp já conectado!');
    }

    if (currentSocket.authState?.creds?.registered) {
      throw new Error(
        'Sessão já registrada. Use /desconectar e tente novamente.'
      );
    }

    console.log('Solicitando código de pareamento...');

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
      '5. Digite o código recebido.\n\n' +
      '⚠️ Não compartilhe o código.'
    );

  } catch (error) {
    console.error(
      'ERRO NO PAREAMENTO:',
      error?.stack || error
    );

    await ctx.reply(
      '❌ Não foi possível gerar o código.\n\n' +
      'Consulte os logs do Render para identificar o motivo.'
    );

  } finally {
    pairingBusy = false;
  }
}

// Receber número enviado depois do botão Conectar.

bot.on('text', async ctx => {
  if (!isOwner(ctx)) return;

  const text = ctx.message.text.trim();

  if (text.startsWith('/')) return;

  const number = text.replace(/\D/g, '');

  if (number.length < 10 || number.length > 15) {
    return;
  }

  await pairing(ctx, number);
});

// ==============================
// MENU DE TESTE
// ==============================

bot.action('testmenu', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  if (!sock?.user) {
    return ctx.reply('Conecte o WhatsApp primeiro.');
  }

  const jid =
    sock.user.id.split(':')[0] + '@s.whatsapp.net';

  try {
    await sock.sendMessage(jid, {
      text: '🤖 BOT DE TESTE\n\nEscolha uma opção:',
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

    await ctx.reply('✅ Menu de teste enviado.');

  } catch (error) {
    console.error('Erro no menu:', error);

    await ctx.reply(
      'Falha ao enviar o menu. Verifique os logs.'
    );
  }
});

// ==============================
// ERROS E INICIALIZAÇÃO
// ==============================

bot.catch(error => {
  console.error('ERRO TELEGRAM:', error);
});

await bot.launch();

console.log('🤖 BOT TELEGRAM INICIADO!');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
