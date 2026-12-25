
import 'dotenv/config';
import express from 'express';
import pino from 'pino';
import fs from 'node:fs/promises';
import { Telegraf, Markup } from 'telegraf';
import * as baileys from '@whiskeysockets/baileys';

// ==========================================
// BAILEYS
// ==========================================

const makeWASocket =
  baileys.default?.default ||
  baileys.default ||
  baileys.makeWASocket;

const {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  getInteractiveResponse
} = baileys;

if (typeof makeWASocket !== 'function') {
  throw new Error('Baileys: makeWASocket não encontrado.');
}

// ==========================================
// CONFIGURAÇÕES
// ==========================================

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
let initializing = null;
let pairingBusy = false;
let intentionalDisconnect = false;
let reconnectTimer = null;
let connectionState = 'close';

// ==========================================
// PRODUTOS DE DEMONSTRAÇÃO
// ==========================================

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

// ==========================================
// SERVIDOR RENDER
// ==========================================

app.get('/', (_, res) => {
  res.send('BELLAMY STORE - WhatsApp online!');
});

app.get('/health', (_, res) => {
  res.json({
    status: 'online',
    whatsapp: Boolean(sock?.user),
    connection: connectionState
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('Servidor iniciado na porta:', PORT);
});

// ==========================================
// FUNÇÕES AUXILIARES
// ==========================================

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

function getProduct(id) {
  return products.find(product => product.id === id);
}

// ==========================================
// ENVIO DE MENSAGENS
// ==========================================

async function sendText(jid, text) {
  if (!sock || !sock.user) {
    throw new Error('WhatsApp não conectado.');
  }

  return sock.sendMessage(jid, { text });
}

// ==========================================
// MENU PRINCIPAL
// ==========================================

async function sendMainMenu(jid) {
  await sock.sendMessage(jid, {
    replyButtons: {
      header: {
        title: '🤖 BELLAMY STORE'
      },
      body:
        'Olá! Seja bem-vindo à nossa loja!\n\n' +
        'Escolha uma opção abaixo:',
      footer: 'Atendimento automático',
      buttons: [
        {
          id: 'menu_saldo',
          text: '💸 Adicionar Saldo'
        },
        {
          id: 'menu_servicos',
          text: '🛍️ Assinaturas Premium'
        },
        {
          id: 'menu_conta',
          text: '👤 Minha conta'
        },
        {
          id: 'menu_associado',
          text: '💼 Área do Associado'
        },
        {
          id: 'menu_suporte',
          text: '🆘 Contato do Suporte'
        }
      ]
    }
  });
}

// ==========================================
// LISTA INTERATIVA DE SERVIÇOS
// ==========================================

async function sendCatalog(jid) {
  await sock.sendMessage(jid, {
    list: {
      title: '📂 VER SERVIÇOS',
      body:
        'Escolha o serviço desejado.\n\n' +
        'Confira o preço e o estoque disponível.',
      footer: 'BELLAMY STORE',
      buttonText: 'Ver serviços',
      sections: [
        {
          title: '🛍️ ASSINATURAS PREMIUM',
          rows: products.map(product => ({
            id: product.id,
            title: product.name,
            description:
              `${formatMoney(product.price)} | Estoque: ${product.stock}`
          }))
        }
      ]
    }
  });

  await sendText(jid, '🏠 Para voltar, digite MENU.');
}

// ==========================================
// DETALHES DO PRODUTO
// ==========================================

async function sendProductDetails(jid, product) {
  await sock.sendMessage(jid, {
    text:
      `📦 ${product.name}\n\n` +
      `📝 Descrição: ${product.description}\n\n` +
      `💰 Preço: ${formatMoney(product.price)}\n` +
      `📦 Estoque: ${product.stock}\n\n` +
      'Deseja continuar com a compra?',
  });

  await sock.sendMessage(jid, {
    replyButtons: {
      body: 'Escolha uma opção:',
      footer: 'BELLAMY STORE',
      buttons: [
        {
          id: `comprar_${product.id}`,
          text: '🛒 Comprar'
        },
        {
          id: 'menu_servicos',
          text: '⬅️ Voltar aos serviços'
        },
        {
          id: 'menu_principal',
          text: '🏠 Menu principal'
        }
      ]
    }
  });
}

// ==========================================
// CONFIRMAR COMPRA
// ==========================================

async function confirmPurchase(jid, product) {
  if (product.stock <= 0) {
    return sendText(
      jid,
      '❌ Este produto está sem estoque.'
    );
  }

  await sock.sendMessage(jid, {
    text:
      '🛒 CONFIRMAÇÃO DE PEDIDO\n\n' +
      `Produto: ${product.name}\n` +
      `Valor: ${formatMoney(product.price)}\n\n` +
      'Esta é uma demonstração. Nenhuma cobrança ' +
      'ou entrega será realizada.'
  });

  await sock.sendMessage(jid, {
    replyButtons: {
      body: 'Como deseja continuar?',
      buttons: [
        {
          id: 'confirmar_demo',
          text: '✅ Confirmar demonstração'
        },
        {
          id: 'menu_servicos',
          text: '⬅️ Voltar'
        }
      ]
    }
  });
}

// ==========================================
// ADICIONAR SALDO
// ==========================================

async function sendBalance(jid) {
  await sock.sendMessage(jid, {
    text:
      '💸 ADICIONAR SALDO\n\n' +
      'O sistema de recarga está em modo de teste.\n\n' +
      'Nenhum pagamento será solicitado nesta versão.'
  });

  await sendBackMenu(jid);
}

// ==========================================
// MINHA CONTA
// ==========================================

async function sendAccount(jid) {
  await sock.sendMessage(jid, {
    text:
      '👤 MINHA CONTA\n\n' +
      `📱 WhatsApp: ${jid.split('@')[0]}\n` +
      '💰 Saldo: R$ 0,00\n' +
      '📦 Pedidos: 0\n' +
      '⭐ Categoria: Cliente\n\n' +
      'Informações demonstrativas.'
  });

  await sendBackMenu(jid);
}

// ==========================================
// ÁREA DO ASSOCIADO
// ==========================================

async function sendAffiliate(jid) {
  await sock.sendMessage(jid, {
    text:
      '💼 ÁREA DO ASSOCIADO\n\n' +
      'Bem-vindo à área de associados!\n\n' +
      'O cadastro de associados ainda não está ativo ' +
      'nesta versão de demonstração.'
  });

  await sendBackMenu(jid);
}

// ==========================================
// SUPORTE
// ==========================================

async function sendSupport(jid) {
  await sock.sendMessage(jid, {
    text:
      '🆘 CONTATO DO SUPORTE\n\n' +
      'Nossa equipe de atendimento poderá ajudar.\n\n' +
      'O número de suporte será configurado posteriormente.'
  });

  await sendBackMenu(jid);
}

// ==========================================
// BOTÃO VOLTAR
// ==========================================

async function sendBackMenu(jid) {
  await sock.sendMessage(jid, {
    replyButtons: {
      body: 'Deseja voltar ao menu principal?',
      buttons: [
        {
          id: 'menu_principal',
          text: '🏠 Menu principal'
        }
      ]
    }
  });
}

// ==========================================
// PROCESSAR ESCOLHAS
// ==========================================

async function handleAction(jid, action) {
  console.log('AÇÃO RECEBIDA:', action);

  if (action === 'menu_principal') {
    return sendMainMenu(jid);
  }

  if (action === 'menu_saldo') {
    return sendBalance(jid);
  }

  if (action === 'menu_servicos') {
    return sendCatalog(jid);
  }

  if (action === 'menu_conta') {
    return sendAccount(jid);
  }

  if (action === 'menu_associado') {
    return sendAffiliate(jid);
  }

  if (action === 'menu_suporte') {
    return sendSupport(jid);
  }

  if (action === 'confirmar_demo') {
    await sendText(
      jid,
      '✅ Demonstração confirmada!\n\n' +
      'Nenhum pagamento ou pedido real foi criado.'
    );

    return sendMainMenu(jid);
  }

  if (action.startsWith('comprar_')) {
    const productId = action.replace('comprar_', '');
    const product = getProduct(productId);

    if (!product) {
      return sendText(jid, '❌ Produto não encontrado.');
    }

    return confirmPurchase(jid, product);
  }

  const product = getProduct(action);

  if (product) {
    return sendProductDetails(jid, product);
  }

  return false;
}

// ==========================================
// EXTRAIR TEXTO RECEBIDO
// ==========================================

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

// ==========================================
// RECEBER MENSAGENS DO WHATSAPP
// ==========================================

function registerMessageHandler(socket) {
  socket.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const message of messages) {
      try {
        if (!message.message) continue;
        if (message.key.fromMe) continue;

        const jid = message.key.remoteJid;

        if (!jid) continue;

        // Não responder grupos ou status.
        if (
          jid.endsWith('@g.us') ||
          jid === 'status@broadcast'
        ) {
          continue;
        }

        // Ler respostas de botões e listas.
        let response = null;

        if (typeof getInteractiveResponse === 'function') {
          response = getInteractiveResponse(message);
        }

        const text = extractText(message);
        const receivedText = normalize(text);

        const action =
          response?.id ||
          response?.params?.id ||
          '';

        console.log('MENSAGEM RECEBIDA:', {
          jid,
          text: text || null,
          action: action || null
        });

        // Resposta de botão ou item de lista.
        if (action) {
          const handled = await handleAction(jid, action);

          if (handled !== false) continue;
        }

        // Comandos escritos.
        if (
          receivedText === 'oi' ||
          receivedText === 'ola' ||
          receivedText === 'menu' ||
          receivedText === '/start' ||
          receivedText === 'bom dia' ||
          receivedText === 'boa tarde' ||
          receivedText === 'boa noite'
        ) {
          await sendMainMenu(jid);
          continue;
        }

        if (
          receivedText === 'servicos' ||
          receivedText === 'assinaturas' ||
          receivedText === 'catalogo'
        ) {
          await sendCatalog(jid);
          continue;
        }

        if (receivedText === 'saldo') {
          await sendBalance(jid);
          continue;
        }

        if (receivedText === 'conta') {
          await sendAccount(jid);
          continue;
        }

        if (receivedText === 'suporte') {
          await sendSupport(jid);
          continue;
        }

        // Mensagem não reconhecida.
        await sendText(
          jid,
          '🤖 Não entendi sua mensagem.\n\n' +
          'Digite MENU para ver nossas opções.'
        );

      } catch (error) {
        console.error(
          'ERRO AO PROCESSAR MENSAGEM:',
          error?.stack || error
        );
      }
    }
  });
}

// ==========================================
// CONEXÃO WHATSAPP
// ==========================================

async function connectWhatsApp() {
  if (sock) return sock;
  if (initializing) return initializing;

  initializing = (async () => {
    await fs.mkdir(SESSION_DIR, {
      recursive: true
    });

    const { state, saveCreds } =
      await useMultiFileAuthState(SESSION_DIR);

    const { version } =
      await fetchLatestBaileysVersion();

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
      syncFullHistory: false
    });

    sock = newSocket;
    connectionState = 'connecting';

    newSocket.ev.on('creds.update', saveCreds);

    // Registrar recebimento de mensagens.
    registerMessageHandler(newSocket);

    newSocket.ev.on('connection.update', async update => {
      const { connection, lastDisconnect } = update;

      if (connection) {
        connectionState = connection;
      }

      console.log('ESTADO WHATSAPP:', connection);

      if (connection === 'open') {
        console.log('WHATSAPP CONECTADO!');

        try {
          await bot.telegram.sendMessage(
            OWNER_ID,
            '✅ WhatsApp conectado e atendimento ativado!'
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

        if (statusCode === DisconnectReason.loggedOut) {
          console.error('Sessão encerrada pelo WhatsApp.');

          await bot.telegram.sendMessage(
            OWNER_ID,
            '⚠️ WhatsApp desconectado. É necessário verificar a sessão.'
          ).catch(() => {});

          return;
        }

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;

            connectWhatsApp().catch(err => {
              console.error('ERRO RECONEXÃO:', err);
            });
          }, 2000);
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

// ==========================================
// PAREAMENTO
// ==========================================

async function pairWhatsApp(ctx, number) {
  if (pairingBusy) {
    return ctx.reply('⏳ Pareamento em andamento.');
  }

  if (!/^\d{10,15}$/.test(number)) {
    return ctx.reply('❌ Número internacional inválido.');
  }

  if (sock?.user) {
    return ctx.reply('✅ WhatsApp já conectado.');
  }

  if (sock) {
    return ctx.reply(
      '⏳ Já existe uma conexão em andamento. Consulte /status.'
    );
  }

  pairingBusy = true;

  try {
    await ctx.reply('⏳ Inicializando WhatsApp...');

    const currentSocket = await connectWhatsApp();

    await new Promise(resolve => setTimeout(resolve, 2500));

    if (currentSocket !== sock) {
      throw new Error('Socket encerrado.');
    }

    if (currentSocket.user) {
      return ctx.reply('✅ WhatsApp já conectado.');
    }

    const code =
      await currentSocket.requestPairingCode(number);

    await ctx.reply(
      '🔐 CÓDIGO DE PAREAMENTO\n\n' +
      `${code}\n\n` +
      'Abra Dispositivos conectados no WhatsApp e escolha ' +
      'Conectar com número de telefone.'
    );

  } catch (error) {
    console.error('ERRO PAREAMENTO:', error);

    await ctx.reply(
      '❌ Não foi possível solicitar o código.\n' +
      `${error.message}`
    );

  } finally {
    pairingBusy = false;
  }
}

// ==========================================
// PAINEL TELEGRAM
// ==========================================

function isOwner(ctx) {
  return String(ctx.from?.id) === OWNER_ID;
}

const telegramMenu = Markup.inlineKeyboard([
  [Markup.button.callback('📱 Conectar WhatsApp', 'connect')],
  [Markup.button.callback('🔌 Desconectar WhatsApp', 'disconnect')],
  [Markup.button.callback('📊 Status', 'status')]
]);

bot.start(async ctx => {
  if (!isOwner(ctx)) {
    return ctx.reply('Acesso não autorizado.');
  }

  await ctx.reply(
    '🤖 PAINEL DE CONTROLE\n\nEscolha uma opção:',
    telegramMenu
  );
});

bot.command('conectar', async ctx => {
  if (!isOwner(ctx)) return;

  const number = ctx.message.text
    .split(/\s+/)
    .slice(1)
    .join('')
    .replace(/\D/g, '');

  if (!number) {
    return ctx.reply(
      'Envie o número:\n/conectar 5511999999999'
    );
  }

  await pairWhatsApp(ctx, number);
});

bot.action('connect', async ctx => {
  await ctx.answerCbQuery();
  if (!isOwner(ctx)) return;

  await ctx.reply(
    'Envie seu número com DDI e DDD.'
  );
});

bot.command('status', async ctx => {
  if (!isOwner(ctx)) return;

  await ctx.reply(
    sock?.user
      ? '✅ WhatsApp conectado.'
      : `⚪ WhatsApp desconectado: ${connectionState}`
  );
});

bot.action('status', async ctx => {
  await ctx.answerCbQuery();
  if (!isOwner(ctx)) return;

  await ctx.reply(
    sock?.user
      ? '✅ WhatsApp conectado.'
      : `⚪ WhatsApp: ${connectionState}`
  );
});

// ==========================================
// RECEBER NÚMERO NO TELEGRAM
// ==========================================

bot.on('text', async ctx => {
  if (!isOwner(ctx)) return;

  const text = ctx.message.text.trim();

  if (text.startsWith('/')) return;

  const number = text.replace(/\D/g, '');

  if (number.length >= 10 && number.length <= 15) {
    await pairWhatsApp(ctx, number);
  }
});

// ==========================================
// DESCONECTAR
// ==========================================

async function disconnectWhatsApp(ctx) {
  if (pairingBusy || initializing) {
    return ctx.reply('⏳ Aguarde a operação atual.');
  }

  intentionalDisconnect = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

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

    await fs.rm(SESSION_DIR, {
      recursive: true,
      force: true
    });

    await ctx.reply('🔌 WhatsApp desconectado.');

  } catch (error) {
    console.error('ERRO DESCONECTAR:', error);
    await ctx.reply('Erro ao desconectar.');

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

// ==========================================
// ERROS
// ==========================================

bot.catch(error => {
  console.error('ERRO TELEGRAM:', error);
});

// ==========================================
// INICIALIZAÇÃO
// ==========================================

await bot.launch();

console.log('TELEGRAM BOT INICIADO!');

// Recuperar sessão salva.
try {
  const { state } =
    await useMultiFileAuthState(SESSION_DIR);

  if (state.creds.registered) {
    console.log('Sessão existente encontrada. Reconectando...');
    await connectWhatsApp();
  } else {
    console.log('Aguardando pareamento pelo Telegram.');
  }
} catch (error) {
  console.error('ERRO AO RECUPERAR SESSÃO:', error);
}

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
