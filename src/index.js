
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

// =====================================
// CONFIGURAÇÕES
// =====================================

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_TELEGRAM_ID || '');
const SESSION_DIR = process.env.SESSION_DIR || '/var/data/auth';
const PORT = Number(process.env.PORT || 3000);

if (!TOKEN || !OWNER_ID) {
  throw new Error('Configure as variáveis do Telegram.');
}

const logger = pino({ level: 'warn' });

const bot = new Telegraf(TOKEN);
const app = express();

let sock = null;
let pairingBusy = false;
let initializing = null;
let connectionState = 'close';
let intentionalDisconnect = false;

// =====================================
// SERVIDOR
// =====================================

app.get('/', (_, res) => {
  res.send('WhatsApp Test Bot online!');
});

app.get('/health', (_, res) => {
  res.json({
    status: 'online',
    whatsapp: Boolean(sock?.user),
    connection: connectionState,
    pairing: pairingBusy
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor iniciado na porta ${PORT}`);
});

// =====================================
// TELEGRAM
// =====================================

function isOwner(ctx) {
  return String(ctx.from?.id) === OWNER_ID;
}

const menu = Markup.inlineKeyboard([
  [Markup.button.callback('📱 Conectar WhatsApp', 'connect')],
  [Markup.button.callback('🔌 Desconectar WhatsApp', 'disconnect')],
  [Markup.button.callback('📊 Status', 'status')],
  [Markup.button.callback('🧪 Testar menu', 'testmenu')]
]);

bot.start(async ctx => {
  if (!isOwner(ctx)) {
    return ctx.reply('⛔ Acesso não autorizado.');
  }

  await ctx.reply(
    '🤖 PAINEL DE TESTE\n\nEscolha uma opção:',
    menu
  );
});

// =====================================
// STATUS
// =====================================

async function showStatus(ctx) {
  const connected = Boolean(sock?.user);

  await ctx.reply(
    connected
      ? `✅ WHATSAPP CONECTADO\n\n${sock.user.id}`
      : `⚪ WHATSAPP DESCONECTADO\n\nEstado: ${connectionState}`,
    menu
  );
}

bot.command('status', async ctx => {
  if (!isOwner(ctx)) return;
  await showStatus(ctx);
});

bot.action('status', async ctx => {
  await ctx.answerCbQuery();
  if (!isOwner(ctx)) return;
  await showStatus(ctx);
});

// =====================================
// BOTÃO CONECTAR
// =====================================

bot.action('connect', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  await ctx.reply(
    '📱 ENVIE SEU NÚMERO\n\n' +
    'Inclua DDI e DDD.\n\n' +
    'Exemplo: 5511999999999\n\n' +
    'Somente números, sem símbolos.'
  );
});

// =====================================
// INICIALIZAR BAILEYS
// =====================================

async function createWhatsAppSocket() {
  if (sock) return sock;

  if (initializing) return initializing;

  initializing = (async () => {
    await fs.mkdir(SESSION_DIR, {
      recursive: true
    });

    const { state, saveCreds } =
      await useMultiFileAuthState(SESSION_DIR);

    if (state.creds.registered) {
      throw new Error(
        'Esta sessão já está registrada. Consulte /status.'
      );
    }

    const { version } =
      await fetchLatestBaileysVersion();

    console.log('Versão WhatsApp Web:', version);
    console.log('Criando socket Baileys...');

    const newSocket = makeWASocket({
      version,
      auth: state,
      logger,
      browser: ['WhatsApp Test Bot', 'Chrome', '1.0.0'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 30000,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock = newSocket;
    connectionState = 'connecting';

    newSocket.ev.on('creds.update', saveCreds);

    newSocket.ev.on('connection.update', async update => {
      const { connection, lastDisconnect } = update;

      if (connection) {
        connectionState = connection;
      }

      if (update.qr) {
        console.log('Evento de inicialização para pareamento recebido.');
      }

      console.log('CONEXÃO:', connection || 'atualização');

      if (connection === 'open') {
        console.log('WhatsApp conectado com sucesso!');

        try {
          await bot.telegram.sendMessage(
            OWNER_ID,
            '✅ WHATSAPP CONECTADO COM SUCESSO!',
            menu
          );
        } catch (error) {
          console.error('Erro ao avisar Telegram:', error.message);
        }
      }

      if (connection === 'close') {
        const error = lastDisconnect?.error;
        const statusCode = error?.output?.statusCode;

        console.error('WHATSAPP DESCONECTADO:', {
          statusCode,
          message: error?.message,
          data: error?.output?.payload
        });

        if (sock === newSocket) {
          sock = null;
        }

        connectionState = 'close';

        // Não criar outro socket durante o pareamento.
        if (
          !pairingBusy &&
          !intentionalDisconnect &&
          statusCode !== DisconnectReason.loggedOut
        ) {
          console.log('Reconexão programada.');

          setTimeout(() => {
            createWhatsAppSocket().catch(err => {
              console.error('ERRO NA RECONEXÃO:', err);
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

// =====================================
// ESPERAR EVENTO QR
// =====================================

function waitForQR(socket, timeout = 45000) {
  return new Promise((resolve, reject) => {
    let finished = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.ev.off('connection.update', handler);
    };

    const finish = (error) => {
      if (finished) return;

      finished = true;
      cleanup();

      if (error) reject(error);
      else resolve();
    };

    const timer = setTimeout(() => {
      finish(
        new Error('Tempo esgotado aguardando inicialização.')
      );
    }, timeout);

    function handler(update) {
      if (update.qr) {
        console.log('Socket pronto para solicitar código.');
        finish();
      }

      if (update.connection === 'close') {
        const error = update.lastDisconnect?.error;

        finish(
          new Error(
            `Conexão fechada: ${
              error?.output?.statusCode || 'desconhecido'
            } - ${error?.message || 'sem detalhes'}`
          )
        );
      }
    }

    socket.ev.on('connection.update', handler);
  });
}

// =====================================
// SOLICITAR CÓDIGO
// =====================================

async function pairWhatsApp(ctx, number) {
  if (pairingBusy) {
    return ctx.reply('⏳ Já existe um pareamento em andamento.');
  }

  if (!/^\d{10,15}$/.test(number)) {
    return ctx.reply(
      '❌ Número inválido.\n\n' +
      'Use DDI + DDD + número, somente dígitos.'
    );
  }

  if (sock?.user) {
    return ctx.reply(
      '✅ Já existe um WhatsApp conectado.',
      menu
    );
  }

  pairingBusy = true;

  try {
    await ctx.reply(
      '⏳ Inicializando conexão com WhatsApp...'
    );

    const currentSocket = await createWhatsAppSocket();

    if (currentSocket.authState.creds.registered) {
      throw new Error('Sessão já registrada.');
    }

    // A documentação recomenda usar o evento QR
    // como gatilho para solicitar o código.
    await waitForQR(currentSocket);

    if (currentSocket !== sock) {
      throw new Error('Socket substituído.');
    }

    if (currentSocket.user) {
      return ctx.reply('✅ WhatsApp já conectado!');
    }

    console.log(
      'Solicitando código. Final do número:',
      number.slice(-4)
    );

    const code =
      await currentSocket.requestPairingCode(number);

    console.log('Código aceito pelo servidor do WhatsApp.');

    await ctx.reply(
      '🔐 CÓDIGO DE PAREAMENTO\n\n' +
      `${code}\n\n` +
      'No WhatsApp:\n\n' +
      '1. Abra Configurações.\n' +
      '2. Entre em Dispositivos conectados.\n' +
      '3. Toque em Conectar dispositivo.\n' +
      '4. Escolha Conectar com número de telefone.\n' +
      '5. Digite o código.\n\n' +
      '⚠️ Não compartilhe seu código.'
    );

  } catch (error) {
    console.error('ERRO NO PAREAMENTO:', error);

    await ctx.reply(
      '❌ NÃO FOI POSSÍVEL PAREAR\n\n' +
      `${error.message || 'Erro desconhecido'}\n\n` +
      'Consulte os logs do Render.'
    );

  } finally {
    pairingBusy = false;
  }
}

// =====================================
// COMANDO CONECTAR
// =====================================

bot.command('conectar', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text
    .split(/\s+/)
    .slice(1)
    .join('')
    .replace(/\D/g, '');

  if (!number) {
    return ctx.reply(
      '📱 Envie seu número:\n\n' +
      '/conectar 5511999999999'
    );
  }

  await pairWhatsApp(ctx, number);
});

// Receber número após clicar no botão.

bot.on('text', async ctx => {
  if (!isOwner(ctx)) return;

  const text = ctx.message.text.trim();

  if (text.startsWith('/')) return;

  const number = text.replace(/\D/g, '');

  if (number.length < 10 || number.length > 15) {
    return;
  }

  await pairWhatsApp(ctx, number);
});

// =====================================
// DESCONECTAR
// =====================================

async function disconnectWhatsApp(ctx) {
  if (pairingBusy || initializing) {
    return ctx.reply(
      '⏳ Aguarde a operação atual terminar.'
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
            new Error('Desconexão solicitada pelo proprietário.')
          );
        }
      } catch (error) {
        console.log('Aviso ao encerrar:', error.message);
      }
    }

    await fs.rm(SESSION_DIR, {
      recursive: true,
      force: true
    });

    await ctx.reply(
      '🔌 WHATSAPP DESCONECTADO\n\n' +
      'Sessão local removida.',
      menu
    );

  } catch (error) {
    console.error('ERRO AO DESCONECTAR:', error);

    await ctx.reply('Erro ao remover a sessão.');

  } finally {
    intentionalDisconnect = false;
  }
}

bot.command('desconectar', async ctx => {
  if (!isOwner(ctx)) return;
  await disconnectWhatsApp(ctx);
});

bot.action('disconnect', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  await disconnectWhatsApp(ctx);
});

// =====================================
// MENU DE TESTE
// =====================================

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
      text: '🤖 BOT DE TESTE\n\nConexão funcionando!'
    });

    await ctx.reply('✅ Mensagem de teste enviada.');

  } catch (error) {
    console.error('ERRO TESTE:', error);
    await ctx.reply('Falha no envio da mensagem.');
  }
});

// =====================================
// ERROS
// =====================================

bot.catch(error => {
  console.error('ERRO TELEGRAM:', error);
});

// =====================================
// INICIAR
// =====================================

await bot.launch();

console.log('TELEGRAM BOT INICIADO!');
