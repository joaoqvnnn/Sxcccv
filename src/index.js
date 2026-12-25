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
  makeCacheableSignalKeyStore,
  getInteractiveResponse
} = baileys;

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_TELEGRAM_ID || '');
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY =
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY;

const PORT = Number(process.env.PORT || 3000);
const MEDIA_DIR = '/tmp/bellamy-campaigns';

if (!TOKEN || !OWNER_ID || !SUPABASE_URL || !SUPABASE_KEY) {
  throw new Error('Configure as variáveis do Render.');
}

if (typeof makeWASocket !== 'function') {
  throw new Error('Baileys não carregado corretamente.');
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

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// ======================================================
// ESTADO
// ======================================================

let sock = null;
let initializing = null;

let connectionState = 'close';
let reconnectTimer = null;
let reconnectAttempts = 0;
let intentionalDisconnect = false;

let pairingBusy = false;
let pairingNumber = null;
let pairingPromise = null;
let pairingResolve = null;
let pairingReject = null;
let pairingSocketId = null;
let pairingRequested = false;
let pairingRequestPromise = null;

let contacts = {};
let orders = {};
let campaignDraft = null;
let campaignRunning = false;
let stopCampaign = false;

const campaignCards = new Map();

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
// SUPABASE
// ======================================================

async function dbGet(key) {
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

async function dbSet(key, value) {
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

async function dbDelete(key) {
  const { error } = await supabase
    .from('bot_storage')
    .delete()
    .eq('key', key);

  if (error) throw error;
}

async function clearAuth() {
  const { error } = await supabase
    .from('bot_storage')
    .delete()
    .like('key', 'auth:%');

  if (error) throw error;
}

async function initializeStorage() {
  await fs.mkdir(MEDIA_DIR, { recursive: true });

  contacts = (await dbGet('contacts')) || {};
  orders = (await dbGet('orders')) || {};
}

async function saveContacts() {
  await dbSet('contacts', contacts);
}

async function saveOrders() {
  await dbSet('orders', orders);
}

// ======================================================
// AUTENTICAÇÃO BAILEYS
// ======================================================

async function getAuthState() {
  let creds = await dbGet('auth:creds');

  if (!creds) {
    creds = initAuthCreds();
    await dbSet('auth:creds', creds);
  }

  const keys = {
    get: async (type, ids) => {
      const result = {};

      for (const id of ids) {
        let value = await dbGet(`auth:key:${type}:${id}`);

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
            await dbDelete(key);
          } else {
            await dbSet(key, value);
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
    saveCreds: () => dbSet('auth:creds', creds)
  };
}

// ======================================================
// UTILITÁRIOS
// ======================================================

function normalize(value = '') {
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

function money(value) {
  return Number(value).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL'
  });
}

function isOwner(ctx) {
  return String(ctx.from?.id) === OWNER_ID;
}

function isIndividualJid(jid) {
  return typeof jid === 'string' &&
    (
      jid.endsWith('@s.whatsapp.net') ||
      jid.endsWith('@lid')
    );
}

function getProduct(id) {
  return products.find(p => p.id === id);
}

function authorizedContacts() {
  return Object.entries(contacts)
    .filter(([, item]) => item.active && item.consent)
    .map(([jid, item]) => ({ jid, ...item }));
}

// ======================================================
// SERVIDOR
// ======================================================

app.get('/', (_, res) => {
  res.send('BELLAMY STORE ONLINE');
});

app.get('/health', (_, res) => {
  res.json({
    online: true,
    whatsapp: Boolean(sock?.user),
    connection: connectionState,
    contacts: authorizedContacts().length,
    campaign: campaignRunning
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Bellamy Store online na porta ${PORT}`);
});

// ======================================================
// PAINEL TELEGRAM
// ======================================================

const adminMenu = Markup.inlineKeyboard([
  [Markup.button.callback('📱 Conectar WhatsApp', 'connect')],
  [Markup.button.callback('🔌 Desconectar WhatsApp', 'disconnect')],
  [Markup.button.callback('📊 Status', 'status')],
  [Markup.button.callback('📢 Criar carrossel', 'new_campaign')],
  [Markup.button.callback('👥 Contatos', 'contacts')],
  [Markup.button.callback('🛍️ Produtos', 'products')]
]);

bot.start(async ctx => {
  if (!isOwner(ctx)) {
    return ctx.reply('⛔ Acesso não autorizado.');
  }

  await ctx.reply(
    '🤖 BELLAMY STORE\n\nPAINEL ADMINISTRATIVO\n\nSelecione uma função:',
    adminMenu
  );
});

bot.command('status', async ctx => {
  if (!isOwner(ctx)) return;
  await showStatus(ctx);
});

async function showStatus(ctx) {
  await ctx.reply(
    '📊 STATUS\n\n' +
    `WhatsApp: ${sock?.user ? '🟢 Conectado' : '🔴 Desconectado'}\n` +
    `Conexão: ${connectionState}\n` +
    `Contatos autorizados: ${authorizedContacts().length}\n` +
    `Campanha: ${campaignRunning ? 'Em andamento' : 'Parada'}`,
    adminMenu
  );
}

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
    const { state, saveCreds } = await getAuthState();
    const { version } = await fetchLatestBaileysVersion();

    console.log('Versão Baileys:', version);

    const newSocket = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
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
        console.error('Erro salvando credenciais:', error);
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
// PAREAMENTO
// ======================================================

async function requestPairingOnce(currentSocket, number) {
  if (pairingRequested) return null;
  if (pairingRequestPromise) return pairingRequestPromise;
  if (currentSocket !== sock) return null;
  if (currentSocket.user) return null;

  pairingRequested = true;
  pairingSocketId = currentSocket;

  pairingRequestPromise = (async () => {
    try {
      console.log('Solicitando código de pareamento...');

      const code = await currentSocket.requestPairingCode(number);

      console.log('Código de pareamento gerado:', code);

      if (currentSocket !== sock) {
        throw new Error('Sessão alterada durante o pareamento.');
      }

      if (!code) {
        throw new Error('WhatsApp não retornou um código.');
      }

      return code;

    } catch (error) {
      const message = String(error?.message || error);

      console.error('PAREAMENTO RECUSADO:', message);

      if (
        message.includes('rate-overlimit') ||
        error?.data === 429 ||
        error?.output?.statusCode === 429
      ) {
        throw new Error(
          'WhatsApp limitou as solicitações. Aguarde antes de tentar novamente.'
        );
      }

      throw error;

    } finally {
      pairingRequestPromise = null;
    }
  })();

  return pairingRequestPromise;
}

async function handleConnectionUpdate(currentSocket, update) {
  const { connection, lastDisconnect } = update;

  if (connection) {
    connectionState = connection;
    console.log('WHATSAPP:', connection);
  }

  // Solicita somente uma vez, quando o socket estiver conectando.
  if (
    connection === 'connecting' &&
    pairingNumber &&
    !pairingRequested &&
    currentSocket === sock &&
    !currentSocket.user
  ) {
    requestPairingOnce(currentSocket, pairingNumber)
      .then(code => {
        if (code) {
          pairingResolve?.(code);
        }
      })
      .catch(error => {
        console.error('ERRO NO PAREAMENTO:', error);
        pairingReject?.(error);
      });
  }

  if (connection === 'open') {
    reconnectAttempts = 0;
    pairingNumber = null;
    pairingRequested = false;

    console.log('WHATSAPP CONECTADO:', currentSocket.user?.id);

    await bot.telegram.sendMessage(
      OWNER_ID,
      '✅ WhatsApp conectado com sucesso!'
    ).catch(() => {});

    return;
  }

  if (connection !== 'close') return;

  const error = lastDisconnect?.error;
  const statusCode = error?.output?.statusCode;

  console.error(
    'WhatsApp encerrou a conexão:',
    { statusCode, error: lastDisconnect?.error }
  );

  if (sock === currentSocket) sock = null;
  connectionState = 'close';

  if (
    statusCode === 515 ||
    statusCode === DisconnectReason.restartRequired
  ) {
    if (!intentionalDisconnect) {
      setTimeout(() => {
        connectWhatsApp().catch(console.error);
      }, 1500);
    }
    return;
  }

  if (statusCode === DisconnectReason.loggedOut) {
    pairingNumber = null;
    pairingRequested = false;
    await clearAuth().catch(console.error);

    await bot.telegram.sendMessage(
      OWNER_ID,
      '⚠️ Sessão encerrada. Faça um novo pareamento.'
    ).catch(() => {});

    return;
  }

  if (pairingReject && pairingNumber) {
    pairingReject(
      new Error(`Conexão encerrada: ${statusCode || 'desconhecido'}`)
    );
  }

  if (!intentionalDisconnect && !reconnectTimer) {
    reconnectAttempts++;

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWhatsApp().catch(console.error);
    }, Math.min(30000, reconnectAttempts * 3000));
  }
}

async function pairWhatsApp(ctx, inputNumber) {
  if (pairingBusy) {
    return ctx.reply('⏳ Já existe um pareamento em andamento.');
  }

  const number = String(inputNumber || '').replace(/\D/g, '');

  if (!/^[1-9]\d{7,14}$/.test(number)) {
    return ctx.reply('❌ Número internacional inválido.');
  }

  if (sock?.user) {
    return ctx.reply('✅ WhatsApp já está conectado.');
  }

  pairingBusy = true;
  pairingNumber = number;
  pairingRequested = false;

  const codePromise = new Promise((resolve, reject) => {
    pairingResolve = resolve;
    pairingReject = reject;
  });

  let timeout;

  try {
    await ctx.reply('⏳ Iniciando conexão com WhatsApp...');

    // Cria um único socket. Se já existir um em connecting, reutiliza.
    await connectWhatsApp();

    // Fallback: se o socket já estava em connecting antes do pairWhatsApp
    // ser chamado, o evento 'connecting' pode não disparar novamente.
    // Aguarda um pouco e dispara manualmente se ninguém pediu ainda.
    await wait(1000);

    if (
      sock &&
      !sock.user &&
      pairingNumber &&
      !pairingRequested &&
      !pairingRequestPromise
    ) {
      requestPairingOnce(sock, pairingNumber)
        .then(code => {
          if (code) pairingResolve?.(code);
        })
        .catch(error => {
          console.error('ERRO NO PAREAMENTO (fallback):', error);
          pairingReject?.(error);
        });
    }

    const timeoutPromise = new Promise((_, reject) => {
      timeout = setTimeout(() => {
        reject(new Error(
          'Tempo esgotado. O WhatsApp não liberou o código.'
        ));
      }, 60000);
    });

    const code = await Promise.race([
      codePromise,
      timeoutPromise
    ]);

    if (code) {
      await ctx.reply(
        '🔐 CÓDIGO DE PAREAMENTO\n\n' +
        `${code}\n\n` +
        'Abra o WhatsApp:\n' +
        'Configurações → Dispositivos conectados → ' +
        'Conectar dispositivo → Conectar com número de telefone.'
      );
    }

  } catch (error) {
    console.error('ERRO PAREAMENTO:', error);

    await ctx.reply(
      '❌ Não foi possível obter o código.\n\n' +
      error.message
    );

  } finally {
    clearTimeout(timeout);
    pairingBusy = false;
    pairingResolve = null;
    pairingReject = null;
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

  await ctx.reply('Envie /conectar seguido do número internacional.');
});

// ======================================================
// DESCONECTAR
// ======================================================

async function disconnectWhatsApp(ctx) {
  if (campaignRunning || pairingBusy || initializing) {
    return ctx.reply('⏳ Aguarde a operação atual terminar.');
  }

  intentionalDisconnect = true;

  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;

  const oldSocket = sock;
  sock = null;
  connectionState = 'close';

  pairingNumber = null;
  pairingRequested = false;

  try {
    if (oldSocket) {
      if (oldSocket.user) {
        await oldSocket.logout();
      } else {
        oldSocket.end(new Error('Desconexão solicitada.'));
      }
    }

    await clearAuth();

    await ctx.reply('🔌 WhatsApp desconectado.');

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
// JID E MENSAGENS
// ======================================================

function getContactJid(message) {
  const key = message.key || {};

  const candidates = [
    key.remoteJidAlt,
    key.remoteJid,
    key.participantAlt,
    key.participant
  ];

  return candidates.find(isIndividualJid) || null;
}

function unwrapMessage(message) {
  let content = message.message || {};

  for (let i = 0; i < 5; i++) {
    const next =
      content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message ||
      content.documentWithCaptionMessage?.message;

    if (!next) break;
    content = next;
  }

  return content;
}

function extractText(message) {
  const content = unwrapMessage(message);

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.title ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.templateButtonReplyMessage?.selectedDisplayText ||
    content.templateButtonReplyMessage?.selectedId ||
    content.interactiveResponseMessage?.body?.text ||
    ''
  );
}

function extractAction(message) {
  try {
    const response = getInteractiveResponse?.(message);

    if (response?.id) return response.id;
  } catch (error) {
    console.error('Erro lendo resposta interativa:', error);
  }

  const content = unwrapMessage(message);

  return (
    content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.templateButtonReplyMessage?.selectedId ||
    ''
  );
}

async function sendText(jid, text) {
  if (!sock?.user) throw new Error('WhatsApp desconectado.');
  if (!isIndividualJid(jid)) throw new Error('JID inválido.');

  return sock.sendMessage(jid, { text });
}

// ======================================================
// MENU INTERATIVO
// ======================================================

async function sendMainMenu(jid) {
  await sock.sendMessage(jid, {
    interactive: {
      header: {
        title: 'BELLAMY STORE'
      },
      body:
        'Olá! Seja bem-vindo à Bellamy Store.\n\n' +
        'Escolha uma opção para continuar:',
      footer: 'Atendimento automático',
      nativeFlow: {
        buttons: [
          {
            type: 'quick_reply',
            id: 'menu_catalogo',
            text: '🛍️ Catálogo'
          },
          {
            type: 'quick_reply',
            id: 'menu_conta',
            text: '👤 Minha conta'
          },
          {
            type: 'quick_reply',
            id: 'menu_saldo',
            text: '💰 Adicionar saldo'
          },
          {
            type: 'quick_reply',
            id: 'menu_associado',
            text: '💼 Associado'
          },
          {
            type: 'quick_reply',
            id: 'menu_suporte',
            text: '🆘 Suporte'
          }
        ]
      }
    }
  });
}

// ======================================================
// CATÁLOGO EM LISTA INTERATIVA
// ======================================================

async function sendCatalog(jid) {
  const rows = products.map(product => ({
    id: `product_${product.id}`,
    title: product.name.slice(0, 24),
    description:
      `${money(product.price)} • Estoque: ${product.stock}`.slice(0, 72)
  }));

  await sock.sendMessage(jid, {
    list: {
      title: 'Catálogo Bellamy Store',
      body: 'Escolha um produto para ver os detalhes e continuar.',
      footer: 'Produtos digitais',
      buttonText: 'ABRIR CATÁLOGO',
      sections: [
        {
          title: 'ASSINATURAS E SERVIÇOS',
          rows
        }
      ]
    }
  });
}

// ======================================================
// DETALHES DO PRODUTO
// ======================================================

async function sendProductDetails(jid, product) {
  await sock.sendMessage(jid, {
    interactive: {
      header: {
        title: product.name
      },
      body:
        `${product.description}\n\n` +
        `💰 Preço: ${money(product.price)}\n` +
        `📦 Estoque: ${product.stock}`,
      footer: 'BELLAMY STORE',
      nativeFlow: {
        buttons: [
          {
            type: 'quick_reply',
            id: `buy_${product.id}`,
            text: '🛒 Comprar'
          },
          {
            type: 'quick_reply',
            id: 'menu_catalogo',
            text: '↩️ Voltar ao catálogo'
          }
        ]
      }
    }
  });
}

// ======================================================
// CONTA E AÇÕES
// ======================================================

async function handleAction(jid, action) {
  if (!action) return false;

  if (action === 'menu_catalogo') {
    await sendCatalog(jid);
    return true;
  }

  if (action === 'menu_conta') {
    const userOrders = Object.values(orders)
      .filter(order => order.jid === jid);

    await sock.sendMessage(jid, {
      interactive: {
        header: { title: 'MINHA CONTA' },
        body:
          `👤 Identificador: ${jid.split('@')[0]}\n` +
          '💰 Saldo: R$ 0,00\n' +
          `🛍️ Pedidos: ${userOrders.length}`,
        footer: 'BELLAMY STORE',
        nativeFlow: {
          buttons: [
            {
              type: 'quick_reply',
              id: 'menu_catalogo',
              text: '🛍️ Catálogo'
            },
            {
              type: 'quick_reply',
              id: 'menu',
              text: '🏠 Menu'
            }
          ]
        }
      }
    });

    return true;
  }

  if (action === 'menu_saldo') {
    await sendText(
      jid,
      '💰 ADICIONAR SALDO\n\n' +
      'A integração de pagamento ainda não está configurada.'
    );
    return true;
  }

  if (action === 'menu_associado') {
    await sendText(
      jid,
      '💼 ÁREA DO ASSOCIADO\n\n' +
      'Área demonstrativa. O cadastro de associados ainda não está ativado.'
    );
    return true;
  }

  if (action === 'menu_suporte') {
    await sendText(
      jid,
      '🆘 SUPORTE BELLAMY STORE\n\n' +
      'Entre em contato com o administrador da loja.'
    );
    return true;
  }

  if (action.startsWith('product_')) {
    const product = getProduct(action.slice(8));

    if (product) {
      await sendProductDetails(jid, product);
    } else {
      await sendText(jid, 'Produto não encontrado.');
    }

    return true;
  }

  if (action.startsWith('buy_')) {
    const product = getProduct(action.slice(4));

    if (!product) {
      await sendText(jid, 'Produto não encontrado.');
      return true;
    }

    if (product.stock <= 0) {
      await sendText(jid, '❌ Produto sem estoque.');
      return true;
    }

    const orderId = randomUUID().slice(0, 8).toUpperCase();

    orders[orderId] = {
      id: orderId,
      jid,
      productId: product.id,
      productName: product.name,
      price: product.price,
      status: 'pending',
      createdAt: new Date().toISOString()
    };

    await saveOrders();

    await sock.sendMessage(jid, {
      interactive: {
        header: { title: 'CONFIRMAR PEDIDO' },
        body:
          `Produto: ${product.name}\n` +
          `Preço: ${money(product.price)}\n` +
          `Pedido: ${orderId}\n\n` +
          'A cobrança ainda não está integrada.',
        footer: 'BELLAMY STORE',
        nativeFlow: {
          buttons: [
            {
              type: 'quick_reply',
              id: `cancel_${orderId}`,
              text: 'Cancelar'
            },
            {
              type: 'quick_reply',
              id: 'menu_catalogo',
              text: 'Voltar ao catálogo'
            }
          ]
        }
      }
    });

    return true;
  }

  if (action.startsWith('cancel_')) {
    const id = action.slice(7);

    if (orders[id] && orders[id].jid === jid) {
      orders[id].status = 'cancelled';
      await saveOrders();
    }

    await sendText(jid, 'Pedido cancelado.');
    return true;
  }

  if (action.startsWith('promo_interest_')) {
    await sendText(
      jid,
      '✅ Recebemos seu interesse! Consulte o catálogo para continuar.'
    );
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

// ======================================================
// RECEBIMENTO DE MENSAGENS
// ======================================================

async function processIncomingMessages(currentSocket, event) {
  for (const message of event.messages || []) {
    try {
      if (!message.message || message.key?.fromMe) continue;

      const jid = getContactJid(message);

      if (!jid) {
        console.log('MENSAGEM SEM JID:', {
          remoteJid: message.key?.remoteJid,
          remoteJidAlt: message.key?.remoteJidAlt
        });
        continue;
      }

      const rawText = extractText(message).trim();
      const text = normalize(rawText);
      const action = extractAction(message);

      console.log('MENSAGEM RECEBIDA:', {
        jid,
        text: rawText,
        action
      });

      if (action && await handleAction(jid, action)) {
        continue;
      }

      if (['sair', 'parar'].includes(text)) {
        await unsubscribeContact(jid);
        await sendText(jid, '✅ Você saiu das promoções.');
        continue;
      }

      if (['promo', 'quero promo'].includes(text)) {
        await subscribeContact(jid);
        await sendText(jid, '✅ Cadastro de promoções confirmado.');
        continue;
      }

      if ([
        'oi',
        'ola',
        'menu',
        '/menu',
        '/start',
        'inicio',
        'voltar',
        'bom dia',
        'boa tarde',
        'boa noite'
      ].includes(text)) {
        await sendMainMenu(jid);
        continue;
      }

      if ([
        'servicos',
        'servico',
        'catalogo',
        'produtos',
        'assinaturas',
        'premium',
        '2'
      ].includes(text)) {
        await sendCatalog(jid);
        continue;
      }

      if (['conta', 'minha conta', 'perfil', '3'].includes(text)) {
        await handleAction(jid, 'menu_conta');
        continue;
      }

      if (['saldo', 'adicionar saldo', '1'].includes(text)) {
        await handleAction(jid, 'menu_saldo');
        continue;
      }

      if (['associado', 'area do associado', '4'].includes(text)) {
        await handleAction(jid, 'menu_associado');
        continue;
      }

      if (['suporte', 'atendimento', 'contato', '5'].includes(text)) {
        await handleAction(jid, 'menu_suporte');
        continue;
      }

      if (text.startsWith('comprar ')) {
        const id = text.slice(8).trim();
        const product = getProduct(id);

        if (product) {
          await sendProductDetails(jid, product);
        } else {
          await sendText(jid, 'Produto não encontrado.');
        }

        continue;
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

      await sendText(
        jid,
        'Não entendi sua mensagem.\n\nDigite MENU para abrir as opções.'
      );

    } catch (error) {
      console.error('ERRO MENSAGEM:', error);
    }
  }
}

// ======================================================
// CAMPANHAS - CRIAÇÃO NO TELEGRAM
// ======================================================

function startCampaign(ctx) {
  if (campaignRunning) {
    return ctx.reply('Existe uma campanha em andamento.');
  }

  if (campaignDraft) {
    return ctx.reply('Já existe uma campanha em preparação. Use /cancelar.');
  }

  campaignDraft = {
    id: randomUUID().slice(0, 12),
    description: '',
    count: 0,
    cards: [],
    current: 0,
    step: 'description'
  };

  return ctx.reply('📢 Envie o texto principal do carrossel.');
}

bot.command('broadcast', async ctx => {
  if (isOwner(ctx)) startCampaign(ctx);
});

bot.action('new_campaign', async ctx => {
  await ctx.answerCbQuery();
  if (isOwner(ctx)) startCampaign(ctx);
});

bot.command('cancelar', async ctx => {
  if (!isOwner(ctx)) return;

  if (!campaignDraft) {
    return ctx.reply('Não existe campanha em preparação.');
  }

  await fs.rm(
    path.join(MEDIA_DIR, campaignDraft.id),
    { recursive: true, force: true }
  ).catch(() => {});

  campaignDraft = null;

  await ctx.reply('❌ Campanha cancelada.');
});

// ======================================================
// CAMPANHAS - TEXTO
// ======================================================

bot.on('text', async ctx => {
  if (!isOwner(ctx) || !campaignDraft) return;

  const text = ctx.message.text.trim();

  if (text.startsWith('/')) return;

  const draft = campaignDraft;

  if (draft.step === 'description') {
    if (text.length < 3 || text.length > 1500) {
      return ctx.reply('Texto deve ter entre 3 e 1500 caracteres.');
    }

    draft.description = text;
    draft.step = 'count';

    return ctx.reply('Quantos cartões terá o carrossel? De 2 a 10.');
  }

  if (draft.step === 'count') {
    const count = Number(text);

    if (!Number.isInteger(count) || count < 2 || count > 10) {
      return ctx.reply('Informe uma quantidade de 2 a 10.');
    }

    draft.count = count;
    draft.step = 'photo';

    return ctx.reply('🖼️ Envie a imagem do primeiro produto.');
  }

  const card = draft.cards[draft.current];

  if (!card) return;

  if (draft.step === 'name') {
    card.name = text;
    draft.step = 'price';

    return ctx.reply('💰 Envie o preço do produto. Exemplo: 19,90');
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

    return ctx.reply('🔘 Envie o texto do botão deste cartão.');
  }

  if (draft.step === 'button') {
    card.buttonText = text;
    draft.current++;

    if (draft.current < draft.count) {
      draft.step = 'photo';

      return ctx.reply(
        `🖼️ Envie a imagem do produto ${draft.current + 1}/${draft.count}.`
      );
    }

    draft.step = 'preview';

    return showCampaignPreview(ctx);
  }
});

// ======================================================
// CAMPANHAS - IMAGENS
// ======================================================

bot.on('photo', async ctx => {
  if (!isOwner(ctx)) return;

  const draft = campaignDraft;

  if (!draft || draft.step !== 'photo') {
    return ctx.reply('Use /broadcast para iniciar uma campanha.');
  }

  try {
    const photos = ctx.message.photo;
    const photo = photos[photos.length - 1];

    const fileLink = await ctx.telegram.getFileLink(photo.file_id);
    const response = await fetch(fileLink.href);

    if (!response.ok) {
      throw new Error('Não foi possível baixar a imagem.');
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
      throw new Error('Imagem inválida ou maior que 5 MB.');
    }

    const folder = path.join(MEDIA_DIR, draft.id);
    await fs.mkdir(folder, { recursive: true });

    const imagePath = path.join(
      folder,
      `card_${draft.current + 1}.jpg`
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

    await ctx.reply('✅ Imagem recebida. Agora envie o nome do produto.');

  } catch (error) {
    console.error('ERRO IMAGEM:', error);
    await ctx.reply(`❌ ${error.message}`);
  }
});

// ======================================================
// PRÉVIA DA CAMPANHA
// ======================================================

async function showCampaignPreview(ctx) {
  const draft = campaignDraft;

  if (!draft || draft.cards.length !== draft.count) {
    return ctx.reply('Campanha incompleta.');
  }

  await ctx.reply('🧩 PRÉVIA DOS CARTÕES');

  for (const card of draft.cards) {
    await ctx.replyWithPhoto(
      { source: card.imagePath },
      {
        caption:
          `🛍️ ${card.name}\n` +
          `💰 ${money(card.price)}\n` +
          `${card.description}\n` +
          `Botão: ${card.buttonText}`
      }
    );
  }

  await ctx.reply(
    '📢 Confirmar envio do carrossel?\n\n' +
    `Cartões: ${draft.cards.length}\n` +
    `Contatos autorizados: ${authorizedContacts().length}`,
    Markup.inlineKeyboard([
      [Markup.button.callback('🚀 CONFIRMAR ENVIO', 'campaign_confirm')],
      [Markup.button.callback('❌ CANCELAR', 'campaign_cancel')]
    ])
  );
}

bot.action('campaign_cancel', async ctx => {
  await ctx.answerCbQuery();
  if (!isOwner(ctx)) return;

  if (campaignDraft) {
    await fs.rm(
      path.join(MEDIA_DIR, campaignDraft.id),
      { recursive: true, force: true }
    ).catch(() => {});
  }

  campaignDraft = null;

  await ctx.reply('❌ Campanha cancelada.');
});

// ======================================================
// CARROSSEL NATIVO - UMA ÚNICA MENSAGEM
// ======================================================

async function sendNativeCarousel(jid, campaign) {
  if (!sock?.user) {
    throw new Error('WhatsApp desconectado.');
  }

  const cards = [];

  for (const card of campaign.cards) {
    const imageBuffer = await fs.readFile(card.imagePath);

    cards.push({
      header: {
        image: imageBuffer
      },
      body:
        `🛍️ ${card.name}\n\n` +
        `${card.description}\n\n` +
        `💰 ${money(card.price)}`,
      buttons: [
        {
          type: 'quick_reply',
          id: `promo_interest_${card.id}`,
          text: card.buttonText.slice(0, 25)
        }
      ]
    });
  }

  // Uma mensagem com todos os cartões.
  // Não envia uma mensagem individual por produto.
  await sock.sendMessage(jid, {
    interactive: {
      body: campaign.description,
      footer: 'BELLAMY STORE • Deslize para ver os produtos',
      carousel: {
        cards
      }
    }
  });
}

// ======================================================
// DISPARO DA CAMPANHA
// ======================================================

async function executeCampaign(ctx) {
  if (campaignRunning) {
    return ctx.reply('Já existe uma campanha em andamento.');
  }

  if (!sock?.user) {
    return ctx.reply('Conecte o WhatsApp primeiro.');
  }

  if (!campaignDraft || campaignDraft.step !== 'preview') {
    return ctx.reply('Não existe campanha pronta.');
  }

  const campaign = campaignDraft;
  const recipients = authorizedContacts();

  if (!recipients.length) {
    return ctx.reply('Nenhum contato autorizado.');
  }

  campaignRunning = true;
  stopCampaign = false;
  campaignDraft = null;

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  await ctx.reply('🚀 Envio do carrossel iniciado.');

  try {
    for (const contact of recipients) {
      if (stopCampaign) break;

      if (!sock?.user) {
        throw new Error('WhatsApp desconectado durante o envio.');
      }

      const current = contacts[contact.jid];

      if (!current?.active || !current?.consent) {
        skipped++;
        continue;
      }

      try {
        await sendNativeCarousel(contact.jid, campaign);
        sent++;
      } catch (error) {
        failed++;
        console.error('ERRO ENVIO:', contact.jid, error);
      }

      await wait(3500);
    }

  } catch (error) {
    console.error('ERRO CAMPANHA:', error);
    await ctx.reply(`⚠️ Campanha interrompida: ${error.message}`);

  } finally {
    campaignRunning = false;
    stopCampaign = false;

    await ctx.reply(
      '📢 RELATÓRIO DA CAMPANHA\n\n' +
      `Contatos: ${recipients.length}\n` +
      `✅ Enviados: ${sent}\n` +
      `❌ Falhas: ${failed}\n` +
      `⏭️ Ignorados: ${skipped}`,
      adminMenu
    );

    await fs.rm(
      path.join(MEDIA_DIR, campaign.id),
      { recursive: true, force: true }
    ).catch(() => {});
  }
}

bot.action('campaign_confirm', async ctx => {
  await ctx.answerCbQuery();
  if (isOwner(ctx)) await executeCampaign(ctx);
});

bot.command('pararbroadcast', async ctx => {
  if (!isOwner(ctx)) return;

  if (!campaignRunning) {
    return ctx.reply('Não existe campanha em andamento.');
  }

  stopCampaign = true;

  await ctx.reply('⏸️ O envio será interrompido antes do próximo contato.');
});

// ======================================================
// CONTATOS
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

  const jid = `${number}@s.whatsapp.net`;

  contacts[jid] = {
    ...(contacts[jid] || {}),
    active: false,
    consent: false,
    revokedAt: new Date().toISOString()
  };

  await saveContacts();

  await ctx.reply(`✅ Autorização removida: ${number}`);
});

async function showContacts(ctx) {
  const list = authorizedContacts();

  await ctx.reply(
    '👥 CONTATOS AUTORIZADOS\n\n' +
    `Total: ${list.length}\n\n` +
    list.slice(0, 50)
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

bot.action('products', async ctx => {
  await ctx.answerCbQuery();
  if (!isOwner(ctx)) return;

  const list = products.map(p =>
    `• ${p.name} — ${money(p.price)} — estoque ${p.stock}`
  ).join('\n');

  await ctx.reply(`🛍️ PRODUTOS\n\n${list}`, adminMenu);
});

// ======================================================
// INICIALIZAÇÃO
// ======================================================

bot.catch(error => {
  console.error('ERRO TELEGRAM:', error);
});

await initializeStorage();
await bot.launch();

console.log('BELLAMY STORE INICIADO.');

try {
  const { state } = await getAuthState();

  if (state.creds.registered) {
    console.log('Sessão salva encontrada. Reconectando...');
    await connectWhatsApp();
  } else {
    console.log('WhatsApp ainda não pareado. Aguardando /conectar no Telegram.');
  }
} catch (error) {
  console.error('ERRO RECUPERANDO SESSÃO:', error);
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
