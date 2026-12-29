const fs = require('fs');
const path = require('path');

let pool = null;
const DB_FILE = process.env.DB_FILE || 'database.json';
const hasPostgres = !!process.env.DATABASE_URL;

// Estrutura padrão (espelha as 16 tabelas da especificação)
function defaultState() {
    return {
        settings: {
            storeName: 'DOGUINHA STORE',
            telegramLink: 'https://t.me/aurora_digital_bot',
            supportLink: 'https://t.me/aurora_digital_bot',
            maintenance: false,
            welcomeChannel: '',
            groupJid: '',
            channelJid: '',
            groupLink: 'https://chat.whatsapp.com/SEU_GRUPO',
            channelLink: 'https://whatsapp.com/channel/SEU_CANAL',
            pixToken: '',
            pixPayerEmail: 'cliente@email.com',
            pixMin: 5,
            pixMax: 500,
            pixExpireMinutes: 30,
            pixReminderEnabled: false,
            pixReminderMinutes: 10,
            bonusPercent: 0,
            referralEnabled: true,
            referralPercent: 10,
            bonusTimeoutSeconds: 80,
            antFloodLimit: 8,
            antFloodWindowSec: 10,
            antFloodBlockMin: 10,
            botWhatsAppNumber: '',
            botTelegramUser: '@aurora_digital_bot',
            notifyGroupJid: '',
            notifyChannelJid: '',
            logChannelId: ''
        },
        messages: {
            lock: '🔒 *ACESSO RESTRITO*\n\nPara utilizar nossos serviços, é obrigatório participar dos nossos canais e grupos oficiais.\n\nEntre nos destinos abaixo e depois confirme sua participação.\n\n💜 A liberação será automática após a verificação.',
            lockFooter: '🔐 Verificação automática de acesso',
            unlocked: '✅ *ACESSO REALIZADO COM SUCESSO!*\n\nSua participação foi confirmada.\n\n🎉 Agora você já pode utilizar nossos serviços!',
            welcome: '🎉 *BEM-VINDO(A) À {store}!*\n━━━━━━━━━━━━━━━━━━━━\n👤 *NÚMERO:* {number}\n💰 *SALDO:* R$ {balance}\n━━━━━━━━━━━━━━━━━━━━\n\n🚀 *STREAMINGS COM PREÇO DE REVENDA!*\n\nTenha acesso a contas de diversos serviços com preços especiais para uso próprio ou revenda. 💰\n\n⚠️ Reembolso somente em saldo no bot.',
            pixMenu: '💸 *MENU DE OPÇÕES DE PIX* 💸\n\nEscolha um dos valores disponíveis para recarregar sua conta ou selecione "Digite outro valor" para inserir um valor personalizado.',
            pixCustomAsk: '💰 *ADICIONAR SALDO*\n\nQual valor deseja recarregar?\n\nInforme um valor entre R$ {min} e R$ {max}.\n\nDigite o valor desejado abaixo.\n\n⏳ Aguardando sua resposta...',
            pixCancel: '❌ *RECARGA CANCELADA!*\n\nSua solicitação de adição de saldo foi cancelada com sucesso.\n\nNenhuma cobrança foi gerada e nenhum valor foi descontado.',
            pixGenerating: '⏳ *Gerando pagamento, aguarde...*',
            pixDetails: '💰 *ADICIONAR SALDO COM PIX AUTOMÁTICO* 💠\n\n⚠️ Você está prestes a adicionar saldo ao bot!\n\nEscaneie o QR Code acima ou utilize o código PIX enviado abaixo.\n\nO PIX expira em {expire} minutos.\n\nO saldo será creditado automaticamente após a confirmação do pagamento.\n\n⚠️ *ADICIONE APENAS O QUE FOR USAR!*\nNão realizamos reembolsos.\n\n━━━━━━━━❪❃❫━━━━━━━━\n🆔 *ID da Compra:* {txid}\n💰 *Valor:* R$ {amount}\n📅 *Vencimento:* {expiry}\n━━━━━━━━❪❃❫━━━━━━━━\n\n🔑 *O código PIX foi enviado abaixo para facilitar o pagamento!*',
            pixPending: '⚠️ *PAGAMENTO PENDENTE!*\n\nDesculpe, você já possui um pagamento em aberto.\nPague a cobrança anterior ou aguarde o vencimento para gerar um novo pagamento.\n\n🆔 *ID:* {txid}\n💰 *Valor:* R$ {amount}',
            pixApproved: '✅ *Pagamento aprovado com sucesso!*\n\n💰 Valor adicionado: R$ {amount}\n💳 Novo saldo: R$ {balance}\n\nObrigado pela preferência! 💜',
            insufficientBalance: '❌ *SALDO INSUFICIENTE!*\n\nSeu saldo atual não é suficiente para concluir esta compra.\n\n💳 Saldo atual: R$ {balance}\n💸 Valor do produto: R$ {price}',
            productDetails: '🛍️ *SERVIÇO:* {product} 🛍️\n\n├💸┤ *VALOR:* R$ {price}\n├💰┤ *SEU SALDO:* R$ {balance}\n└📦┘ *ESTOQUE:* {stock}',
            purchaseConfirm: '🛍️ *CONFIRMAÇÃO DO PEDIDO*\n\n📦 Produto: {product}\n💰 Valor: R$ {price}\n👛 Seu saldo: R$ {balance}\n\n━━━━━━━━━━━━━━━━━━\nDeseja confirmar a compra?\n\nAo confirmar, o valor será descontado automaticamente da sua carteira.',
            purchaseCancel: '❌ *OPERAÇÃO CANCELADA!*\n\nSua compra foi cancelada com sucesso.\nNenhum valor foi descontado da sua carteira.\n\n💰 Seu saldo permanece: R$ {balance}',
            purchaseSuccess: '🎉 *COMPRA REALIZADA COM SUCESSO!*\n\n📦 Produto: {product}\n💰 Valor pago: R$ {price}\n👛 Saldo restante: R$ {balance}\n\n━━━━━━━━━━━━━━━━━━\n✅ Seu produto está sendo processado para entrega.\n\nObrigado por comprar na {store}! 🐶',
            credentials: '🔐 *CREDENCIAIS DO PRODUTO*\n\n📦 Produto: {product}\n\n📧 E-mail: {email}\n🔑 Senha: {pass}\n\n⚠️ Mantenha seus dados de acesso em segurança.',
            supportText: '🆘 *CENTRAL DE ATENDIMENTO*\n\nPrecisa de ajuda? Nossa equipe está disponível para atender você.\n\nClique no botão abaixo para falar diretamente com o suporte.',
            floodBlock: '🚫 *ACESSO TEMPORARIAMENTE BLOQUEADO*\n\nIdentificamos um excesso de solicitações na sua conta.\nPor segurança, seu acesso foi temporariamente limitado.\n\n⏳ Tente novamente em: {time}\n\nO acesso será liberado automaticamente.',
            account: '📋 *SUA CONTA*\n━━━━━━━━━━━━━━\n👤 Nome: {name}\n🆔 Telegram ID: {tgid}\n📱 Número: {number}\n\n📢 Indicador: {ref}\n🏷 Cargo: {role}\n💰 Saldo: R$ {balance}\n💎 Bônus: R$ {bonus}',
            associate: '🤝 *ÁREA DE ASSOCIADOS*\n\n🔗 Seu link exclusivo:\n{link}\n\n💰 Comissões disponíveis: R$ {commission}\n\nCompartilhe seu link e acumule comissões através das compras realizadas pelos seus indicados!',
            convertConfirm: '💰 *CONVERSÃO DE COMISSÕES*\n\nDeseja converter suas comissões disponíveis em saldo na sua carteira?\n\n💵 Valor disponível: R$ {commission}\n\n⚠️ Ao confirmar, o valor será transferido automaticamente para sua carteira.',
            convertSuccess: '🎉 *SALDO CONVERTIDO COM SUCESSO!*\n\n💰 Valor convertido: R$ {amount}\n👛 Saldo anterior: R$ {before}\n💳 Saldo atual: R$ {after}\n\n✅ O valor já está disponível para utilização!',
            convertCancel: '❌ *CONVERSÃO CANCELADA!*\n\n💰 Nenhuma comissão foi resgatada ou convertida em saldo.\n💵 Comissões continuam disponíveis: R$ {commission}'
        },
        buttons: {
            lock: [
                { id: 'lock_channel', text: '📢 Entrar no Canal', type: 'url', value: 'CHANNEL_LINK' },
                { id: 'lock_group', text: '👥 Entrar no Grupo', type: 'url', value: 'GROUP_LINK' },
                { id: 'lock_verify', text: '✅ Verificar Participação', type: 'reply', value: 'verify_join' }
            ],
            main: [
                { id: 'main_pix', text: '💸 Adicionar Saldo', type: 'reply', value: 'btn_add_balance' },
                { id: 'main_catalog', text: '💎 Assinaturas Premium', type: 'reply', value: 'btn_catalog' },
                { id: 'main_account', text: '👤 Minha Conta', type: 'reply', value: 'btn_account' },
                { id: 'main_associate', text: '💼 Área de Associado', type: 'reply', value: 'btn_associate' },
                { id: 'main_support', text: '🆘 Contato do Suporte', type: 'reply', value: 'btn_support' }
            ]
        },
        admins: [],
        users: {},
        products: [],
        inventory: [],
        purchases: [],
        payments: [],
        transactions: [],
        audit_logs: [],
        rate_limits: {},
        campaigns: [],
        deep_links: []
    };
}

let state = defaultState();

function loadLocal() {
    if (fs.existsSync(DB_FILE)) {
        try {
            const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
            state = {
                ...defaultState(),
                ...raw,
                settings: { ...defaultState().settings, ...(raw.settings || {}) },
                messages: { ...defaultState().messages, ...(raw.messages || {}) },
                buttons: { ...defaultState().buttons, ...(raw.buttons || {}) }
            };
        } catch (e) {
            console.error('[DB] Erro ao ler JSON:', e.message);
        }
    }
}

function saveLocal() {
    try {
        fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2));
    } catch (e) {
        console.error('[DB] Erro ao salvar JSON:', e.message);
    }
}

// Cria as 16 tabelas no PostgreSQL se DATABASE_URL existir
async function initPostgres() {
    if (!hasPostgres) return;
    const { Pool } = require('pg');
    pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false }
    });

    const queries = [
        `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT, number TEXT, telegram_id TEXT, balance NUMERIC DEFAULT 0, bonus NUMERIC DEFAULT 0, banned BOOLEAN DEFAULT FALSE, referrer TEXT, created_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, name TEXT, description TEXT, price NUMERIC, category TEXT, image_url TEXT, activation_link TEXT, active BOOLEAN DEFAULT TRUE, created_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS inventory (id TEXT PRIMARY KEY, product_id TEXT, email TEXT, password TEXT, sold BOOLEAN DEFAULT FALSE, buyer_id TEXT, sold_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS purchases (id TEXT PRIMARY KEY, user_id TEXT, product_id TEXT, product_name TEXT, price NUMERIC, inventory_id TEXT, created_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, user_id TEXT, amount NUMERIC, status TEXT, qr_code TEXT, expires_at BIGINT, created_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS referrals (id TEXT PRIMARY KEY, referrer_id TEXT, referred_id TEXT, created_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS commissions (id TEXT PRIMARY KEY, user_id TEXT, amount NUMERIC, source_purchase_id TEXT, converted BOOLEAN DEFAULT FALSE, created_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS transactions (id TEXT PRIMARY KEY, user_id TEXT, type TEXT, amount NUMERIC, description TEXT, created_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS admins (telegram_id TEXT PRIMARY KEY, role TEXT DEFAULT 'admin', created_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);`,
        `CREATE TABLE IF NOT EXISTS messages (key TEXT PRIMARY KEY, value TEXT);`,
        `CREATE TABLE IF NOT EXISTS buttons (section TEXT, id TEXT, text TEXT, type TEXT, value TEXT, sort_order INT, PRIMARY KEY (section, id));`,
        `CREATE TABLE IF NOT EXISTS campaigns (id TEXT PRIMARY KEY, title TEXT, content TEXT, scheduled_at BIGINT, status TEXT, created_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, user_id TEXT, product_id TEXT, expires_at BIGINT, active BOOLEAN);`,
        `CREATE TABLE IF NOT EXISTS audit_logs (id TEXT PRIMARY KEY, admin_id TEXT, action TEXT, details TEXT, created_at BIGINT);`,
        `CREATE TABLE IF NOT EXISTS rate_limits (user_id TEXT PRIMARY KEY, hits INT DEFAULT 0, blocked_until BIGINT DEFAULT 0, updated_at BIGINT);`
    ];

    for (const q of queries) {
        await pool.query(q);
    }
    console.log('[DB] PostgreSQL conectado e 16 tabelas verificadas.');
}

async function initDB() {
    loadLocal();
    if (hasPostgres) {
        try { await initPostgres(); }
        catch (e) { console.error('[DB] Falha no Postgres, mantendo fallback JSON:', e.message); }
    }
    const adminId = String(process.env.ADMIN_CHAT_ID || '');
    if (adminId && !state.admins.includes(adminId)) {
        state.admins.push(adminId);
        saveLocal();
    }
    if (!state.products.length) {
        state.products.push({
            id: 'prod_example',
            name: 'AUDIBLE [AUDIOLIVROS]',
            description: 'Conta premium Audible para audiolivros.',
            price: 4.00,
            category: 'Streamings',
            imageUrl: '',
            activationLink: 'https://audible.com',
            active: true,
            createdAt: Date.now()
        });
        state.inventory.push(
            { id: 'inv_1', productId: 'prod_example', email: 'conta1@audible.com', password: 'senha123', sold: false, buyerId: null, soldAt: null },
            { id: 'inv_2', productId: 'prod_example', email: 'conta2@audible.com', password: 'senha456', sold: false, buyerId: null, soldAt: null }
        );
        saveLocal();
    }
}

function getState() { return state; }
function save() { saveLocal(); }

function logAudit(adminId, action, details = '') {
    state.audit_logs.unshift({
        id: 'log_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        adminId: String(adminId || 'system'),
        action,
        details: String(details),
        createdAt: Date.now()
    });
    if (state.audit_logs.length > 500) state.audit_logs.length = 500;
    saveLocal();
}

function getOrCreateUser(idOrNumber, name = '') {
    const key = String(idOrNumber || '').split('@')[0].split(':')[0].replace(/\D/g, '') || String(idOrNumber);
    if (!state.users[key]) {
        state.users[key] = {
            id: key,
            name: name || `Cliente ${key.slice(-4)}`,
            number: key,
            telegramId: key,
            balance: 0,
            bonus: 0,
            banned: false,
            referrer: null,
            createdAt: Date.now()
        };
        saveLocal();
    }
    return state.users[key];
}

module.exports = {
    initDB,
    getState,
    save,
    logAudit,
    getOrCreateUser,
    hasPostgres: () => hasPostgres,
    getPool: () => pool,
    fmtMoney: (v) => Number(v || 0).toFixed(2).replace('.', ',')
};
