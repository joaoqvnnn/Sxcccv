
import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { Telegraf, Markup } from 'telegraf';
import * as baileys from '@whiskeysockets/baileys';

// ======================================================
// CONFIGURAÇÕES
// ======================================================

const makeWASocket =
  baileys.default?.default ||
  baileys.default ||
  baileys.makeWASocket;

const {
  fetchLatestBaileysVersion,
  DisconnectReason,
  BufferJSON,
  initAuthCreds,
  proto,
  makeCacheableSignalKeyStore
} = baileys;

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_TELEGRAM_ID || '');
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY =
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY;

const PORT = Number(process.env.PORT || 3000);
const CAMPAIGNS_DIR = '/tmp/bellamy-campaigns';

if (!TOKEN || !OWNER_ID || !SUPABASE_URL || !SUPABASE_KEY) {
  throw new Error('Configure as variáveis de ambiente do Render.');
}

if (typeof makeWASocket !== 'function') {
  throw new Error('Baileys makeWASocket não encontrado.');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false
  }
});

const logger = pino({ level: 'warn' });
const bot = new Telegraf(TOKEN);
const app = express();

// ======================================================
// ESTADO
// ======================================================

let sock = null;
let initializing = null;
let pairingBusy = false;
let pendingPairingNumber = null;
let pairingCodeRequested = false;
let pairingCodePromise = null;
let pairingCodeResolve = null;
let pairingCodeReject = null;

let intentionalDisconnect = false;
let reconnectTimer = null;
let connectionState = 'close';
let reconnectAttempts = 0;

let contacts = {};
let broadcastDraft = null;
let broadcastRunning = false;
let stopBroadcastRequested = false;

// ======================================================
// PRODUTOS
// ======================================================

const products = [
  {
    id: 'steam',
    name: 'STEAM (JOGOS ALEATÓRIOS)',
    price: 4,
    stock: 13,
    description: 'Produto digital.'
  },
  {
    id: 'tidal_familia',
    name: 'TIDAL MUSIC (FAMÍLIA)',
    price: 4,
    stock: 3,
    description: 'Plano família.'
  },
  {
    id: 'tidal_individual',
    name: 'TIDAL MUSIC (INDIVIDUAL)',
    price: 4,
    stock: 6,
    description: 'Plano individual.'
  },
  {
    id: 'viki_plus',
    name: 'VIKI RAKUTEN (PLUS)',
    price: 4,
    stock: 12,
    description: 'Plano Plus.'
  },
  {
    id: 'viki_standard',
    name: 'VIKI RAKUTEN (STANDARD)',
    price: 4,
    stock: 4,
    description: 'Plano Standard.'
  },
  {
    id: 'youtube',
    name: 'YOUTUBE PREMIUM (LINK DE CONVITE)',
    price: 8,
    stock: 4,
    description: 'Plano Premium.'
  }
];

// ======================================================
// SUPABASE STORAGE
// ======================================================

async function storageGet(key) {
  const { data, error } = await supabase
    .from('bot_storage')
    .select('value')
    .eq('key', key)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;

  return JSON.parse(
    JSON.stringify(data.value),
    BufferJSON.reviver
  );
}

async function storageSet(key, value) {
  const serialized = JSON.parse(
    JSON.stringify(value, BufferJSON.replacer)
  );

  const { error } = await supabase
    .from('bot_storage')
    .upsert({
      key,
      value: serialized,
      updated_at: new Date().toISOString()
    }, { onConflict: 'key' });

  if (error) throw error;
}

async function storageDelete(key) {
  const { error } = await supabase
    .from('bot_storage')
    .delete()
    .eq('key', key);

  if (error) throw error;
}

async function clearWhatsAppAuth() {
  const { error } = await supabase
    .from('bot_storage')
    .delete()
    .like('key', 'auth:%');

  if (error) throw error;
}

async function saveContacts() {
  await storageSet('contacts', contacts);
}

async function initializeStorage() {
  await fs.mkdir(CAMPAIGNS_DIR, { recursive: true });
  contacts = (await storageGet('contacts')) || {};
}

// ======================================================
// AUTENTICAÇÃO BAILEYS NO SUPABASE
// ======================================================

async function getSupabaseAuthState() {
  let creds = await storageGet('auth:creds');

  if (!creds) {
    creds = initAuthCreds();
    await storageSet('auth:creds', creds);
  }

  const keys = {
    get: async (type, ids) => {
      const result = {};

      for (const id of ids) {
        let value = await storageGet(`auth:key:${type}:${id}`);

        if (
          value &&
          type === 'app-state-sync-key' &&
          proto?.Message?.AppStateSyncKeyData
        ) {
          value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }

        result[id] = value;
      }

      return result;
    },

    set: async data => {
      for (const [type, entries] of Object.entries(data || {})) {
        for (const [id, value] of Object.entries(entries || {})) {
          const key = `auth:key:${type}:${id}`;

          if (value == null) {
            await storageDelete(key);
          } else {
            await storageSet(key, value);
          }
        }
      }
    }
  };

  return {
    state: {
      creds,
      keys: makeCacheableSignalKeyStore
        ? makeCacheableSignalKeyStore(keys, logger)
        : keys
    },
    saveCreds: () => storageSet('auth:creds', creds)
  };
}

// ======================================================
// UTILITÁRIOS
// ======================================================

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function isOwner(ctx) {
  return String(ctx.from?.id) === OWNER_ID;
}

function normalize(value = '') {
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function money(value) {
  return Number(value).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL'
  });
}

function getProduct(id) {
  return products.find(p => p.id === id);
}

function authorizedContacts() {
  return Object.entries(contacts)
    .filter(([, c]) => c.active && c.consent)
    .map(([jid, c]) => ({ jid, ...c }));
}

// ======================================================
// SERVIDOR
// ======================================================

app.get('/', (_, res) => res.send('BELLAMY STORE ONLINE'));

app.get('/health', (_, res) => {
  res.json({
    status: 'online',
    whatsapp: Boolean(sock?.user),
    connection: connectionState,
    contacts: authorizedContacts().length,
    campaign: broadcastRunning
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor iniciado na porta ${PORT}`);
});

// ======================================================
// TELEGRAM - MENU
// ======================================================

const adminMenu = Markup.inlineKeyboard([
  [Markup.button.callback('📱 Conectar WhatsApp', 'connect')],
  [Markup.button.callback('🔌 Desconectar WhatsApp', 'disconnect')],
  [Markup.button.callback('📊 Status', 'status')],
  [Markup.button.callback('📢 Criar campanha', 'new_broadcast')],
  [Markup.button.callback('👥 Contatos', 'contacts')]
]);

bot.start(async ctx => {
  if (!isOwner(ctx)) return ctx.reply('⛔ Acesso não autorizado.');

  await ctx.reply(
    '🤖 BELLAMY STORE\n\nPAINEL ADMINISTRATIVO',
    adminMenu
  );
});

async function showStatus(ctx) {
  await ctx.reply(
    '📊 STATUS\n\n' +
    `WhatsApp: ${sock?.user ? '🟢 Conectado' : '🔴 Desconectado'}\n` +
    `Conexão: ${connectionState}\n` +
    `Contatos autorizados: ${authorizedContacts().length}\n` +
    `Campanha: ${broadcastRunning ? 'Em andamento' : 'Parada'}`,
    adminMenu
  );
}

bot.command('status', async ctx => {
  if (isOwner(ctx)) await showStatus(ctx);
});

bot.action('status', async ctx => {
  await ctx.answerCbQuery();
  if (isOwner(ctx)) await showStatus(ctx);
});

// ======================================================
// CONEXÃO WHATSAPP
// ======================================================

async function connectWhatsApp() {
  if (sock) return sock;
  if (initializing) return initializing;

  initializing = (async () => {
    const { state, saveCreds } = await getSupabaseAuthState();
    const { version } = await fetchLatestBaileysVersion();

    console.log('Versão Baileys:', version);
    console.log('Sessão registrada:', state.creds.registered);

    const newSocket = makeWASocket({
      version,
      auth: state,
      logger,

      // IMPORTANTE:
      // Não definir browser customizado no pareamento.
      // A configuração anterior podia gerar código recusado.

      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 30000,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock = newSocket;
    connectionState = 'connecting';

    newSocket.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (error) {
        console.error('ERRO AO SALVAR CREDENCIAIS:', error);
      }
    });

    newSocket.ev.on('messages.upsert', async event => {
      await processIncomingMessages(newSocket, event);
    });

    newSocket.ev.on('connection.update', async update => {
      await handleConnectionUpdate(newSocket, update);
    });

    return newSocket;
  })();

  try {
    return await initializing;
  } finally {
    initializing = null;
  }
}

// ======================================================
// PAREAMENTO - EVENTO DE CONEXÃO
// ======================================================

async function handleConnectionUpdate(newSocket, update) {
  const { connection, lastDisconnect, qr } = update;

  if (connection) {
    connectionState = connection;
    console.log('WHATSAPP:', connection);
  }

  // Solicita o código somente quando o socket está pronto.
  // O evento qr indica que o fluxo de conexão foi iniciado.
  if (
    qr &&
    sock === newSocket &&
    pendingPairingNumber &&
    !pairingCodeRequested &&
    !newSocket.authState.creds.registered
  ) {
    pairingCodeRequested = true;

    try {
      console.log('Solicitando código de pareamento...');

      const code = await newSocket.requestPairingCode(
        pendingPairingNumber
      );

      console.log('Código de pareamento gerado.');

      if (pairingCodeResolve) {
        pairingCodeResolve(code);
      }

    } catch (error) {
      console.error('ERRO REAL DO PAREAMENTO:', error);

      pairingCodeRequested = false;

      if (pairingCodeReject) {
        pairingCodeReject(error);
      }
    }
  }

  if (connection === 'open') {
    reconnectAttempts = 0;
    pendingPairingNumber = null;
    pairingCodeRequested = false;

    if (pairingCodeResolve) {
      pairingCodeResolve(null);
    }

    console.log('WHATSAPP CONECTADO:', newSocket.user?.id);

    await bot.telegram.sendMessage(
      OWNER_ID,
      '✅ WHATSAPP CONECTADO COM SUCESSO!'
    ).catch(() => {});

    return;
  }

  if (connection !== 'close') return;

  const error = lastDisconnect?.error;
  const statusCode = error?.output?.statusCode;

  console.error('CONEXÃO ENCERRADA:', {
    statusCode,
    message: error?.message
  });

  if (sock === newSocket) sock = null;
  connectionState = 'close';

  // 515 exige reiniciar o socket.
  if (statusCode === 515 ||
      statusCode === DisconnectReason.restartRequired) {
    if (!intentionalDisconnect) {
      setTimeout(() => {
        connectWhatsApp().catch(console.error);
      }, 1500);
    }
    return;
  }

  if (statusCode === DisconnectReason.loggedOut) {
    pendingPairingNumber = null;
    pairingCodeRequested = false;

    await clearWhatsAppAuth().catch(console.error);

    await bot.telegram.sendMessage(
      OWNER_ID,
      '⚠️ Sessão encerrada pelo WhatsApp. Será necessário parear novamente.'
    ).catch(() => {});

    return;
  }

  if (pairingCodeReject && pendingPairingNumber) {
    pairingCodeReject(
      new Error(`Conexão encerrada. Código: ${statusCode || 'desconhecido'}`)
    );
  }

  if (!intentionalDisconnect && !reconnectTimer) {
    reconnectAttempts++;

    const delay = Math.min(30000, reconnectAttempts * 3000);

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWhatsApp().catch(console.error);
    }, delay);
  }
}

// ======================================================
// SOLICITAR PAREAMENTO
// ======================================================

async function pairWhatsApp(ctx, inputNumber) {
  if (pairingBusy) {
    return ctx.reply('⏳ Já existe um pareamento em andamento.');
  }

  const number = String(inputNumber || '').replace(/\D/g, '');

  if (!/^[1-9]\d{7,14}$/.test(number)) {
    return ctx.reply(
      '❌ Número internacional inválido.\n\n' +
      'Brasil: 5511999999999\n' +
      'Colômbia: 573180771569\n' +
      'Envie somente números, sem +.'
    );
  }

  if (sock?.user) {
    return ctx.reply('✅ WhatsApp já está conectado.');
  }

  if (sock || initializing) {
    return ctx.reply(
      '⚠️ Existe uma conexão anterior em andamento.\n' +
      'Use /desconectar e tente novamente.'
    );
  }

  pairingBusy = true;
  pendingPairingNumber = number;
  pairingCodeRequested = false;

  const codePromise = new Promise((resolve, reject) => {
    pairingCodeResolve = resolve;
    pairingCodeReject = reject;
  });

  pairingCodePromise = codePromise;

  try {
    await ctx.reply(
      '⏳ Iniciando conexão com WhatsApp.\n' +
      'Aguardando o servidor liberar o código...'
    );

    await connectWhatsApp();

    const timeout = new Promise((_, reject) => {
      setTimeout(() => {
        reject(new Error(
          'O WhatsApp não liberou o código dentro do tempo esperado.'
        ));
      }, 45000);
    });

    const code = await Promise.race([
      codePromise,
      timeout
    ]);

    if (!code) {
      return ctx.reply('✅ A conexão foi concluída.');
    }

    await ctx.reply(
      '🔐 CÓDIGO DE PAREAMENTO\n\n' +
      `${code}\n\n` +
      'No iPhone:\n' +
      '1. Abra o WhatsApp.\n' +
      '2. Acesse Configurações.\n' +
      '3. Dispositivos conectados.\n' +
      '4. Conectar dispositivo.\n' +
      '5. Conectar com número de telefone.\n\n' +
      'Digite o código acima.\n\n' +
      '⚠️ O código é temporário. Não compartilhe.'
    );

  } catch (error) {
    console.error('FALHA NO PAREAMENTO:', error);

    await ctx.reply(
      '❌ NÃO FOI POSSÍVEL GERAR O PAREAMENTO.\n\n' +
      `Motivo: ${error.message}\n\n` +
      'Consulte os logs do Render para ver o erro completo.'
    );

  } finally {
    pairingBusy = false;
    pairingCodeResolve = null;
    pairingCodeReject = null;
    pairingCodePromise = null;
  }
}

bot.command('conectar', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text
    .split(/\s+/)
    .slice(1)
    .join('')
    .replace(/\D/g, '');

  if (!number) {
    return ctx.reply('/conectar 573180771569');
  }

  await pairWhatsApp(ctx, number);
});

bot.action('connect', async ctx => {
  await ctx.answerCbQuery();
  if (!isOwner(ctx)) return;

  await ctx.reply(
    'Envie o número internacional assim:\n' +
    '/conectar 573180771569'
  );
});

// ======================================================
// DESCONECTAR
// ======================================================

async function disconnectWhatsApp(ctx) {
  if (broadcastRunning || pairingBusy || initializing) {
    return ctx.reply('⏳ Aguarde a operação atual terminar.');
  }

  intentionalDisconnect = true;

  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;

  const oldSocket = sock;
  sock = null;
  connectionState = 'close';
  pendingPairingNumber = null;
  pairingCodeRequested = false;

  try {
    if (oldSocket) {
      if (oldSocket.user) {
        await oldSocket.logout();
      } else {
        oldSocket.end(new Error('Desconexão solicitada.'));
      }
    }

    await clearWhatsAppAuth();

    await ctx.reply('🔌 WhatsApp desconectado e sessão removida.');

  } catch (error) {
    await ctx.reply(`Erro ao desconectar: ${error.message}`);
  } finally {
    intentionalDisconnect = false;
  }
}

bot.command('desconectar', async ctx => {
  if (isOwner(ctx)) await disconnectWhatsApp(ctx);
});

bot.action('disconnect', async ctx => {
  await ctx.answerCbQuery();
  if (isOwner(ctx)) await disconnectWhatsApp(ctx);
});

// ======================================================
// WHATSAPP - ENVIO DE MENSAGENS
// ======================================================

async function sendText(jid, text) {
  if (!sock?.user) throw new Error('WhatsApp não conectado.');
  return sock.sendMessage(jid, { text });
}

async function sendMainMenu(jid) {
  await sendText(
    jid,
    '🤖 BELLAMY STORE\n\n' +
    'Olá! Seja bem-vindo!\n\n' +
    '1️⃣ Adicionar saldo\n' +
    '2️⃣ Assinaturas Premium\n' +
    '3️⃣ Minha conta\n' +
    '4️⃣ Área do associado\n' +
    '5️⃣ Suporte\n\n' +
    'Digite o número da opção.\n\n' +
    'Para receber promoções, envie PROMO.\n' +
    'Para cancelar, envie SAIR.'
  );
}

// ======================================================
// CATÁLOGO
// ======================================================

async function sendCatalog(jid) {
  const list = products.map((p, i) =>
    `${i + 1}. ${p.name}\n` +
    `💰 ${money(p.price)}\n` +
    `📦 Estoque: ${p.stock}`
  ).join('\n\n');

  await sendText(
    jid,
    '🛍️ CATÁLOGO BELLAMY\n\n' +
    `${list}\n\n` +
    'Digite o número do produto.'
  );
}

async function sendProductDetails(jid, product) {
  await sendText(
    jid,
    `📦 ${product.name}\n\n` +
    `${product.description}\n\n` +
    `💰 ${money(product.price)}\n` +
    `📦 Estoque: ${product.stock}\n\n` +
    `Para continuar, envie COMPRAR ${product.id}.`
  );
}

async function handleAction(jid, action) {
  if (action === 'menu_saldo') {
    await sendText(jid, '💸 ADICIONAR SALDO\n\nSistema demonstrativo.');
    return true;
  }

  if (action === 'menu_servicos') {
    await sendCatalog(jid);
    return true;
  }

  if (action === 'menu_conta') {
    await sendText(
      jid,
      '👤 MINHA CONTA\n\n' +
      `WhatsApp: ${jid.split('@')[0]}\n` +
      'Saldo: R$ 0,00\nPedidos: 0'
    );
    return true;
  }

  if (action === 'menu_associado') {
    await sendText(jid, '💼 ÁREA DO ASSOCIADO');
    return true;
  }

  if (action === 'menu_suporte') {
    await sendText(jid, '🆘 SUPORTE BELLAMY STORE');
    return true;
  }

  if (action.startsWith('comprar_')) {
    const product = getProduct(action.replace('comprar_', ''));

    if (product) {
      await sendText(
        jid,
        `🛒 ${product.name}\n` +
        `Preço: ${money(product.price)}\n\n` +
        'Demonstração: nenhuma cobrança foi realizada.'
      );
    } else {
      await sendText(jid, 'Produto não encontrado.');
    }

    return true;
  }

  const product = getProduct(action);

  if (product) {
    await sendProductDetails(jid, product);
    return true;
  }

  return false;
}

// ======================================================
// CONTATOS E CONSENTIMENTO
// ======================================================

async function subscribeContact(jid) {
  contacts[jid] = {
    active: true,
    consent: true,
    source: 'whatsapp_keyword',
    consentAt: new Date().toISOString()
  };

  await saveContacts();
}

async function unsubscribeContact(jid) {
  contacts[jid] = {
    ...(contacts[jid] || {}),
    active: false,
    consent: false,
    revokedAt: new Date().toISOString()
  };

  await saveContacts();
}

function getContactJid(message) {
  const key = message.key || {};

  return [
    key.remoteJid,
    key.remoteJidAlt,
    key.participant,
    key.participantAlt
  ].find(jid =>
    typeof jid === 'string' &&
    jid.endsWith('@s.whatsapp.net')
  ) || null;
}

// ======================================================
// RECEBER MENSAGENS
// ======================================================

function extractText(message) {
  const content = message.message || {};

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.templateButtonReplyMessage?.selectedId ||
    ''
  );
}

function extractAction(message) {
  const content = message.message || {};

  return (
    content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.templateButtonReplyMessage?.selectedId ||
    baileys.getInteractiveResponse?.(message)?.id ||
    ''
  );
}

async function processIncomingMessages(socket, event) {
  if (event.type !== 'notify') return;

  for (const message of event.messages || []) {
    try {
      if (!message.message || message.key.fromMe) continue;

      const jid = getContactJid(message);
      if (!jid) continue;

      const text = normalize(extractText(message));
      const action = extractAction(message);

      if (['sair', 'parar', 'cancelar promo'].includes(text)) {
        await unsubscribeContact(jid);
        await sendText(jid, '✅ Você não receberá mais promoções.');
        continue;
      }

      if (text === 'promo' || text === 'quero promo') {
        await subscribeContact(jid);
        await sendText(
          jid,
          '✅ Cadastro confirmado!\nPara cancelar, envie SAIR.'
        );
        continue;
      }

      if (action && await handleAction(jid, action)) continue;

      if ([
        'oi', 'ola', 'menu', '/start',
        'bom dia', 'boa tarde', 'boa noite'
      ].includes(text)) {
        await sendMainMenu(jid);
        continue;
      }

      if (['2', 'servicos', 'catalogo', 'assinaturas'].includes(text)) {
        await sendCatalog(jid);
        continue;
      }

      if (text === '1' || text === 'saldo') {
        await handleAction(jid, 'menu_saldo');
        continue;
      }

      if (text === '3' || text === 'conta') {
        await handleAction(jid, 'menu_conta');
        continue;
      }

      if (text === '4' || text === 'associado') {
        await handleAction(jid, 'menu_associado');
        continue;
      }

      if (text === '5' || text === 'suporte') {
        await handleAction(jid, 'menu_suporte');
        continue;
      }

      if (text.startsWith('comprar ')) {
        const product = getProduct(text.slice(8).trim());

        if (product) {
          await sendProductDetails(jid, product);
          continue;
        }
      }

      const number = Number(text);

      if (
        Number.isInteger(number) &&
        number >= 1 &&
        number <= products.length
      ) {
        await sendProductDetails(jid, products[number - 1]);
        continue;
      }

      await sendText(jid, '🤖 Não entendi. Digite MENU.');

    } catch (error) {
      console.error('ERRO AO PROCESSAR MENSAGEM:', error);
    }
  }
}

// ======================================================
// CAMPANHAS - CRIAÇÃO
// ======================================================

function beginBroadcast(ctx) {
  if (broadcastRunning) {
    return ctx.reply('⏳ Já existe uma campanha em andamento.');
  }

  if (broadcastDraft) {
    return ctx.reply('⚠️ Já existe uma campanha em preparação. Use /cancelar.');
  }

  broadcastDraft = {
    id: randomUUID().replace(/-/g, '').slice(0, 12),
    description: '',
    count: 0,
    cards: [],
    current: 0,
    step: 'description'
  };

  return ctx.reply('📢 Envie o texto principal da campanha.');
}

bot.command('broadcast', async ctx => {
  if (isOwner(ctx)) beginBroadcast(ctx);
});

bot.action('new_broadcast', async ctx => {
  await ctx.answerCbQuery();
  if (isOwner(ctx)) beginBroadcast(ctx);
});

bot.command('cancelar', async ctx => {
  if (!isOwner(ctx)) return;

  if (broadcastDraft) {
    await fs.rm(
      path.join(CAMPAIGNS_DIR, broadcastDraft.id),
      { recursive: true, force: true }
    ).catch(() => {});

    broadcastDraft = null;
    return ctx.reply('❌ Campanha cancelada.');
  }

  await ctx.reply('Não existe campanha em preparação.');
});

// ======================================================
// CAMPANHAS - TEXTO
// ======================================================

bot.on('text', async ctx => {
  if (!isOwner(ctx)) return;

  const text = ctx.message.text.trim();

  if (text.startsWith('/') || !broadcastDraft) return;

  const draft = broadcastDraft;

  if (draft.step === 'description') {
    if (text.length < 3 || text.length > 1500) {
      return ctx.reply('Descrição deve ter entre 3 e 1500 caracteres.');
    }

    draft.description = text;
    draft.step = 'count';

    return ctx.reply('Quantos produtos? Informe de 2 a 10.');
  }

  if (draft.step === 'count') {
    const count = Number(text);

    if (!Number.isInteger(count) || count < 2 || count > 10) {
      return ctx.reply('Informe um número entre 2 e 10.');
    }

    draft.count = count;
    draft.step = 'photo';

    return ctx.reply('🖼️ Envie a foto do primeiro produto.');
  }

  const card = draft.cards[draft.current];
  if (!card) return;

  if (draft.step === 'name') {
    card.name = text;
    draft.step = 'price';
    return ctx.reply('💰 Informe o preço. Exemplo: 19,90');
  }

  if (draft.step === 'price') {
    const price = Number(
      text.replace(/[R$\s]/g, '').replace(/\./g, '').replace(',', '.')
    );

    if (!Number.isFinite(price) || price <= 0) {
      return ctx.reply('Preço inválido.');
    }

    card.price = price;
    draft.step = 'card_description';

    return ctx.reply('📝 Envie a descrição do produto.');
  }

  if (draft.step === 'card_description') {
    card.description = text;
    draft.step = 'button';

    return ctx.reply('🔘 Informe o texto do botão.');
  }

  if (draft.step === 'button') {
    card.buttonText = text;
    draft.current++;

    if (draft.current < draft.count) {
      draft.step = 'photo';

      return ctx.reply(
        `🖼️ Envie a foto do produto ${draft.current + 1}/${draft.count}.`
      );
    }

    draft.step = 'preview';
    return showCampaignPreview(ctx);
  }
});

// ======================================================
// CAMPANHAS - FOTOS
// ======================================================

bot.on('photo', async ctx => {
  if (!isOwner(ctx)) return;

  const draft = broadcastDraft;

  if (!draft || draft.step !== 'photo') {
    return ctx.reply('Inicie uma campanha com /broadcast.');
  }

  try {
    const photos = ctx.message.photo;
    const photo = photos[photos.length - 1];

    const fileLink = await ctx.telegram.getFileLink(photo.file_id);
    const response = await fetch(fileLink.href);

    if (!response.ok) throw new Error('Falha ao baixar imagem.');

    const buffer = Buffer.from(await response.arrayBuffer());

    if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
      throw new Error('Imagem deve ter até 5 MB.');
    }

    const folder = path.join(CAMPAIGNS_DIR, draft.id);
    await fs.mkdir(folder, { recursive: true });

    const imagePath = path.join(
      folder,
      `produto_${draft.current + 1}.jpg`
    );

    await fs.writeFile(imagePath, buffer);

    draft.cards[draft.current] = {
      id: `promo_${draft.id}_${draft.current + 1}`,
      imagePath,
      name: '',
      price: 0,
      description: '',
      buttonText: ''
    };

    draft.step = 'name';

    await ctx.reply('✅ Foto recebida. Envie o nome do produto.');

  } catch (error) {
    console.error('ERRO FOTO:', error);
    await ctx.reply(`❌ ${error.message}`);
  }
});

// ======================================================
// CAMPANHAS - PRÉVIA
// ======================================================

async function showCampaignPreview(ctx) {
  const draft = broadcastDraft;

  if (!draft || draft.cards.length !== draft.count) {
    return ctx.reply('❌ Campanha incompleta.');
  }

  await ctx.reply('🧩 PRÉVIA DA CAMPANHA');

  for (let i = 0; i < draft.cards.length; i++) {
    const card = draft.cards[i];

    await ctx.replyWithPhoto(
      { source: card.imagePath },
      {
        caption:
          `${i === 0 ? draft.description + '\n\n' : ''}` +
          `🛍️ ${card.name}\n` +
          `💰 ${money(card.price)}\n\n` +
          `${card.description}\n\n` +
          `Botão: ${card.buttonText}`
      }
    );
  }

  await ctx.reply(
    '📢 Deseja enviar a campanha?\n\n' +
    `Produtos: ${draft.cards.length}\n` +
    `Contatos autorizados: ${authorizedContacts().length}`,
    Markup.inlineKeyboard([
      [Markup.button.callback('🚀 CONFIRMAR ENVIO', 'broadcast_confirm')],
      [Markup.button.callback('❌ CANCELAR', 'broadcast_cancel')]
    ])
  );
}

bot.action('broadcast_cancel', async ctx => {
  await ctx.answerCbQuery();
  if (!isOwner(ctx)) return;

  if (broadcastDraft) {
    await fs.rm(
      path.join(CAMPAIGNS_DIR, broadcastDraft.id),
      { recursive: true, force: true }
    ).catch(() => {});
  }

  broadcastDraft = null;
  await ctx.reply('❌ Campanha cancelada.');
});

// ======================================================
// CAMPANHAS - ENVIO
// ======================================================

async function sendCampaignProducts(jid, campaign) {
  if (!sock?.user) throw new Error('WhatsApp desconectado.');

  // Envio individual por produto.
  // Não representa um carrossel nativo deslizável.

  for (let i = 0; i < campaign.cards.length; i++) {
    const card = campaign.cards[i];
    const imageBuffer = await fs.readFile(card.imagePath);

    await sock.sendMessage(jid, {
      image: imageBuffer,
      caption:
        `${i === 0 ? '📢 ' + campaign.description + '\n\n' : ''}` +
        `🛍️ ${card.name}\n\n` +
        `${card.description}\n\n` +
        `💰 ${money(card.price)}\n\n` +
        `Produto ${i + 1}/${campaign.cards.length}`
    });

    await sock.sendMessage(jid, {
      text: `👇 ${card.name}`,
      footer: 'BELLAMY STORE',
      buttons: [
        {
          buttonId: `promo_interest_${card.id}`,
          buttonText: { displayText: card.buttonText },
          type: 1
        }
      ],
      headerType: 1
    });
  }
}

async function executeBroadcast(ctx) {
  if (broadcastRunning) {
    return ctx.reply('Já existe uma campanha em andamento.');
  }

  if (!sock?.user) {
    return ctx.reply('❌ Conecte o WhatsApp primeiro.');
  }

  if (!broadcastDraft || broadcastDraft.step !== 'preview') {
    return ctx.reply('Não existe campanha pronta.');
  }

  const campaign = broadcastDraft;
  const recipients = authorizedContacts();

  if (!recipients.length) {
    return ctx.reply('⚠️ Não existem contatos autorizados.');
  }

  broadcastRunning = true;
  stopBroadcastRequested = false;
  broadcastDraft = null;

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  await ctx.reply('🚀 CAMPANHA INICIADA.');

  try {
    for (const contact of recipients) {
      if (stopBroadcastRequested) break;

      if (!sock?.user) {
        throw new Error('WhatsApp desconectado durante a campanha.');
      }

      const current = contacts[contact.jid];

      if (!current?.active || !current?.consent) {
        skipped++;
        continue;
      }

      try {
        await sendCampaignProducts(contact.jid, campaign);
        sent++;
      } catch (error) {
        failed++;
        console.error('FALHA CAMPANHA:', contact.jid, error.message);
      }

      await wait(3500);
    }

  } catch (error) {
    console.error('ERRO CAMPANHA:', error);
    await ctx.reply(`⚠️ Campanha interrompida: ${error.message}`);

  } finally {
    broadcastRunning = false;

    await ctx.reply(
      '📢 RELATÓRIO FINAL\n\n' +
      `Total: ${recipients.length}\n` +
      `✅ Enviados: ${sent}\n` +
      `❌ Falhas: ${failed}\n` +
      `⏭️ Ignorados: ${skipped}`,
      adminMenu
    );

    await fs.rm(
      path.join(CAMPAIGNS_DIR, campaign.id),
      { recursive: true, force: true }
    ).catch(() => {});
  }
}

bot.action('broadcast_confirm', async ctx => {
  await ctx.answerCbQuery();
  if (isOwner(ctx)) await executeBroadcast(ctx);
});

bot.command('pararbroadcast', async ctx => {
  if (!isOwner(ctx)) return;

  if (!broadcastRunning) {
    return ctx.reply('Não existe campanha em andamento.');
  }

  stopBroadcastRequested = true;
  await ctx.reply('⏸️ O envio será interrompido antes do próximo contato.');
});

// ======================================================
// ADMIN - CONTATOS
// ======================================================

bot.command('autorizar', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text
    .split(/\s+/)
    .slice(1)
    .join('')
    .replace(/\D/g, '');

  if (!/^[1-9]\d{7,14}$/.test(number)) {
    return ctx.reply('Número internacional inválido.');
  }

  contacts[`${number}@s.whatsapp.net`] = {
    active: true,
    consent: true,
    source: 'admin_recorded_consent',
    consentAt: new Date().toISOString()
  };

  await saveContacts();

  await ctx.reply(`✅ Contato autorizado: ${number}`);
});

bot.command('revogar', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text
    .split(/\s+/)
    .slice(1)
    .join('')
    .replace(/\D/g, '');

  if (!/^[1-9]\d{7,14}$/.test(number)) {
    return ctx.reply('Número internacional inválido.');
  }

  await unsubscribeContact(`${number}@s.whatsapp.net`);

  await ctx.reply(`✅ Autorização removida: ${number}`);
});

async function showContacts(ctx) {
  const list = authorizedContacts();

  await ctx.reply(
    '👥 CONTATOS AUTORIZADOS\n\n' +
    `Total: ${list.length}\n\n` +
    list.slice(0, 30)
      .map((c, i) => `${i + 1}. ${c.jid.split('@')[0]}`)
      .join('\n'),
    adminMenu
  );
}

bot.command('contatos', async ctx => {
  if (isOwner(ctx)) await showContacts(ctx);
});

bot.action('contacts', async ctx => {
  await ctx.answerCbQuery();
  if (isOwner(ctx)) await showContacts(ctx);
});

// ======================================================
// ERROS E INICIALIZAÇÃO
// ======================================================

bot.catch(error => {
  console.error('ERRO TELEGRAM:', error);
});

await initializeStorage();
await bot.launch();

console.log('BELLAMY STORE INICIADO.');

try {
  const { state } = await getSupabaseAuthState();

  if (state.creds.registered) {
    console.log('Sessão existente encontrada. Reconectando...');
    await connectWhatsApp();
  } else {
    console.log('Aguardando novo pareamento.');
  }
} catch (error) {
  console.error('ERRO AO RECUPERAR SESSÃO:', error);
}

// ======================================================
// ENCERRAMENTO
// ======================================================

async function shutdown(signal) {
  console.log('Encerrando:', signal);

  intentionalDisconnect = true;

  if (reconnectTimer) clearTimeout(reconnectTimer);

  try {
    sock?.end(new Error(signal));
  } catch {}

  await bot.stop(signal);
  process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
