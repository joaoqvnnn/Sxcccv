
import 'dotenv/config';

import express from 'express';
import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { Telegraf, Markup } from 'telegraf';
import * as baileys from '@whiskeysockets/baileys';

// ==================================================
// CONFIGURAÇÕES
// ==================================================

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

if (typeof makeWASocket !== 'function') {
  throw new Error('makeWASocket não encontrado.');
}

if (!BufferJSON || !initAuthCreds) {
  throw new Error('Exports de autenticação do Baileys não encontrados.');
}

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_ID = String(process.env.OWNER_TELEGRAM_ID || '');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY =
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY;

const PORT = Number(process.env.PORT || 3000);
const CAMPAIGNS_DIR = '/tmp/bellamy-campaigns';

if (!TOKEN || !OWNER_ID) {
  throw new Error('Configure TELEGRAM_BOT_TOKEN e OWNER_TELEGRAM_ID.');
}

if (!SUPABASE_URL || !SUPABASE_KEY) {
  throw new Error('Configure SUPABASE_URL e SUPABASE_SECRET_KEY.');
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

// ==================================================
// ESTADO
// ==================================================

let sock = null;
let initializing = null;
let pairingBusy = false;
let intentionalDisconnect = false;
let reconnectTimer = null;
let connectionState = 'close';

let contacts = {};
let broadcastDraft = null;
let broadcastRunning = false;
let stopBroadcastRequested = false;

// ==================================================
// PRODUTOS DE DEMONSTRAÇÃO
// ==================================================

const products = [
  {
    id: 'steam',
    name: 'STEAM (JOGOS ALEATÓRIOS)',
    price: 4,
    stock: 13,
    description: 'Produto digital de demonstração.'
  },
  {
    id: 'tidal_familia',
    name: 'TIDAL MUSIC (FAMÍLIA)',
    price: 4,
    stock: 3,
    description: 'Assinatura família de demonstração.'
  },
  {
    id: 'tidal_individual',
    name: 'TIDAL MUSIC (INDIVIDUAL)',
    price: 4,
    stock: 6,
    description: 'Assinatura individual de demonstração.'
  },
  {
    id: 'viki_plus',
    name: 'VIKI RAKUTEN (PLUS)',
    price: 4,
    stock: 12,
    description: 'Plano Plus de demonstração.'
  },
  {
    id: 'viki_standard',
    name: 'VIKI RAKUTEN (STANDARD)',
    price: 4,
    stock: 4,
    description: 'Plano Standard de demonstração.'
  },
  {
    id: 'youtube',
    name: 'YOUTUBE PREMIUM (LINK DE CONVITE)',
    price: 8,
    stock: 4,
    description: 'Plano Premium de demonstração.'
  }
];

// ==================================================
// SUPABASE
// ==================================================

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
  const jsonValue = JSON.parse(
    JSON.stringify(value, BufferJSON.replacer)
  );

  const { error } = await supabase
    .from('bot_storage')
    .upsert({
      key,
      value: jsonValue,
      updated_at: new Date().toISOString()
    }, {
      onConflict: 'key'
    });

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
        let value = await storageGet(
          `auth:key:${type}:${id}`
        );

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
      keys: typeof makeCacheableSignalKeyStore === 'function'
        ? makeCacheableSignalKeyStore(keys, logger)
        : keys
    },

    saveCreds: () => storageSet('auth:creds', creds)
  };
}

async function saveContacts() {
  await storageSet('contacts', contacts);
}

async function initializeStorage() {
  await fs.mkdir(CAMPAIGNS_DIR, { recursive: true });

  contacts = (await storageGet('contacts')) || {};

  console.log(
    'Contatos autorizados:',
    Object.values(contacts).filter(c => c.active && c.consent).length
  );
}

// ==================================================
// UTILITÁRIOS
// ==================================================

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

function formatMoney(value) {
  return Number(value).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL'
  });
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getProduct(id) {
  return products.find(p => p.id === id);
}

function getAuthorizedContacts() {
  return Object.entries(contacts)
    .filter(([, c]) => c.active && c.consent)
    .map(([jid, c]) => ({ jid, ...c }));
}

function safeCampaignId() {
  return randomUUID().replace(/-/g, '').slice(0, 12);
}

// ==================================================
// SERVIDOR
// ==================================================

app.get('/', (_, res) => {
  res.send('BELLAMY STORE - ONLINE');
});

app.get('/health', (_, res) => {
  res.json({
    status: 'online',
    whatsapp: Boolean(sock?.user),
    connection: connectionState,
    authorizedContacts: getAuthorizedContacts().length,
    broadcasting: broadcastRunning
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('Servidor iniciado:', PORT);
});

// ==================================================
// MENU ADMINISTRATIVO
// ==================================================

const adminMenu = Markup.inlineKeyboard([
  [Markup.button.callback('📱 Conectar WhatsApp', 'connect')],
  [Markup.button.callback('🔌 Desconectar WhatsApp', 'disconnect')],
  [Markup.button.callback('📊 Status', 'status')],
  [Markup.button.callback('📢 Criar carrossel', 'new_broadcast')],
  [Markup.button.callback('👥 Contatos autorizados', 'contacts')]
]);

bot.start(async ctx => {
  if (!isOwner(ctx)) {
    return ctx.reply('⛔ Acesso não autorizado.');
  }

  await ctx.reply(
    '🤖 BELLAMY STORE\n\nPAINEL ADMINISTRATIVO\n\nEscolha uma opção:',
    adminMenu
  );
});

// ==================================================
// STATUS
// ==================================================

async function showStatus(ctx) {
  await ctx.reply(
    '📊 STATUS DO SISTEMA\n\n' +
    `WhatsApp: ${sock?.user ? '🟢 Conectado' : '🔴 Desconectado'}\n` +
    `Conexão: ${connectionState}\n` +
    `Contatos autorizados: ${getAuthorizedContacts().length}\n` +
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

// ==================================================
// CONEXÃO WHATSAPP
// ==================================================

async function connectWhatsApp() {
  if (sock) return sock;
  if (initializing) return initializing;

  initializing = (async () => {
    const { state, saveCreds } = await getSupabaseAuthState();
    const { version } = await fetchLatestBaileysVersion();

    console.log('Versão WhatsApp:', version);

    const newSocket = makeWASocket({
      version,
      auth: state,
      logger,
      browser: ['Bellamy Store', 'Chrome', '1.0.0'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 30000,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      printQRInTerminal: false
    });

    sock = newSocket;
    connectionState = 'connecting';

    newSocket.ev.on('creds.update', () => {
      saveCreds().catch(error => {
        console.error('Erro ao salvar sessão:', error);
      });
    });

    registerMessageHandler(newSocket);

    newSocket.ev.on('connection.update', async update => {
      const { connection, lastDisconnect } = update;

      if (connection) {
        connectionState = connection;
        console.log('WhatsApp:', connection);
      }

      if (connection === 'open') {
        console.log('WhatsApp conectado.');

        await bot.telegram.sendMessage(
          OWNER_ID,
          '✅ WhatsApp conectado!\n\nAtendimento e campanhas ativos.'
        ).catch(() => {});
      }

      if (connection === 'close') {
        const error = lastDisconnect?.error;
        const statusCode = error?.output?.statusCode;

        console.error('Conexão encerrada:', {
          statusCode,
          message: error?.message
        });

        if (sock === newSocket) sock = null;

        connectionState = 'close';

        if (intentionalDisconnect) return;

        if (statusCode === DisconnectReason.loggedOut) {
          await clearWhatsAppAuth().catch(console.error);

          await bot.telegram.sendMessage(
            OWNER_ID,
            '⚠️ Sessão encerrada. Será necessário fazer um novo pareamento.'
          ).catch(() => {});

          return;
        }

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;

            connectWhatsApp().catch(error => {
              console.error('Erro ao reconectar:', error);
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

// ==================================================
// PAREAMENTO
// ==================================================

async function pairWhatsApp(ctx, number) {
  if (pairingBusy) {
    return ctx.reply('⏳ Pareamento em andamento.');
  }

  number = String(number).replace(/\D/g, '');

  if (!/^\d{10,15}$/.test(number)) {
    return ctx.reply('❌ Número internacional inválido.');
  }

  if (sock?.user) {
    return ctx.reply('✅ WhatsApp já conectado.');
  }

  if (sock) {
    return ctx.reply('⏳ Conexão em andamento. Consulte /status.');
  }

  pairingBusy = true;

  try {
    await ctx.reply('⏳ Inicializando WhatsApp...');

    const currentSocket = await connectWhatsApp();

    await wait(3000);

    if (currentSocket !== sock) {
      throw new Error('Socket encerrado.');
    }

    if (currentSocket.user) {
      return ctx.reply('✅ WhatsApp conectado.');
    }

    const code = await currentSocket.requestPairingCode(number);

    await ctx.reply(
      '🔐 CÓDIGO DE PAREAMENTO\n\n' +
      `${code}\n\n` +
      'Abra Dispositivos conectados no WhatsApp e escolha Conectar com número de telefone.'
    );

  } catch (error) {
    console.error('Erro pareamento:', error);
    await ctx.reply(`❌ Falha no pareamento: ${error.message}`);
  } finally {
    pairingBusy = false;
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
    return ctx.reply('/conectar 5511999999999');
  }

  await pairWhatsApp(ctx, number);
});

bot.action('connect', async ctx => {
  await ctx.answerCbQuery();

  if (isOwner(ctx)) {
    await ctx.reply('Envie o número com DDI e DDD.');
  }
});

// ==================================================
// DESCONECTAR
// ==================================================

async function disconnectWhatsApp(ctx) {
  if (pairingBusy || initializing || broadcastRunning) {
    return ctx.reply('⏳ Aguarde as operações em andamento.');
  }

  intentionalDisconnect = true;

  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;

  const oldSocket = sock;
  sock = null;
  connectionState = 'close';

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
    console.error('Erro desconectar:', error);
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

// ==================================================
// WHATSAPP - MENU
// ==================================================

async function sendText(jid, text) {
  if (!sock?.user) {
    throw new Error('WhatsApp não conectado.');
  }

  return sock.sendMessage(jid, { text });
}

async function sendMainMenu(jid) {
  await sendText(
    jid,
    '🤖 BELLAMY STORE\n\n' +
    'Olá! Seja bem-vindo à nossa loja!\n\n' +
    'Escolha uma opção enviando uma palavra:\n\n' +
    '💸 SALDO — Adicionar saldo\n' +
    '🛍️ SERVIÇOS — Ver assinaturas\n' +
    '👤 CONTA — Minha conta\n' +
    '💼 ASSOCIADO — Área do associado\n' +
    '🆘 SUPORTE — Atendimento\n\n' +
    '📢 Para receber promoções, envie PROMO.'
  );
}

// ==================================================
// CATÁLOGO DE DEMONSTRAÇÃO
// ==================================================

async function sendCatalog(jid) {
  const text = products.map((p, i) =>
    `${i + 1}. ${p.name}\n` +
    `💰 ${formatMoney(p.price)} | 📦 Estoque: ${p.stock}`
  ).join('\n\n');

  await sendText(
    jid,
    '📂 BELLAMY STORE — SERVIÇOS\n\n' +
    `${text}\n\n` +
    'Envie o número do produto para ver os detalhes.\n' +
    'Exemplo: 1\n\nDigite MENU para voltar.'
  );
}

async function sendProductDetails(jid, product) {
  await sendText(
    jid,
    `📦 ${product.name}\n\n` +
    `${product.description}\n\n` +
    `💰 Preço: ${formatMoney(product.price)}\n` +
    `📦 Estoque: ${product.stock}\n\n` +
    `Para continuar, envie COMPRAR ${product.id}.\n` +
    'Digite SERVIÇOS para voltar.'
  );
}

async function handleAction(jid, action) {
  if (action === 'menu_principal') {
    await sendMainMenu(jid);
    return true;
  }

  if (action === 'menu_saldo') {
    await sendText(jid, '💸 ADICIONAR SALDO\n\nRecarga em demonstração.');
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
      'Saldo: R$ 0,00\nPedidos: 0\nCategoria: Cliente'
    );
    return true;
  }

  if (action === 'menu_associado') {
    await sendText(jid, '💼 ÁREA DO ASSOCIADO\n\nCadastro em demonstração.');
    return true;
  }

  if (action === 'menu_suporte') {
    await sendText(jid, '🆘 CONTATO DO SUPORTE\n\nAtendimento em demonstração.');
    return true;
  }

  if (action.startsWith('promo_interest_')) {
    const id = action.replace('promo_interest_', '');
    const product = getCampaignProduct(id);

    if (product) {
      await sendText(
        jid,
        `❤️ Você demonstrou interesse em ${product.name}.\n\n` +
        `Preço: ${formatMoney(product.price)}\n\n` +
        'Nossa equipe poderá ajudar com os detalhes.'
      );
    } else {
      await sendText(jid, '❤️ Obrigado pelo interesse na promoção!');
    }

    return true;
  }

  if (action.startsWith('comprar_')) {
    const product = getProduct(action.replace('comprar_', ''));

    if (!product) {
      await sendText(jid, 'Produto não encontrado.');
      return true;
    }

    await sendText(
      jid,
      '🛒 CONFIRMAÇÃO DE DEMONSTRAÇÃO\n\n' +
      `${product.name}\n` +
      `${formatMoney(product.price)}\n\n` +
      'Esta demonstração não cria cobrança nem pedido real.'
    );

    return true;
  }

  const product = getProduct(action);

  if (product) {
    await sendProductDetails(jid, product);
    return true;
  }

  return false;
}

// ==================================================
// CONTATOS E CONSENTIMENTO
// ==================================================

function getContactJid(message) {
  const key = message.key || {};

  const candidates = [
    key.remoteJid,
    key.remoteJidAlt,
    key.participant,
    key.participantAlt
  ];

  return candidates.find(jid =>
    typeof jid === 'string' &&
    (
      jid.endsWith('@s.whatsapp.net') ||
      jid.endsWith('@lid')
    ) &&
    !jid.endsWith('@g.us') &&
    !jid.endsWith('@broadcast')
  ) || null;
}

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

// ==================================================
// RESPOSTAS INTERATIVAS
// ==================================================

function extractText(message) {
  const content = message.message || {};

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.templateButtonReplyMessage?.selectedId ||
    ''
  );
}

function extractAction(message) {
  const content = message.message || {};

  if (content.buttonsResponseMessage?.selectedButtonId) {
    return content.buttonsResponseMessage.selectedButtonId;
  }

  if (content.listResponseMessage?.singleSelectReply?.selectedRowId) {
    return content.listResponseMessage.singleSelectReply.selectedRowId;
  }

  if (content.templateButtonReplyMessage?.selectedId) {
    return content.templateButtonReplyMessage.selectedId;
  }

  if (typeof baileys.getInteractiveResponse === 'function') {
    try {
      return baileys.getInteractiveResponse(message)?.id || '';
    } catch (error) {
      console.error('Erro lendo botão:', error);
    }
  }

  return '';
}

// ==================================================
// MENSAGENS RECEBIDAS
// ==================================================

function registerMessageHandler(socket) {
  socket.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const message of messages) {
      try {
        if (!message.message || message.key.fromMe) continue;

        const jid = getContactJid(message);
        if (!jid) continue;

        const text = normalize(extractText(message));
        const action = extractAction(message);

        console.log('MENSAGEM RECEBIDA:', {
          jid,
          text,
          action
        });

        if (
          ['sair', 'parar', 'cancelar promo', 'nao quero promo']
            .includes(text)
        ) {
          await unsubscribeContact(jid);

          await sendText(
            jid,
            '✅ Você não receberá mais nossas promoções. Envie PROMO para voltar.'
          );

          continue;
        }

        if (text === 'promo' || text === 'quero promo') {
          await subscribeContact(jid);

          await sendText(
            jid,
            '✅ Cadastro confirmado! Você autorizou receber nossas promoções. Para cancelar, envie SAIR.'
          );

          continue;
        }

        if (action && await handleAction(jid, action)) {
          continue;
        }

        if (
          ['oi', 'ola', 'menu', '/start', 'bom dia', 'boa tarde', 'boa noite']
            .includes(text)
        ) {
          await sendMainMenu(jid);
          continue;
        }

        if (['servicos', 'catalogo', 'assinaturas'].includes(text)) {
          await sendCatalog(jid);
          continue;
        }

        if (text === 'saldo') {
          await handleAction(jid, 'menu_saldo');
          continue;
        }

        if (text === 'conta' || text === 'meu') {
          await handleAction(jid, 'menu_conta');
          continue;
        }

        if (text === 'associado') {
          await handleAction(jid, 'menu_associado');
          continue;
        }

        if (text === 'suporte') {
          await handleAction(jid, 'menu_suporte');
          continue;
        }

        if (text.startsWith('comprar ')) {
          const id = text.slice('comprar '.length).trim();
          const product = getProduct(id);

          if (product) {
            await sendProductDetails(jid, product);
            continue;
          }
        }

        const productNumber = Number(text);

        if (
          Number.isInteger(productNumber) &&
          productNumber >= 1 &&
          productNumber <= products.length
        ) {
          await sendProductDetails(jid, products[productNumber - 1]);
          continue;
        }

        await sendText(
          jid,
          '🤖 Não entendi sua mensagem.\n\nDigite MENU para abrir as opções.'
        );

      } catch (error) {
        console.error('Erro ao processar mensagem:', error);
      }
    }
  });
}

// ==================================================
// EDITOR DE CAMPANHAS
// ==================================================

function getCampaignProduct(id) {
  if (!broadcastDraft) return null;

  return broadcastDraft.cards.find(card => card.id === id) || null;
}

async function removeDraftFiles(draft) {
  if (!draft?.id) return;

  await fs.rm(
    path.join(CAMPAIGNS_DIR, draft.id),
    { recursive: true, force: true }
  ).catch(() => {});
}

function beginBroadcast(ctx) {
  if (broadcastRunning) {
    return ctx.reply('⏳ Já existe uma campanha em andamento.');
  }

  if (broadcastDraft) {
    return ctx.reply('⚠️ Já existe uma campanha em preparação. Use /cancelar para descartá-la.');
  }

  broadcastDraft = {
    id: safeCampaignId(),
    owner: String(ctx.from.id),
    description: '',
    count: 0,
    cards: [],
    current: 0,
    step: 'description'
  };

  return ctx.reply(
    '📢 CRIAR CARROSSEL DE PRODUTOS\n\n' +
    'Primeiro, envie o texto principal da campanha.\n\n' +
    'Exemplo: 🔥 Ofertas especiais da Bellamy Store!\n\n' +
    'Digite /cancelar para cancelar.'
  );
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

  if (!broadcastDraft) {
    return ctx.reply('Não existe campanha em preparação.');
  }

  await removeDraftFiles(broadcastDraft);
  broadcastDraft = null;

  await ctx.reply('❌ Campanha cancelada.');
});

// ==================================================
// EDITOR - RECEBER TEXTO
// ==================================================

bot.on('text', async ctx => {
  if (!isOwner(ctx)) return;

  const text = ctx.message.text.trim();

  if (text.startsWith('/')) return;

  if (!broadcastDraft) return;

  const draft = broadcastDraft;

  if (draft.step === 'description') {
    if (text.length < 3 || text.length > 1500) {
      return ctx.reply('O texto principal deve ter entre 3 e 1500 caracteres.');
    }

    draft.description = text;
    draft.step = 'count';

    return ctx.reply(
      '🛍️ QUANTOS PRODUTOS TERÁ O CARROSSEL?\n\n' +
      'Digite um número entre 2 e 10.'
    );
  }

  if (draft.step === 'count') {
    const count = Number(text);

    if (!Number.isInteger(count) || count < 2 || count > 10) {
      return ctx.reply('❌ Informe um número entre 2 e 10.');
    }

    draft.count = count;
    draft.current = 0;
    draft.cards = [];
    draft.step = 'photo';

    return askForProductPhoto(ctx);
  }

  const card = draft.cards[draft.current];

  if (!card) {
    return ctx.reply('Erro ao localizar o produto atual. Use /cancelar e comece novamente.');
  }

  if (draft.step === 'name') {
    if (text.length < 2 || text.length > 50) {
      return ctx.reply('O nome deve ter entre 2 e 50 caracteres.');
    }

    card.name = text;
    draft.step = 'price';

    return ctx.reply('💰 Informe o preço do produto.\n\nExemplo: 19,90');
  }

  if (draft.step === 'price') {
    const normalizedPrice = text
      .replace(/[R$\s]/g, '')
      .replace(/\./g, '')
      .replace(',', '.');

    const price = Number(normalizedPrice);

    if (!Number.isFinite(price) || price <= 0 || price > 100000) {
      return ctx.reply('❌ Preço inválido. Exemplo: 19,90');
    }

    card.price = price;
    draft.step = 'card_description';

    return ctx.reply('📝 Agora envie uma descrição curta deste produto.');
  }

  if (draft.step === 'card_description') {
    if (text.length < 2 || text.length > 500) {
      return ctx.reply('A descrição deve ter entre 2 e 500 caracteres.');
    }

    card.description = text;
    draft.step = 'button';

    return ctx.reply(
      '🔘 Qual será o texto do botão?\n\n' +
      'Exemplo: Ver Netflix'
    );
  }

  if (draft.step === 'button') {
    if (text.length < 2 || text.length > 30) {
      return ctx.reply('O botão deve ter entre 2 e 30 caracteres.');
    }

    card.buttonText = text;

    draft.current++;

    if (draft.current < draft.count) {
      draft.step = 'photo';
      return askForProductPhoto(ctx);
    }

    draft.step = 'preview';
    return showCampaignPreview(ctx);
  }
});

// ==================================================
// EDITOR - PEDIR FOTO
// ==================================================

async function askForProductPhoto(ctx) {
  const draft = broadcastDraft;

  await ctx.reply(
    `🖼️ PRODUTO ${draft.current + 1}/${draft.count}\n\n` +
    'Envie a foto deste produto como imagem no Telegram.'
  );
}

// ==================================================
// EDITOR - RECEBER FOTO
// ==================================================

bot.on('photo', async ctx => {
  if (!isOwner(ctx)) return;

  const draft = broadcastDraft;

  if (!draft || draft.step !== 'photo') {
    return ctx.reply('Use /broadcast para iniciar uma campanha.');
  }

  try {
    const photo = ctx.message.photo[ctx.message.photo.length - 1];

    const fileLink = await ctx.telegram.getFileLink(photo.file_id);
    const response = await fetch(fileLink.href);

    if (!response.ok) {
      throw new Error('Falha ao baixar a foto do Telegram.');
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
      throw new Error('A imagem deve ter até 5 MB.');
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

    await ctx.reply(
      '✅ Imagem recebida!\n\n' +
      'Agora informe o nome do produto.'
    );

  } catch (error) {
    console.error('Erro ao receber foto:', error);

    await ctx.reply(
      `❌ Não foi possível receber a imagem: ${error.message}\n\nTente enviar novamente.`
    );
  }
});

// ==================================================
// PRÉVIA DA CAMPANHA
// ==================================================

async function showCampaignPreview(ctx) {
  const draft = broadcastDraft;

  if (!draft || draft.cards.length !== draft.count) {
    return ctx.reply('❌ A campanha ainda não está completa.');
  }

  await ctx.reply('🧩 Montando prévia dos cartões...');

  for (let i = 0; i < draft.cards.length; i++) {
    const card = draft.cards[i];

    await ctx.replyWithPhoto(
      { source: card.imagePath },
      {
        caption:
          `${i === 0 ? '📢 ' + draft.description + '\n\n' : ''}` +
          `🛍️ ${card.name}\n` +
          `💰 ${formatMoney(card.price)}\n\n` +
          `${card.description}\n\n` +
          `🔘 Botão: ${card.buttonText}\n` +
          `Cartão ${i + 1}/${draft.cards.length}`
      }
    );
  }

  await ctx.reply(
    '✅ PRÉVIA COMPLETA\n\n' +
    `Produtos: ${draft.cards.length}\n` +
    `Destinatários autorizados: ${getAuthorizedContacts().length}\n\n` +
    'Deseja divulgar este carrossel?',
    Markup.inlineKeyboard([
      [
        Markup.button.callback('🚀 CONFIRMAR ENVIO', 'broadcast_confirm')
      ],
      [
        Markup.button.callback('❌ CANCELAR', 'broadcast_cancel')
      ]
    ])
  );
}

// ==================================================
// CANCELAR
// ==================================================

bot.action('broadcast_cancel', async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx)) return;

  await removeDraftFiles(broadcastDraft);
  broadcastDraft = null;

  await ctx.reply('❌ Campanha cancelada.');
});

// ==================================================
// ENVIO DO CARROSSEL WHATSAPP
// ==================================================

async function sendCarousel(jid, campaign) {
  if (!sock?.user) {
    throw new Error('WhatsApp não conectado.');
  }

  const cards = campaign.cards.map((card, index) => ({
    header: {
      image: {
        url: card.imagePath
      }
    },

    body:
      `🛍️ ${card.name}\n\n` +
      `${card.description}\n\n` +
      `💰 ${formatMoney(card.price)}`,

    footer: `Produto ${index + 1}/${campaign.cards.length}`,

    buttons: [
      {
        type: 'quick_reply',
        id: `promo_interest_${card.id}`,
        text: card.buttonText
      }
    ]
  }));

  return sock.sendMessage(jid, {
    interactive: {
      body: campaign.description,
      footer: 'BELLAMY STORE',
      carousel: {
        cards
      }
    }
  });
}

// ==================================================
// CONFIRMAR E EXECUTAR CAMPANHA
// ==================================================

async function executeBroadcast(ctx) {
  if (broadcastRunning) {
    return ctx.reply('Já existe uma campanha em andamento.');
  }

  if (!sock?.user) {
    return ctx.reply('❌ Conecte o WhatsApp antes de divulgar.');
  }

  if (!broadcastDraft || broadcastDraft.step !== 'preview') {
    return ctx.reply('Não existe campanha pronta.');
  }

  const campaign = broadcastDraft;
  const recipients = getAuthorizedContacts();

  if (!recipients.length) {
    return ctx.reply('⚠️ Não existem contatos autorizados.');
  }

  broadcastRunning = true;
  stopBroadcastRequested = false;
  broadcastDraft = null;

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  await ctx.reply(
    '🚀 CAMPANHA INICIADA\n\n' +
    `Produtos: ${campaign.cards.length}\n` +
    `Destinatários: ${recipients.length}\n\n` +
    'Enviando individualmente.'
  );

  try {
    for (const contact of recipients) {
      if (stopBroadcastRequested) break;

      if (!sock?.user) {
        throw new Error('WhatsApp desconectado durante o envio.');
      }

      const current = contacts[contact.jid];

      if (!current?.active || !current?.consent) {
        skipped++;
        continue;
      }

      try {
        await sendCarousel(contact.jid, campaign);
        sent++;

      } catch (error) {
        failed++;

        console.error(
          'Falha ao enviar carrossel:',
          contact.jid,
          error.message
        );
      }

      await wait(3500);

      const processed = sent + failed + skipped;

      if (processed % 10 === 0 || processed === recipients.length) {
        await ctx.telegram.sendMessage(
          ctx.chat.id,
          `📊 PROGRESSO\n\n` +
          `Processados: ${processed}/${recipients.length}\n` +
          `Enviados: ${sent}\n` +
          `Falhas: ${failed}\n` +
          `Ignorados: ${skipped}`
        );
      }
    }

  } catch (error) {
    console.error('Erro geral da campanha:', error);
    await ctx.reply(`⚠️ Campanha interrompida: ${error.message}`);

  } finally {
    broadcastRunning = false;
    stopBroadcastRequested = false;

    const stopped =
      sent + failed + skipped < recipients.length;

    await ctx.reply(
      '📢 RELATÓRIO FINAL\n\n' +
      `Total: ${recipients.length}\n` +
      `✅ Enviados: ${sent}\n` +
      `❌ Falhas: ${failed}\n` +
      `⏭️ Ignorados: ${skipped}\n` +
      `Situação: ${stopped ? 'Interrompida' : 'Finalizada'}`,
      adminMenu
    );

    await removeDraftFiles(campaign);
  }
}

bot.action('broadcast_confirm', async ctx => {
  await ctx.answerCbQuery();

  if (isOwner(ctx)) {
    await executeBroadcast(ctx);
  }
});

// ==================================================
// PARAR CAMPANHA
// ==================================================

bot.command('pararbroadcast', async ctx => {
  if (!isOwner(ctx)) return;

  if (!broadcastRunning) {
    return ctx.reply('Não existe campanha em andamento.');
  }

  stopBroadcastRequested = true;

  await ctx.reply(
    '⏸️ Solicitação recebida. O envio será interrompido antes do próximo contato.'
  );
});

// ==================================================
// AUTORIZAR CONTATO
// ==================================================

bot.command('autorizar', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text
    .split(/\s+/)
    .slice(1)
    .join('')
    .replace(/\D/g, '');

  if (!/^\d{10,15}$/.test(number)) {
    return ctx.reply('/autorizar 5511999999999');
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

// ==================================================
// REVOGAR CONTATO
// ==================================================

bot.command('revogar', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text
    .split(/\s+/)
    .slice(1)
    .join('')
    .replace(/\D/g, '');

  if (!/^\d{10,15}$/.test(number)) {
    return ctx.reply('/revogar 5511999999999');
  }

  await unsubscribeContact(`${number}@s.whatsapp.net`);

  await ctx.reply(`✅ Autorização removida: ${number}`);
});

// ==================================================
// LISTAR CONTATOS
// ==================================================

async function showContacts(ctx) {
  const authorized = getAuthorizedContacts();

  await ctx.reply(
    '👥 CONTATOS AUTORIZADOS\n\n' +
    `Total: ${authorized.length}\n\n` +
    authorized.slice(0, 30)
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

// ==================================================
// ERROS E INICIALIZAÇÃO
// ==================================================

bot.catch(error => {
  console.error('ERRO TELEGRAM:', error);
});

await initializeStorage();

await bot.launch();

console.log('BELLAMY STORE INICIADO!');

// Recuperar sessão
try {
  const { state } = await getSupabaseAuthState();

  if (state.creds.registered) {
    console.log('Sessão existente encontrada no Supabase.');
    await connectWhatsApp();
  } else {
    console.log('Aguardando pareamento.');
  }

} catch (error) {
  console.error('ERRO RECUPERAR SESSÃO:', error);
}

// ==================================================
// ENCERRAMENTO
// ==================================================

async function shutdown(signal) {
  console.log('Encerrando:', signal);

  intentionalDisconnect = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }

  try {
    sock?.end(new Error(signal));
  } catch {}

  await bot.stop(signal);
  process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
