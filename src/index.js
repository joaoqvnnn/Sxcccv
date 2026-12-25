
import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import fs from 'node:fs/promises';
import { Telegraf, Markup } from 'telegraf';
import * as baileys from '@whiskeysockets/baileys';

// =====================================
// BAILEYS
// =====================================

const makeWASocket =
  baileys.default?.default ||
  baileys.default ||
  baileys.makeWASocket;

const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = baileys;

if (typeof makeWASocket !== 'function') {
  throw new Error('makeWASocket não encontrado.');
}

// =====================================
// CONFIGURAÇÕES
// =====================================

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_TELEGRAM_ID || '');
const SESSION_DIR = process.env.SESSION_DIR || '/var/data/auth';
const PORT = process.env.PORT || 3000;

if (!TOKEN || !OWNER_ID) {
  throw new Error('Configure as variáveis do Telegram.');
}

const logger = pino({ level: 'warn' });
const bot = new Telegraf(TOKEN);
const app = express();

let sock = null;
let activeSession = null;
let starting = null;
let pairingBusy = false;
let intentionalDisconnect = false;
let connectionState = 'close';
let reconnectAttempts = 0;
let reconnectTimer = null;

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
    connection: connectionState
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('Servidor iniciado:', PORT);
});

// =====================================
// MENU TELEGRAM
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
  if (sock?.user) {
    return ctx.reply(
      '✅ WHATSAPP CONECTADO\n\n' +
      `Conta: ${sock.user.id}`,
      menu
    );
  }

  await ctx.reply(
    '⚪ WHATSAPP NÃO CONECTADO\n\n' +
    `Estado: ${connectionState}`,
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
// CONECTAR
// =====================================

bot.action('connect', async ctx => {
  await ctx.answerCbQuery();
  if (!isOwner(ctx)) return;

  await ctx.reply(
    '📱 ENVIE SEU NÚMERO COM DDI E DDD.\n\n' +
    'Exemplo: 5511999999999'
  );
});

// =====================================
// CRIAR SOCKET
// =====================================

async function createSocket() {
  if (sock) return sock;
  if (starting) return starting;

  starting = (async () => {
    await fs.mkdir(SESSION_DIR, {
      recursive: true
    });

    const { state, saveCreds } =
      await useMultiFileAuthState(SESSION_DIR);

    const { version } =
      await fetchLatestBaileysVersion();

    console.log('Versão do protocolo:', version);
    console.log('Credenciais registradas:', state.creds.registered);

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
    activeSession = state;
    connectionState = 'connecting';

    // Salvar todas as atualizações de credenciais.
    newSocket.ev.on('creds.update', saveCreds);

    // Eventos da conexão.
    newSocket.ev.on('connection.update', async update => {
      const { connection, lastDisconnect } = update;

      if (connection) {
        connectionState = connection;
      }

      if (connection) {
        console.log('ESTADO WHATSAPP:', connection);
      }

      if (connection === 'open') {
        reconnectAttempts = 0;

        console.log('WHATSAPP CONECTADO!');

        try {
          await bot.telegram.sendMessage(
            OWNER_ID,
            '✅ WHATSAPP CONECTADO COM SUCESSO!',
            menu
          );
        } catch (error) {
          console.error('Erro Telegram:', error.message);
        }
      }

      if (connection === 'close') {
        const error = lastDisconnect?.error;
        const statusCode = error?.output?.statusCode;

        console.error('CONEXÃO ENCERRADA:', {
          statusCode,
          message: error?.message
        });

        if (sock === newSocket) {
          sock = null;
        }

        connectionState = 'close';

        if (intentionalDisconnect) return;

        // 401: sessão invalidada ou desconectada.
        if (statusCode === DisconnectReason.loggedOut) {
          console.error(
            'Sessão invalidada. Não será apagada automaticamente.'
          );

          await bot.telegram.sendMessage(
            OWNER_ID,
            '⚠️ O WhatsApp encerrou a sessão (401). ' +
            'Consulte os logs antes de solicitar novo pareamento.'
          ).catch(() => {});

          return;
        }

        // Reiniciar o socket com as credenciais salvas.
        scheduleReconnect();
      }
    });

    return newSocket;
  })();

  try {
    return await starting;
  } finally {
    starting = null;
  }
}

// =====================================
// RECONEXÃO AUTOMÁTICA
// =====================================

function scheduleReconnect() {
  if (intentionalDisconnect || reconnectTimer) return;

  reconnectAttempts++;

  if (reconnectAttempts > 8) {
    console.error('Limite de reconexões atingido.');

    bot.telegram.sendMessage(
      OWNER_ID,
      '⚠️ Não foi possível reconectar automaticamente. ' +
      'Verifique os logs do Render.'
    ).catch(() => {});

    return;
  }

  const delay = Math.min(
    30000,
    1500 * Math.pow(2, reconnectAttempts - 1)
  );

  console.log(
    `Nova conexão em ${delay}ms. Tentativa ${reconnectAttempts}`
  );

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;

    try {
      await createSocket();
    } catch (error) {
      console.error('ERRO AO REINICIAR SOCKET:', error);
      scheduleReconnect();
    }
  }, delay);
}

// =====================================
// SOLICITAR CÓDIGO
// =====================================

async function pairWhatsApp(ctx, number) {
  if (pairingBusy) {
    return ctx.reply('⏳ Já existe um pareamento em andamento.');
  }

  if (!/^\d{10,15}$/.test(number)) {
    return ctx.reply('❌ Número internacional inválido.');
  }

  if (sock?.user) {
    return ctx.reply('✅ WhatsApp já conectado!', menu);
  }

  if (sock || starting) {
    return ctx.reply(
      '⏳ Já existe uma conexão em andamento. ' +
      'Consulte /status antes de tentar novamente.'
    );
  }

  pairingBusy = true;

  try {
    await ctx.reply(
      '⏳ Inicializando conexão com WhatsApp...'
    );

    const currentSocket = await createSocket();

    // Pequena espera para inicializar o transporte.
    await new Promise(resolve => setTimeout(resolve, 2500));

    if (currentSocket !== sock) {
      throw new Error('Socket encerrado durante a inicialização.');
    }

    if (currentSocket.user) {
      return ctx.reply('✅ WhatsApp já conectado!');
    }

    if (activeSession?.creds?.registered) {
      return ctx.reply(
        '⚠️ Já existem credenciais registradas. ' +
        'Aguarde a reconexão automática.'
      );
    }

    console.log(
      'Solicitando código. Final do número:',
      number.slice(-4)
    );

    const code = await currentSocket.requestPairingCode(number);

    await ctx.reply(
      '🔐 CÓDIGO DE PAREAMENTO\n\n' +
      `${code}\n\n` +
      '1. Abra o WhatsApp.\n' +
      '2. Acesse Dispositivos conectados.\n' +
      '3. Escolha Conectar dispositivo.\n' +
      '4. Selecione conectar com número de telefone.\n' +
      '5. Digite o código.\n\n' +
      '⚠️ Não compartilhe esse código.'
    );

    console.log('Código de pareamento enviado ao Telegram.');

  } catch (error) {
    console.error('ERRO NO PAREAMENTO:', error);

    await ctx.reply(
      '❌ FALHA NO PAREAMENTO\n\n' +
      `${error.message || 'Erro desconhecido'}`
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

// Receber número pelo botão.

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
  if (pairingBusy || starting) {
    return ctx.reply(
      '⏳ Aguarde a operação atual terminar.'
    );
  }

  intentionalDisconnect = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const oldSocket = sock;

  sock = null;
  activeSession = null;
  connectionState = 'close';
  reconnectAttempts = 0;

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
      '🔌 WHATSAPP DESCONECTADO.\n\n' +
      'Credenciais locais removidas.',
      menu
    );

  } catch (error) {
    console.error('ERRO DESCONECTAR:', error);
    await ctx.reply('Erro ao desconectar. Consulte os logs.');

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
      text:
        '🤖 BOT DE TESTE\n\n' +
        'Conexão funcionando!'
    });

    await ctx.reply('✅ Mensagem de teste enviada.');

  } catch (error) {
    console.error('ERRO MENU:', error);
    await ctx.reply('Falha ao enviar mensagem.');
  }
});

// =====================================
// TRATAMENTO DE ERROS
// =====================================

bot.catch(error => {
  console.error('ERRO TELEGRAM:', error);
});

// =====================================
// INICIALIZAÇÃO
// =====================================

await bot.launch();

console.log('TELEGRAM BOT INICIADO!');

// Recuperar sessão já existente ao iniciar o serviço.
try {
  const { state } = await useMultiFileAuthState(SESSION_DIR);

  if (state.creds.registered) {
    console.log('Sessão salva encontrada. Reconectando...');

    await createSocket();
  } else {
    console.log('Nenhuma sessão WhatsApp registrada.');
  }
} catch (error) {
  console.error('ERRO AO RECUPERAR SESSÃO:', error);
}

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
