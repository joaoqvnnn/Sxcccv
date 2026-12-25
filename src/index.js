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
  throw new Error('Baileys sem BufferJSON/initAuthCreds.');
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

// Estado do evento de pareamento
let pairingQrAvailable = false;

// ==================================================
// PRODUTOS
// ==================================================

const products = [
  {
    id: 'produto_steam',
    name: 'STEAM (JOGOS ALEATÓRIOS)',
    price: 4,
    stock: 13,
    description: 'Produto digital de demonstração.'
  },
  {
    id: 'produto_tidal_familia',
    name: 'TIDAL MUSIC (FAMÍLIA)',
    price: 4,
    stock: 3,
    description: 'Assinatura família de demonstração.'
  },
  {
    id: 'produto_tidal_individual',
    name: 'TIDAL MUSIC (INDIVIDUAL)',
    price: 4,
    stock: 6,
    description: 'Assinatura individual de demonstração.'
  },
  {
    id: 'produto_viki_plus',
    name: 'VIKI RAKUTEN (PLUS)',
    price: 4,
    stock: 12,
    description: 'Plano Plus de demonstração.'
  },
  {
    id: 'produto_viki_standard',
    name: 'VIKI RAKUTEN (STANDARD)',
    price: 4,
    stock: 4,
    description: 'Plano Standard de demonstração.'
  },
  {
    id: 'produto_youtube',
    name: 'YOUTUBE PREMIUM (LINK DE CONVITE)',
    price: 8,
    stock: 4,
    description: 'Plano Premium de demonstração.'
  }
];

// ==================================================
// SUPABASE - ARMAZENAMENTO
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
    .upsert(
      {
        key,
        value: jsonValue,
        updated_at: new Date().toISOString()
      },
      { onConflict: 'key' }
    );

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

      await Promise.all(
        ids.map(async id => {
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
        })
      );

      return result;
    },

    set: async data => {
      const jobs = [];

      for (const [type, entries] of Object.entries(data || {})) {
        for (const [id, value] of Object.entries(entries || {})) {
          const key = `auth:key:${type}:${id}`;

          jobs.push(
            value == null
              ? storageDelete(key)
              : storageSet(key, value)
          );
        }
      }

      await Promise.all(jobs);
    }
  };

  return {
    state: {
      creds,
      keys:
        typeof makeCacheableSignalKeyStore === 'function'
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
    'Contatos autorizados carregados:',
    Object.values(contacts).filter(
      c => c.active && c.consent
    ).length
  );
}

// ==================================================
// UTILITÁRIOS
// ==================================================

function isOwner(ctx) {
  return String(ctx.from?.id) === OWNER_ID;
}

function normalize(text = '') {
  return String(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function formatMoney(value) {
  return value.toLocaleString('pt-BR', {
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
// TELEGRAM - MENU ADMIN
// ==================================================

const adminMenu = Markup.inlineKeyboard([
  [Markup.button.callback('📱 Conectar WhatsApp', 'connect')],
  [Markup.button.callback('🔌 Desconectar WhatsApp', 'disconnect')],
  [Markup.button.callback('📊 Status', 'status')],
  [Markup.button.callback('📢 Nova promoção', 'new_broadcast')],
  [Markup.button.callback('👥 Contatos autorizados', 'contacts')]
]);

bot.start(async ctx => {
  if (!isOwner(ctx)) {
    return ctx.reply('⛔ Acesso não autorizado.');
  }

  await ctx.reply(
    '🤖 PAINEL ADMINISTRATIVO\n\n' +
    'BELLAMY STORE\n\nEscolha uma opção:',
    adminMenu
  );
});

// ==================================================
// TELEGRAM - STATUS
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
// WHATSAPP - CONEXÃO
// ==================================================

async function connectWhatsApp() {
  if (sock) return sock;
  if (initializing) return initializing;

  initializing = (async () => {
    const { state, saveCreds } =
      await getSupabaseAuthState();

    const { version } =
      await fetchLatestBaileysVersion();

    console.log('Versão do WhatsApp:', version);

    pairingQrAvailable = false;

    const newSocket = makeWASocket({
      version,
      auth: state,
      logger,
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
        console.error('ERRO SALVAR CREDENCIAIS:', error);
      });
    });

    registerMessageHandler(newSocket);

    newSocket.ev.on('connection.update', async update => {
      const {
        connection,
        lastDisconnect,
        qr
      } = update;

      if (qr) {
        pairingQrAvailable = true;
        console.log('WhatsApp disponibilizou o pareamento.');
      }

      if (connection) {
        connectionState = connection;
        console.log('ESTADO WHATSAPP:', connection);
      }

      if (connection === 'open') {
        pairingQrAvailable = false;

        console.log('WHATSAPP CONECTADO!');

        await bot.telegram.sendMessage(
          OWNER_ID,
          '✅ WhatsApp conectado!\n\nAtendimento e sistema de promoções ativos.'
        ).catch(() => {});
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
        pairingQrAvailable = false;

        if (intentionalDisconnect) return;

        if (statusCode === DisconnectReason.loggedOut) {
          await clearWhatsAppAuth().catch(error => {
            console.error('ERRO LIMPANDO SESSÃO:', error);
          });

          await bot.telegram.sendMessage(
            OWNER_ID,
            '⚠️ A sessão do WhatsApp foi encerrada. Faça um novo pareamento.'
          ).catch(() => {});

          return;
        }

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;

            connectWhatsApp().catch(error => {
              console.error('ERRO DE RECONEXÃO:', error);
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
// PAREAMENTO - AGUARDAR EVENTO
// ==================================================

function waitForPairingReady(socket, timeout = 45000) {
  return new Promise((resolve, reject) => {
    if (socket !== sock) {
      return reject(new Error('Socket não está mais ativo.'));
    }

    if (pairingQrAvailable) {
      return resolve();
    }

    let finished = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.ev.off('connection.update', onUpdate);
    };

    const timer = setTimeout(() => {
      if (finished) return;

      finished = true;
      cleanup();

      reject(
        new Error('Tempo esgotado aguardando o WhatsApp liberar o pareamento.')
      );
    }, timeout);

    const onUpdate = update => {
      if (finished) return;

      if (update.qr) {
        finished = true;
        pairingQrAvailable = true;
        cleanup();
        resolve();
        return;
      }

      if (update.connection === 'open') {
        finished = true;
        cleanup();
        resolve();
        return;
      }

      if (update.connection === 'close') {
        finished = true;
        cleanup();

        reject(
          update.lastDisconnect?.error ||
          new Error('Conexão encerrada antes do pareamento.')
        );
      }
    };

    socket.ev.on('connection.update', onUpdate);
  });
}

// ==================================================
// TELEGRAM - PAREAMENTO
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
    return ctx.reply('✅ WhatsApp já está conectado.');
  }

  if (sock) {
    return ctx.reply(
      '⏳ Já existe uma conexão em andamento. Consulte /status.'
    );
  }

  pairingBusy = true;

  try {
    await ctx.reply('⏳ Inicializando conexão...');

    const currentSocket = await connectWhatsApp();

    if (currentSocket !== sock) {
      throw new Error('Socket encerrado.');
    }

    const { state } = await getSupabaseAuthState();

    if (state.creds.registered) {
      return ctx.reply(
        '⚠️ Já existe uma sessão registrada. Aguarde a reconexão.'
      );
    }

    await ctx.reply(
      '⏳ Aguardando o WhatsApp liberar o pareamento...'
    );

    await waitForPairingReady(currentSocket);

    if (currentSocket !== sock) {
      throw new Error('A conexão foi substituída.');
    }

    if (currentSocket.user) {
      return ctx.reply('✅ WhatsApp já está conectado.');
    }

    const code =
      await currentSocket.requestPairingCode(number);

    const formattedCode =
      code.match(/.{1,4}/g)?.join('-') || code;

    await ctx.reply(
      '🔐 CÓDIGO DE PAREAMENTO\n\n' +
      `${formattedCode}\n\n` +
      '1. Abra o WhatsApp no celular.\n' +
      '2. Entre em Dispositivos conectados.\n' +
      '3. Escolha Conectar dispositivo.\n' +
      '4. Selecione Conectar com número de telefone.\n' +
      '5. Digite o código acima.'
    );

  } catch (error) {
    console.error('ERRO PAREAMENTO:', error);

    await ctx.reply(
      '❌ NÃO FOI POSSÍVEL GERAR O PAREAMENTO\n\n' +
      `${error.message}\n\n` +
      'Aguarde antes de solicitar outro código.'
    );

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
    await ctx.reply(
      'Envie o número com DDI e DDD ou use /conectar 5511999999999.'
    );
  }
});

// ==================================================
// TELEGRAM - DESCONECTAR
// ==================================================

async function disconnectWhatsApp(ctx) {
  if (pairingBusy || initializing || broadcastRunning) {
    return ctx.reply('⏳ Aguarde as operações em andamento.');
  }

  intentionalDisconnect = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }

  reconnectTimer = null;

  const oldSocket = sock;

  sock = null;
  connectionState = 'close';
  pairingQrAvailable = false;

  try {
    if (oldSocket) {
      if (oldSocket.user) {
        await oldSocket.logout();
      } else {
        oldSocket.end(
          new Error('Desconexão solicitada.')
        );
      }
    }

    await clearWhatsAppAuth();

    await ctx.reply(
      '🔌 WhatsApp desconectado e sessão removida do Supabase.'
    );

  } catch (error) {
    console.error('ERRO DESCONECTAR:', error);
    await ctx.reply('Erro ao desconectar: ' + error.message);

  } finally {
    intentionalDisconnect = false;
  }
}

bot.command('desconectar', async ctx => {
  if (isOwner(ctx)) await disconnectWhatsApp(ctx);
});

bot.action('disconnect', async ctx => {
  await ctx.answerCbQuery();

  if (isOwner(ctx)) {
    await disconnectWhatsApp(ctx);
  }
});

// ==================================================
// WHATSAPP - MENU PRINCIPAL
// ==================================================

async function sendText(jid, text) {
  if (!sock?.user) {
    throw new Error('WhatsApp não conectado.');
  }

  return sock.sendMessage(jid, { text });
}

async function sendMainMenu(jid) {
  await sock.sendMessage(jid, {
    replyButtons: {
      header: {
        title: '🤖 BELLAMY STORE'
      },
      body:
        'Olá! Seja bem-vindo à nossa loja!\n\n' +
        'Escolha uma opção:',
      footer: 'Atendimento automático',
      buttons: [
        { id: 'menu_saldo', text: '💸 Adicionar Saldo' },
        { id: 'menu_servicos', text: '🛍️ Assinaturas Premium' },
        { id: 'menu_conta', text: '👤 Minha conta' },
        { id: 'menu_associado', text: '💼 Área do Associado' },
        { id: 'menu_suporte', text: '🆘 Contato do Suporte' }
      ]
    }
  });

  await sendText(
    jid,
    '📢 Para receber nossas promoções, envie PROMO. Para cancelar, envie SAIR.'
  );
}

// ==================================================
// WHATSAPP - CATÁLOGO
// ==================================================

async function sendCatalog(jid) {
  await sock.sendMessage(jid, {
    list: {
      title: '📂 VER SERVIÇOS',
      body: 'Escolha o serviço desejado:',
      footer: 'BELLAMY STORE',
      buttonText: 'Ver serviços',
      sections: [
        {
          title: '🛍️ ASSINATURAS PREMIUM',
          rows: products.map(p => ({
            id: p.id,
            title: p.name,
            description:
              `${formatMoney(p.price)} | Estoque: ${p.stock}`
          }))
        }
      ]
    }
  });

  await sendText(jid, 'Digite MENU para voltar.');
}

async function sendProductDetails(jid, product) {
  await sendText(
    jid,
    `📦 ${product.name}\n\n` +
    `${product.description}\n\n` +
    `💰 Preço: ${formatMoney(product.price)}\n` +
    `📦 Estoque: ${product.stock}\n\n` +
    'Deseja continuar?'
  );

  await sock.sendMessage(jid, {
    replyButtons: {
      body: 'Escolha uma opção:',
      footer: 'BELLAMY STORE',
      buttons: [
        { id: `comprar_${product.id}`, text: '🛒 Comprar' },
        { id: 'menu_servicos', text: '⬅️ Voltar aos serviços' },
        { id: 'menu_principal', text: '🏠 Menu principal' }
      ]
    }
  });
}

async function sendBackMenu(jid) {
  await sock.sendMessage(jid, {
    replyButtons: {
      body: 'Deseja voltar?',
      buttons: [
        { id: 'menu_principal', text: '🏠 Menu principal' }
      ]
    }
  });
}

// ==================================================
// WHATSAPP - AÇÕES
// ==================================================

async function handleAction(jid, action) {
  if (action === 'menu_principal') {
    await sendMainMenu(jid);
    return true;
  }

  if (action === 'menu_saldo') {
    await sendText(
      jid,
      '💸 ADICIONAR SALDO\n\nSistema de recarga em demonstração.'
    );

    await sendBackMenu(jid);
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

    await sendBackMenu(jid);
    return true;
  }

  if (action === 'menu_associado') {
    await sendText(
      jid,
      '💼 ÁREA DO ASSOCIADO\n\nCadastro de associados em demonstração.'
    );

    await sendBackMenu(jid);
    return true;
  }

  if (action === 'menu_suporte') {
    await sendText(
      jid,
      '🆘 CONTATO DO SUPORTE\n\nEntre em contato com nossa equipe de atendimento.'
    );

    await sendBackMenu(jid);
    return true;
  }

  if (action === 'confirmar_demo') {
    await sendText(
      jid,
      '✅ Demonstração confirmada.\nNenhum pagamento ou pedido real foi criado.'
    );

    await sendMainMenu(jid);
    return true;
  }

  if (action.startsWith('comprar_')) {
    const product = getProduct(
      action.replace('comprar_', '')
    );

    if (!product) {
      await sendText(jid, 'Produto não encontrado.');
      return true;
    }

    await sendText(
      jid,
      `🛒 CONFIRMAÇÃO\n\n${product.name}\n` +
      `${formatMoney(product.price)}\n\n` +
      'Esta é uma demonstração, sem cobrança.'
    );

    await sock.sendMessage(jid, {
      replyButtons: {
        body: 'Confirmar demonstração?',
        buttons: [
          { id: 'confirmar_demo', text: '✅ Confirmar' },
          { id: 'menu_servicos', text: '⬅️ Voltar' }
        ]
      }
    });

    return true;
  }

  const product = getProduct(action);

  if (product) {
    await sendProductDetails(jid, product);
    return true;
  }

  if (action.startsWith('promo_interest_')) {
    await sendText(
      jid,
      '❤️ Obrigado pelo interesse!\n\nNossa equipe poderá ajudar com os detalhes desta promoção.'
    );

    return true;
  }

  return false;
}

// ==================================================
// CONTATOS - CONSENTIMENTO
// ==================================================

function getContactJid(message) {
  const key = message.key || {};

  return [
    key.remoteJid,
    key.remoteJidAlt,
    key.participantAlt
  ].find(
    jid =>
      typeof jid === 'string' &&
      jid.endsWith('@s.whatsapp.net')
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
  if (!contacts[jid]) {
    contacts[jid] = {};
  }

  contacts[jid].active = false;
  contacts[jid].consent = false;
  contacts[jid].revokedAt = new Date().toISOString();

  await saveContacts();
}

// ==================================================
// WHATSAPP - RECEBER MENSAGENS
// ==================================================

function extractText(message) {
  const content = message.message || {};

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    ''
  );
}

function registerMessageHandler(socket) {
  socket.ev.on(
    'messages.upsert',
    async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const message of messages) {
        try {
          if (!message.message || message.key.fromMe) {
            continue;
          }

          const jid = getContactJid(message);

          if (!jid || jid.endsWith('@g.us')) {
            continue;
          }

          const text = normalize(extractText(message));

          const interactive =
            typeof baileys.getInteractiveResponse === 'function'
              ? baileys.getInteractiveResponse(message)
              : null;

          const action = interactive?.id || '';

          console.log('MENSAGEM:', jid, text, action);

          if (
            ['sair', 'parar', 'cancelar promo', 'nao quero promo']
              .includes(text)
          ) {
            await unsubscribeContact(jid);

            await sendText(
              jid,
              '✅ Você não receberá mais nossas promoções.\n\nSe mudar de ideia, poderá enviar PROMO novamente.'
            );

            continue;
          }

          if (text === 'promo' || text === 'quero promo') {
            await subscribeContact(jid);

            await sendText(
              jid,
              '✅ CADASTRO CONFIRMADO!\n\nVocê autorizou receber nossas promoções.\n\nPara cancelar quando quiser, envie SAIR.'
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

          if (text === 'conta') {
            await handleAction(jid, 'menu_conta');
            continue;
          }

          if (text === 'suporte') {
            await handleAction(jid, 'menu_suporte');
            continue;
          }

          await sendText(
            jid,
            '🤖 Não entendi sua mensagem.\n\nDigite MENU para abrir as opções.'
          );

        } catch (error) {
          console.error('ERRO MENSAGEM:', error);
        }
      }
    }
  );
}

// ==================================================
// TELEGRAM - CAMPANHAS
// ==================================================

function beginBroadcast(ctx) {
  if (broadcastRunning) {
    return ctx.reply('⏳ Já existe uma campanha em andamento.');
  }

  broadcastDraft = {
    id: randomUUID().slice(0, 8),
    owner: String(ctx.from.id),
    description: '',
    imageCount: 0,
    images: [],
    step: 'description'
  };

  return ctx.reply(
    '📢 NOVA PROMOÇÃO\n\n' +
    'Envie a descrição da campanha.\n\n' +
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

// ==================================================
// TELEGRAM - TEXTO E PAREAMENTO
// ==================================================

bot.on('text', async ctx => {
  if (!isOwner(ctx)) return;

  const text = ctx.message.text.trim();

  if (text.startsWith('/')) return;

  if (broadcastDraft) {
    if (broadcastDraft.step === 'description') {
      if (text.length < 3 || text.length > 1500) {
        return ctx.reply(
          'Descrição deve ter entre 3 e 1500 caracteres.'
        );
      }

      broadcastDraft.description = text;
      broadcastDraft.step = 'count';

      return ctx.reply(
        '🖼️ QUANTAS IMAGENS?\n\nEscolha 3 ou 4 imagens:',
        Markup.inlineKeyboard([
          [
            Markup.button.callback('3 imagens', 'count_3'),
            Markup.button.callback('4 imagens', 'count_4')
          ],
          [
            Markup.button.callback('❌ Cancelar', 'broadcast_cancel')
          ]
        ])
      );
    }

    if (broadcastDraft.step === 'images') {
      return ctx.reply(
        `📸 Envie a imagem ${broadcastDraft.images.length + 1} de ${broadcastDraft.imageCount} como foto no Telegram.`
      );
    }

    return;
  }

  const number = text.replace(/\D/g, '');

  if (number.length >= 10 && number.length <= 15) {
    await pairWhatsApp(ctx, number);
  }
});

// ==================================================
// TELEGRAM - QUANTIDADE DE IMAGENS
// ==================================================

bot.action(/^count_(3|4)$/, async ctx => {
  await ctx.answerCbQuery();

  if (!isOwner(ctx) || !broadcastDraft) return;

  broadcastDraft.imageCount = Number(ctx.match[1]);
  broadcastDraft.step = 'images';

  await ctx.reply(
    `📸 ENVIO DE IMAGENS\n\nVocê escolheu ${broadcastDraft.imageCount} imagens.\n\nEnvie as fotos, uma por vez.`
  );
});

// ==================================================
// TELEGRAM - RECEBER IMAGENS
// ==================================================

bot.on('photo', async ctx => {
  if (!isOwner(ctx)) return;

  if (!broadcastDraft || broadcastDraft.step !== 'images') {
    return ctx.reply(
      'Use /broadcast para iniciar uma campanha primeiro.'
    );
  }

  const draft = broadcastDraft;

  if (draft.images.length >= draft.imageCount) {
    return ctx.reply('Você já enviou todas as imagens.');
  }

  try {
    const photo = ctx.message.photo.at(-1);

    const fileLink =
      await ctx.telegram.getFileLink(photo.file_id);

    const response = await fetch(fileLink.href);

    if (!response.ok) {
      throw new Error('Não foi possível baixar a imagem do Telegram.');
    }

    const buffer = Buffer.from(
      await response.arrayBuffer()
    );

    if (buffer.length > 5 * 1024 * 1024) {
      return ctx.reply('❌ Imagem muito grande. Limite de 5 MB.');
    }

    const folder = path.join(CAMPAIGNS_DIR, draft.id);

    await fs.mkdir(folder, { recursive: true });

    const imagePath = path.join(
      folder,
      `${draft.images.length + 1}.jpg`
    );

    await fs.writeFile(imagePath, buffer);

    draft.images.push({
      path: imagePath,
      caption: ctx.message.caption || `Oferta ${draft.images.length + 1}`
    });

    const remaining =
      draft.imageCount - draft.images.length;

    if (remaining > 0) {
      return ctx.reply(
        `✅ Imagem ${draft.images.length}/${draft.imageCount} recebida.\n\nFaltam ${remaining} imagens.`
      );
    }

    draft.step = 'preview';

    await ctx.reply(
      '✅ TODAS AS IMAGENS RECEBIDAS!\n\nMontando prévia da campanha...'
    );

    const media = draft.images.map((image, index) => ({
      type: 'photo',
      media: { source: image.path },
      ...(index === 0
        ? {
            caption:
              `📢 PRÉVIA DA PROMOÇÃO\n\n${draft.description}`
          }
        : {})
    }));

    await ctx.telegram.sendMediaGroup(
      ctx.chat.id,
      media
    );

    await ctx.reply(
      '📢 REVISÃO DA CAMPANHA\n\n' +
      `Descrição:\n${draft.description}\n\n` +
      `Imagens: ${draft.images.length}\n` +
      `Destinatários autorizados: ${getAuthorizedContacts().length}\n\nDeseja enviar esta promoção?`,
      Markup.inlineKeyboard([
        [
          Markup.button.callback('🚀 CONFIRMAR ENVIO', 'broadcast_confirm')
        ],
        [
          Markup.button.callback('❌ CANCELAR', 'broadcast_cancel')
        ]
      ])
    );

  } catch (error) {
    console.error('ERRO IMAGEM:', error);

    await ctx.reply(
      `Erro ao receber imagem: ${error.message}`
    );
  }
});

// ==================================================
// TELEGRAM - CANCELAR CAMPANHA
// ==================================================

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

// ==================================================
// WHATSAPP - CARROSSEL
// ==================================================

async function sendCarousel(jid, campaign) {
  const cards = campaign.images.map((image, index) => ({
    header: {
      image: {
        url: image.path
      }
    },

    body:
      `${image.caption}\n\n` +
      `Oferta ${index + 1} de ${campaign.images.length}`,

    buttons: [
      {
        type: 'quick_reply',
        id: `promo_interest_${campaign.id}_${index + 1}`,
        text: '❤️ Tenho interesse'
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
// CAMPANHAS - EXECUÇÃO
// ==================================================

async function executeBroadcast(ctx) {
  if (broadcastRunning) {
    return ctx.reply('Já existe uma campanha em andamento.');
  }

  if (!sock?.user) {
    return ctx.reply('❌ Conecte o WhatsApp antes de divulgar.');
  }

  if (!broadcastDraft || broadcastDraft.step !== 'preview') {
    return ctx.reply('Não existe campanha pronta para envio.');
  }

  const campaign = broadcastDraft;
  const recipients = getAuthorizedContacts();

  if (!recipients.length) {
    return ctx.reply('⚠️ Não há contatos com autorização registrada.');
  }

  broadcastRunning = true;
  stopBroadcastRequested = false;
  broadcastDraft = null;

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  await ctx.reply(
    '🚀 CAMPANHA INICIADA\n\n' +
    `Destinatários: ${recipients.length}\n` +
    `Imagens: ${campaign.images.length}\n\n` +
    'Envio individual, somente para contatos autorizados.'
  );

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
        await sendCarousel(contact.jid, campaign);
        sent++;

      } catch (error) {
        failed++;

        console.error(
          'FALHA NA CAMPANHA:',
          contact.jid,
          error.message
        );
      }

      await wait(3500);

      const processed = sent + failed + skipped;

      if (processed % 10 === 0 || processed === recipients.length) {
        await ctx.telegram.sendMessage(
          ctx.chat.id,
          `📊 PROGRESSO\n\nProcessados: ${processed}/${recipients.length}\nEnviados: ${sent}\nFalhas: ${failed}\nIgnorados: ${skipped}`
        );
      }
    }

  } catch (error) {
    console.error('ERRO GERAL BROADCAST:', error);

    await ctx.reply(
      `⚠️ Campanha interrompida: ${error.message}`
    );

  } finally {
    broadcastRunning = false;
    stopBroadcastRequested = false;

    const stopped =
      sent + failed + skipped < recipients.length;

    await ctx.reply(
      '📢 RELATÓRIO FINAL\n\n' +
      `Total de destinatários: ${recipients.length}\n` +
      `✅ Enviados: ${sent}\n` +
      `❌ Falhas: ${failed}\n` +
      `⏭️ Ignorados: ${skipped}\n` +
      `📌 Situação: ${stopped ? 'Interrompida' : 'Finalizada'}`,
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

  if (isOwner(ctx)) {
    await executeBroadcast(ctx);
  }
});

// ==================================================
// CAMPANHAS - PARAR
// ==================================================

bot.command('pararbroadcast', async ctx => {
  if (!isOwner(ctx)) return;

  if (!broadcastRunning) {
    return ctx.reply('Não existe campanha em andamento.');
  }

  stopBroadcastRequested = true;

  await ctx.reply(
    '⏸️ Solicitação de parada recebida.\n' +
    'O envio será interrompido antes do próximo destinatário.'
  );
});

// ==================================================
// CONTATOS - AUTORIZAR
// ==================================================

bot.command('autorizar', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text
    .split(/\s+/)
    .slice(1)
    .join('')
    .replace(/\D/g, '');

  if (!/^\d{10,15}$/.test(number)) {
    return ctx.reply(
      'Formato correto:\n\n' +
      '/autorizar 5511999999999\n\n' +
      'Use somente para clientes que já autorizaram receber promoções.'
    );
  }

  contacts[`${number}@s.whatsapp.net`] = {
    active: true,
    consent: true,
    source: 'admin_recorded_consent',
    consentAt: new Date().toISOString()
  };

  await saveContacts();

  await ctx.reply(
    `✅ CONTATO AUTORIZADO\n\nNúmero: ${number}\nOrigem: cadastro administrativo\nConsentimento registrado.`
  );
});

// ==================================================
// CONTATOS - REVOGAR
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

  await unsubscribeContact(
    `${number}@s.whatsapp.net`
  );

  await ctx.reply(
    `✅ Autorização removida para ${number}.`
  );
});

// ==================================================
// CONTATOS - LISTAR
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

  if (isOwner(ctx)) {
    await showContacts(ctx);
  }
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

// Recuperar sessão salva no Supabase.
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
  console.log(`Encerrando processo: ${signal}`);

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
