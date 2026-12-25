
import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import { Telegraf, Markup } from 'telegraf';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';

import fs from 'node:fs';

const token = process.env.TELEGRAM_BOT_TOKEN;
const ownerId = String(process.env.OWNER_TELEGRAM_ID || '');
const sessionDir = process.env.SESSION_DIR || './auth';

if (!token || !ownerId) {
  throw new Error('Configure as variáveis do Telegram.');
}

const bot = new Telegraf(token);
const app = express();

let sock = null;
let pairingBusy = false;

app.get('/', (_, res) => {
  res.send('WhatsApp Test Bot online');
});

app.get('/health', (_, res) => {
  res.json({
    ok: true,
    whatsapp: Boolean(sock?.user)
  });
});

app.listen(process.env.PORT || 3000, '0.0.0.0');

const isOwner = ctx =>
  String(ctx.from?.id) === ownerId;

const menu = Markup.inlineKeyboard([
  [Markup.button.callback('📱 Conectar WhatsApp', 'connect')],
  [Markup.button.callback('📊 Status', 'status')],
  [Markup.button.callback('🧪 Testar menu', 'testmenu')]
]);

bot.start(async ctx => {
  if (!isOwner(ctx)) {
    return ctx.reply('Acesso não autorizado.');
  }

  await ctx.reply(
    '🤖 PAINEL DE TESTE\nEscolha uma opção:',
    menu
  );
});

bot.action('connect', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  await ctx.reply(
    'Envie seu número com DDI e DDD.\nExemplo: 5511999999999'
  );
});

bot.action('status', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  await ctx.reply(
    sock?.user
      ? '✅ WhatsApp conectado!'
      : '⚪ WhatsApp desconectado.',
    menu
  );
});

bot.action('testmenu', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  if (!sock?.user) {
    return ctx.reply('Conecte o WhatsApp primeiro.');
  }

  await sendTestMenu();

  await ctx.reply('Menu de teste enviado!');
});

async function connectWhatsApp() {
  if (sock) return;

  fs.mkdirSync(sessionDir, { recursive: true });

  const { state, saveCreds } =
    await useMultiFileAuthState(sessionDir);

  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async update => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      await bot.telegram.sendMessage(
        ownerId,
        '✅ WhatsApp conectado!',
        menu
      );
    }

    if (connection === 'close') {
      const code =
        lastDisconnect?.error?.output?.statusCode;

      sock = null;

      if (code !== DisconnectReason.loggedOut) {
        setTimeout(() => {
          connectWhatsApp().catch(console.error);
        }, 3000);
      }
    }
  });
}

bot.on('text', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text.replace(/\D/g, '');

  if (number.length < 10 || number.length > 15) return;

  if (pairingBusy) {
    return ctx.reply('Pareamento em andamento.');
  }

  pairingBusy = true;

  try {
    await connectWhatsApp();

    const code = await sock.requestPairingCode(number);

    await ctx.reply(
      `🔐 Código de pareamento: ${code}\n\n` +
      'Abra WhatsApp > Dispositivos conectados > ' +
      'Conectar dispositivo > Conectar com número de telefone.\n\n' +
      'Não compartilhe esse código.'
    );
  } catch (error) {
    console.error(error);

    await ctx.reply(
      'Não foi possível gerar o código de pareamento.'
    );
  } finally {
    pairingBusy = false;
  }
});

async function sendTestMenu() {
  const jid =
    sock.user.id.split(':')[0] + '@s.whatsapp.net';

  await sock.sendMessage(jid, {
    text: '🤖 BOT DE TESTE\nEscolha uma opção:',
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
}

bot.catch(error => {
  console.error('Erro Telegram:', error);
});

bot.launch();

console.log('Telegram bot iniciado.');

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
