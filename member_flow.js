const fs = require('fs');
const db = require('./db');
const pixService = require('./pix_service');
const { ensureP4State } = require('./admin_panel_4');
const {
    maskNumber, maskEmail, hashPassword, formatDateBR,
    generatePurchasesPDF, sendEmailWithCode, sendCredentialsEmail
} = require('./member_services');

let deps = null;
function initMemberFlow(injected) { deps = injected; }

const STATE_FILE = process.env.WA_MEMBER_STATE_FILE || 'wa_member_state.json';

function loadState() {
    const base = { verified: {}, locks: {}, states: {}, credFlow: {}, lastProduct: {}, lastPurchase: {}, lastCatalogPage: {} };
    try {
        if (fs.existsSync(STATE_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            return { ...base, ...parsed };
        }
    } catch (e) {}
    return base;
}
function saveState(d) { try { fs.writeFileSync(STATE_FILE, JSON.stringify(d, null, 2)); } catch (e) {} }
let store = loadState();

function money(v) { return db.fmtMoney(v); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function normText(s) {
    return String(s || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
}

// Mapa exato de textos de botão → ID interno
const DEFAULT_MAP = {
    adicionarsaldo: 'main_pix',
    adicionarsal: 'main_pix',
    recarregar: 'main_pix',
    pix: 'main_pix',
    assinaturaspremium: 'main_catalog',
    assinatura: 'main_catalog',
    catalogo: 'main_catalog',
    servicos: 'main_catalog',
    verservicos: 'main_catalog',
    meuservicos: 'main_catalog',
    minhaconta: 'main_account',
    conta: 'main_account',
    perfil: 'main_account',
    areadeassociado: 'main_associate',
    areadoassociado: 'main_associate',
    associado: 'main_associate',
    associados: 'main_associate',
    afiliados: 'main_associate',
    contatodosuporte: 'main_support',
    suporte: 'main_support',
    ajuda: 'main_support',
    menupprincipal: 'main_menu',
    menuprincipal: 'main_menu',
    voltar: 'main_menu',
    inicio: 'main_menu',
    menu: 'main_menu',
    proximapagina: 'catalog_next',
    proximo: 'catalog_next',
    proxima: 'catalog_next',
    paginaanterior: 'catalog_prev',
    anterior: 'catalog_prev',
    digitoutrovalor: 'pix_custom',
    outrovalor: 'pix_custom',
    personalizado: 'pix_custom',
    cancelar: 'cancel_generic',
    comprar: 'prod_buy',
    confirmarcompra: 'prod_confirm',
    confirmar: 'prod_confirm',
    cancelarcompra: 'cancel_generic',
    vercredenciais: 'prod_creds',
    ativarproduto: 'prod_activate',
    ativar: 'prod_activate',
    minhascompras: 'account_buys',
    compras: 'account_buys',
    resgatarbonus: 'account_bonus',
    bonus: 'account_bonus',
    copiarlink: 'copy_ref',
    copiarlinkdeindicacao: 'copy_ref',
    copiar: 'copy_ref',
    linkdeindicacao: 'copy_ref',
    convertercomissao: 'assoc_convert',
    converter: 'assoc_convert',
    confirmarconversao: 'assoc_convert_yes',
    cancelarconversao: 'assoc_convert_no',
    validarcodigo: 'validate_code_btn',
    aceitoostermos: 'cred_accept_terms',
    aceitostermos: 'cred_accept_terms',
    aceito: 'cred_accept_terms',
    comecarcadastro: 'cred_start',
    comecar: 'cred_start'
};

function resolveButtonFromText(text, st, userNum) {
    const n = normText(text);
    if (!n || n.length > 40) return null;

    // 1) Botões configurados no painel
    const lists = [st.buttons?.main || [], st.buttons?.lock || []];
    for (const list of lists) {
        for (const b of list) {
            const nb = normText(b.text);
            if (nb && nb === n) return b.value || b.id || null;
        }
    }

    // 2) Mapa padrão exato
    if (DEFAULT_MAP[n]) return DEFAULT_MAP[n];

    // 3) Valores PIX exatos "PIX R$ 5,00"
    const mPix = n.match(/pixr(\d+)/);
    if (mPix) return 'pix_val_' + mPix[1];

    // 4) Nome exato de produto (apenas se a mensagem for só o nome)
    const allProducts = (st.products || []).filter(p => p.active !== false);
    for (const p of allProducts) {
        if (normText(p.name) === n) return 'prod_view_' + p.id;
    }

    return null;
}

async function simulateTyping(jid, ms = 3500) {
    try {
        const sock = deps.getSock();
        if (sock && sock.sendPresenceUpdate) {
            await sock.sendPresenceUpdate('composing', jid);
            await sleep(ms);
            await sock.sendPresenceUpdate('paused', jid);
        } else {
            await sleep(ms);
        }
    } catch (e) { await sleep(ms); }
}

// Timer global de estados (bônus expirado / PIX personalizado expirado)
setInterval(async () => {
    const now = Date.now();
    let changed = false;
    for (const num of Object.keys(store.states)) {
        const st = store.states[num];
        if (st && st.expiresAt && now > st.expiresAt) {
            const jid = `${num}@s.whatsapp.net`;
            if (st.action === 'await_bonus') {
                try {
                    const user = db.getOrCreateUser(num);
                    await deps.waBridge.sendText(jid, '❌ *RESGATE CANCELADO*\n\nTempo expirado. Seus bônus continuam disponíveis: R$ ' + money(user.bonus));
                } catch (e) {}
            } else if (st.action === 'await_pix_value') {
                try { await deps.waBridge.sendText(jid, '⏰ Tempo expirado. Envie /pix VALOR para tentar novamente.'); } catch (e) {}
            }
            delete store.states[num];
            changed = true;
        }
    }
    if (changed) saveState(store);
}, 3000);

// ============== BLOQUEIO ==============
async function sendLockMessage(jid, user) {
    const st = ensureP4State(db.getState());
    const dests = (st.destinations || []).filter(d => d.required !== false);
    const buttons = [];
    if (dests.length) {
        dests.slice(0, 3).forEach(d => buttons.push({ id: 'dest_' + d.id, text: d.name, type: 'url', url: d.link }));
        buttons.push({ id: 'verify_join', text: '✅ Verificar Participação', type: 'reply' });
    } else {
        (st.buttons.lock || []).forEach(b => {
            if (b.type === 'url') {
                let url = b.value;
                if (url === 'CHANNEL_LINK') url = st.settings.channelLink;
                if (url === 'GROUP_LINK') url = st.settings.groupLink;
                buttons.push({ id: b.id, text: b.text, type: 'url', url });
            } else {
                buttons.push({ id: b.value || b.id, text: b.text, type: 'reply' });
            }
        });
    }
    const body = (st.messages.lock || '🔒 *ACESSO RESTRITO*').replace(/{store}/g, st.settings.storeName);
    const sent = await deps.waBridge.sendInteractive(jid, { body, footer: st.messages.lockFooter || '', buttons });
    store.locks[user.number] = { jid, key: sent?.key, timestamp: Date.now() };
    delete store.verified[user.number];
    saveState(store);
}

async function sendUnlockedAndWelcome(jid, user) {
    const st = ensureP4State(db.getState());
    const lock = store.locks[user.number];
    if (lock?.key) {
        try {
            await deps.getSock().sendMessage(jid, {
                text: st.messages.unlocked || '✅ *ACESSO REALIZADO COM SUCESSO!*',
                edit: lock.key
            });
        } catch (e) {}
        delete store.locks[user.number];
    }
    store.verified[user.number] = { jid, verifiedAt: Date.now() };
    saveState(store);
    await sendMainWelcome(jid, user);
}

// ============== MENU PRINCIPAL ==============
async function sendMainWelcome(jid, user) {
    const st = ensureP4State(db.getState());
    const body = (st.messages.welcome || '🎉 *BEM-VINDO(A) À {store}!*')
        .replace(/{store}/g, st.settings.storeName)
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, money(user.balance));

    let buttons = (st.buttons.main || []).map(b => ({
        id: b.value || b.id, text: b.text, type: b.type === 'url' ? 'url' : 'reply', url: b.value
    }));
    if (!buttons.length) {
        buttons = [
            { id: 'btn_add_balance', text: '💸 Adicionar Saldo', type: 'reply' },
            { id: 'btn_catalog', text: '💎 Assinaturas Premium', type: 'reply' },
            { id: 'btn_account', text: '👤 Minha Conta', type: 'reply' },
            { id: 'btn_associate', text: '💼 Área de Associado', type: 'reply' },
            { id: 'btn_support', text: '🆘 Contato do Suporte', type: 'reply' }
        ];
    }
    try { await deps.waBridge.sendInteractive(jid, { body, buttons }); }
    catch (e) { await deps.waBridge.sendText(jid, body); }
}

// ============== PIX ==============
async function sendPixMenu(jid, user) {
    const st = pixService.ensurePixState(db.getState());
    const buttons = (st.settings.pixPresetValues || []).map(v => ({ id: 'pix_val_' + v, text: '💠 PIX R$ ' + money(v), type: 'reply' }));
    buttons.push({ id: 'pix_custom', text: '💠 Digite outro valor', type: 'reply' });
    buttons.push({ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' });
    const body = (st.messages.pixMenu || '💸 *MENU DE OPÇÕES DE PIX* 💸').replace(/{store}/g, st.settings.storeName);
    try { await deps.waBridge.sendInteractive(jid, { body, buttons }); }
    catch (e) { await deps.waBridge.sendText(jid, body); }
}

async function askCustomPixValue(jid, user, isRetry = false) {
    const st = pixService.ensurePixState(db.getState());
    store.states[user.number] = { action: 'await_pix_value', expiresAt: Date.now() + 120000 };
    saveState(store);
    const body = (isRetry
        ? '⚠️ Valor inválido.\n\nDigite um valor entre R$ {min} e R$ {max} ou envie /cancelar:'
        : (st.messages.pixCustomAsk || '💰 *ADICIONAR SALDO*\n\nQual valor deseja recarregar?\nInforme um valor entre R$ {min} e R$ {max}.\nDigite abaixo:'))
        .replace(/{min}/g, money(st.settings.pixMin)).replace(/{max}/g, money(st.settings.pixMax));
    try {
        await deps.waBridge.sendInteractive(jid, { body, buttons: [{ id: 'pix_cancel_custom', text: '❌ Cancelar', type: 'reply' }] });
    } catch (e) { await deps.waBridge.sendText(jid, body); }
}

// PIX: gera, digita, edita, envia QR+texto UMA vez, envia código sozinho sem botões
async function startPixFlow(jid, user, amount) {
    const st = pixService.ensurePixState(db.getState());
    const min = Number(st.settings.pixMin || 5);
    const max = Number(st.settings.pixMax || 500);

    if (isNaN(amount) || amount <= 0) {
        await deps.waBridge.sendText(jid, st.messages.invalidValue || '❌ Valor inválido.');
        await askCustomPixValue(jid, user, true);
        return;
    }
    if (amount < min) {
        const msg = (st.messages.pixLimitMin || '⚠️ *VALOR ABAIXO DO LIMITE!*\nO valor mínimo permitido é R$ {min}.').replace(/{min}/g, money(min));
        await deps.waBridge.sendText(jid, msg);
        await askCustomPixValue(jid, user, true);
        return;
    }
    if (amount > max) {
        const msg = (st.messages.pixLimitMax || '⚠️ *VALOR ACIMA DO LIMITE!*\nO valor máximo permitido é R$ {max}.').replace(/{max}/g, money(max));
        await deps.waBridge.sendText(jid, msg);
        await askCustomPixValue(jid, user, true);
        return;
    }

    // 1) Mensagem "Gerando pagamento"
    const loading = await deps.waBridge.sendText(jid, st.messages.pixGenerating || '⏳ *Gerando pagamento, aguarde...*');

    // 2) Presença "digitando" por 3,5s (real)
    await simulateTyping(jid, 3500);

    let res;
    try { res = await pixService.createPixCharge(user, amount); }
    catch (e) { return deps.waBridge.sendText(jid, '❌ Erro: ' + e.message); }

    if (res.pendingExists) {
        const p = res.payment;
        const pendingText = (st.messages.pixPending || '⚠️ *PAGAMENTO PENDENTE!*')
            .replace(/{txid}/g, p.id).replace(/{amount}/g, money(p.amount));
        try { await deps.getSock().sendMessage(jid, { text: pendingText, edit: loading.key }); }
        catch (e) { await deps.waBridge.sendText(jid, pendingText); }
        // Código PIX sozinho, sem botões
        await deps.waBridge.sendText(jid, '`' + p.qrCode + '`');
        return;
    }

    const p = res.payment;
    const details = (st.messages.pixDetails || '💰 *ADICIONAR SALDO COM PIX AUTOMÁTICO* 💠')
        .replace(/{txid}/g, p.id)
        .replace(/{amount}/g, money(p.amount))
        .replace(/{expiry}/g, pixService.formatExpiry(p.expiresAt))
        .replace(/{expire}/g, String(st.settings.pixExpireMinutes || 30));

    // 3) Edita "Gerando pagamento" para confirmação curta
    try {
        await deps.getSock().sendMessage(jid, {
            text: '✅ *Pagamento gerado!*',
            edit: loading.key
        });
    } catch (e) {
        await deps.waBridge.sendText(jid, '✅ *Pagamento gerado!*');
    }

    // 4) UMA única mensagem com QR Code + texto completo nos detalhes
    try {
        const qrBuf = await pixService.generateQrBuffer(p.qrCode);
        await deps.waBridge.sendImage(jid, qrBuf, details);
    } catch (e) {
        await deps.waBridge.sendText(jid, details);
    }

    // 5) Código PIX sozinho, sem botões e sem texto extra
    await deps.waBridge.sendText(jid, '`' + p.qrCode + '`');

    delete store.states[user.number];
    saveState(store);
}

// ============== CATÁLOGO ==============
function getStock(pid) {
    const st = db.getState();
    return (st.inventory || []).filter(i => String(i.productId) === String(pid) && !i.sold).length;
}

async function sendCatalog(jid, user, page = 0) {
    const st = db.getState();
    const all = (st.products || []).filter(p => p.active !== false);
    const perPage = 7;
    const totalPages = Math.max(1, Math.ceil(all.length / perPage));
    const safePage = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
    store.lastCatalogPage[user.number] = safePage;
    saveState(store);

    const slice = all.slice(safePage * perPage, safePage * perPage + perPage);

    const rows = slice.map(p => ({
        id: 'prod_view_' + p.id,
        title: p.name,
        description: '💰 R$ ' + money(p.price) + ' | 📦 Estoque: ' + getStock(p.id)
    }));

    const navRows = [];
    if (safePage > 0) navRows.push({ id: 'catalog_page_' + (safePage - 1), title: '⬅️ Página Anterior', description: 'Voltar' });
    if (safePage < totalPages - 1) navRows.push({ id: 'catalog_page_' + (safePage + 1), title: '➡️ Próxima Página', description: 'Mais produtos' });
    navRows.push({ id: 'main_menu', title: '🏠 Menu Principal', description: 'Voltar ao início' });

    const listObj = {
        title: '📁 Ver Serviços',
        body: 'Escolha um dos serviços abaixo para ver os detalhes:',
        footer: 'Toque para selecionar um item.',
        buttonText: '📁 Ver Serviços',
        sections: [
            { title: 'Assinaturas Premium', rows },
            { title: 'Navegação', rows: navRows }
        ]
    };

    let fb = '💎 *ASSINATURAS PREMIUM* (Página ' + (safePage + 1) + '/' + totalPages + ')\n\n';
    slice.forEach((p, i) => { fb += (safePage * perPage + i + 1) + '. *' + p.name + '*\n💰 R$ ' + money(p.price) + ' | 📦 Estoque: ' + getStock(p.id) + '\n\n'; });
    fb += 'Abra: /p NÚMERO | Próxima: /cat ' + (safePage + 2) + ' | Anterior: /cat ' + (safePage);

    try {
        if (deps.waBridge.sendList) await deps.waBridge.sendList(jid, listObj);
        else throw new Error('sem sendList');
    } catch (e) {
        const buttons = slice.map(p => ({ id: 'prod_view_' + p.id, text: p.name.slice(0, 20) + ' - R$ ' + money(p.price), type: 'reply' }));
        if (safePage > 0) buttons.push({ id: 'catalog_page_' + (safePage - 1), text: '⬅️ Anterior', type: 'reply' });
        if (safePage < totalPages - 1) buttons.push({ id: 'catalog_page_' + (safePage + 1), text: 'Próxima ➡️', type: 'reply' });
        buttons.push({ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' });
        await deps.waBridge.sendInteractive(jid, { body: fb, buttons }).catch(() => deps.waBridge.sendText(jid, fb));
    }
}

// ============== PRODUTOS / COMPRA ==============
async function sendProductDetails(jid, user, pid) {
    const st = db.getState();
    const p = (st.products || []).find(x => String(x.id) === String(pid));
    if (!p || !p.active) return deps.waBridge.sendText(jid, st.messages.productUnavailable || '❌ Produto indisponível.');
    store.lastProduct[user.number] = p.id;
    saveState(store);

    const body = (st.messages.productDetails || '🛍️ *SERVIÇO:* {product}\n💰 VALOR: R$ {price}\n👛 SALDO: R$ {balance}\n📦 ESTOQUE: {stock}')
        .replace(/{product}/g, p.name).replace(/{price}/g, money(p.price))
        .replace(/{balance}/g, money(user.balance)).replace(/{stock}/g, String(getStock(p.id)));
    await deps.waBridge.sendInteractive(jid, {
        body,
        buttons: [
            { id: 'prod_buy_' + p.id, text: '🛒 Comprar', type: 'reply' },
            { id: 'btn_add_balance', text: '💸 Adicionar Saldo', type: 'reply' },
            { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
        ]
    }).catch(() => deps.waBridge.sendText(jid, body));
}

async function confirmProductPurchase(jid, user, pid) {
    const st = db.getState();
    const p = (st.products || []).find(x => String(x.id) === String(pid));
    if (!p) return;
    store.lastProduct[user.number] = p.id;
    saveState(store);

    const freshUser = db.getOrCreateUser(user.id);
    if (Number(freshUser.balance) < Number(p.price)) {
        const body = (st.messages.insufficientBalance || '❌ *SALDO INSUFICIENTE!*\n💳 Saldo: R$ {balance}\n💸 Produto: R$ {price}')
            .replace(/{balance}/g, money(freshUser.balance)).replace(/{price}/g, money(p.price));
        return deps.waBridge.sendInteractive(jid, {
            body,
            buttons: [
                { id: 'btn_add_balance', text: '💸 Adicionar Saldo', type: 'reply' },
                { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
            ]
        });
    }
    const body = (st.messages.purchaseConfirm || '🛍️ *CONFIRMAÇÃO DO PEDIDO*\n📦 {product}\n💰 R$ {price}\n👛 Saldo: R$ {balance}\nConfirmar?')
        .replace(/{product}/g, p.name).replace(/{price}/g, money(p.price)).replace(/{balance}/g, money(freshUser.balance));
    await deps.waBridge.sendInteractive(jid, {
        body,
        buttons: [
            { id: 'prod_confirm_' + p.id, text: '✅ Confirmar compra', type: 'reply' },
            { id: 'prod_cancel_' + p.id, text: '❌ Cancelar', type: 'reply' }
        ]
    });
}

async function executePurchase(jid, user, pid) {
    const st = db.getState();
    const p = (st.products || []).find(x => String(x.id) === String(pid));
    if (!p) return;
    const idx = (st.inventory || []).findIndex(i => String(i.productId) === String(p.id) && !i.sold);
    if (idx === -1) return deps.waBridge.sendText(jid, st.messages.noStock || '❌ Sem estoque.');
    const freshUser = db.getOrCreateUser(user.id);
    if (Number(freshUser.balance) < Number(p.price)) return confirmProductPurchase(jid, user, pid);

    const item = st.inventory[idx];
    item.sold = true; item.buyerId = freshUser.id; item.soldAt = Date.now();
    freshUser.balance = Number((Number(freshUser.balance) - Number(p.price)).toFixed(2));

    const days = Number(p.durationDays || 0);
    const purchase = {
        id: 'buy_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
        userId: freshUser.id, productId: p.id, productName: p.name, price: Number(p.price),
        email: item.email || '', password: item.password || '',
        activationLink: p.activationLink || '', createdAt: Date.now(),
        status: 'entregue', expiresAt: days > 0 ? Date.now() + days * 86400000 : null
    };
    store.lastPurchase[user.number] = purchase.id;
    saveState(store);

    st.purchases = st.purchases || []; st.purchases.unshift(purchase);
    st.transactions = st.transactions || [];
    st.transactions.unshift({ id: 'tx_' + Date.now(), userId: freshUser.id, type: 'purchase', amount: p.price, description: 'Compra: ' + p.name, createdAt: Date.now() });
    db.save();

    try { await sendPurchaseToChannel(freshUser, p); } catch (e) {}

    const body = (st.messages.purchaseSuccess || '🎉 *COMPRA REALIZADA COM SUCESSO!*\n📦 {product}\n💰 R$ {price}\n👛 Saldo: R$ {balance}\nObrigado!')
        .replace(/{product}/g, p.name).replace(/{price}/g, money(p.price))
        .replace(/{balance}/g, money(freshUser.balance)).replace(/{store}/g, st.settings.storeName);

    const buttons = [];
    if (p.activationLink) buttons.push({ type: 'url', url: p.activationLink, text: '🔗 Ativar produto' });
    buttons.push({ id: 'prod_creds_' + purchase.id, text: '🔐 Ver credenciais', type: 'reply' });
    buttons.push({ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' });

    await deps.waBridge.sendInteractive(jid, { body, buttons }).catch(() => deps.waBridge.sendText(jid, body));
}

// ============== NOTIFICAÇÕES CANAL ==============
async function sendPurchaseToChannel(user, product) {
    const st = ensureP4State(db.getState());
    if (!st.settings.notifyPurchaseEnabled) return;
    const target = st.settings.notifyChannelJid || st.settings.channelJid || st.settings.notifyGroupJid || st.settings.groupJid;
    if (!target) return;
    const botNum = String(st.settings.botWhatsAppNumber || '').replace(/\D/g, '');
    const deepLink = st.settings.channelPurchaseLink || (botNum ? `https://wa.me/${botNum}?text=${encodeURIComponent('menu')}` : '');
    const masked = maskNumber(user.number);
    const text = (st.messages.notifyPurchaseChannel ||
        '🎉 *COMPRA REALIZADA COM SUCESSO!*\n\n👤 *Cliente:* {number}\n📦 *Produto:* {product}\n💰 *Valor:* R$ {price}\n\n🛍️ Garanta o seu também!')
        .replace(/{number}/g, masked).replace(/{product}/g, product.name).replace(/{price}/g, money(product.price));
    try {
        if (deepLink) {
            await deps.waBridge.sendInteractive(target, { body: text, buttons: [{ type: 'url', url: deepLink, text: '🛍️ Comprar também' }] });
        } else {
            await deps.waBridge.sendText(target, text);
        }
    } catch (e) {}
}

async function sendStockToChannel(product, stockCount) {
    const st = ensureP4State(db.getState());
    if (!st.settings.notifyStockEnabled) return;
    const target = st.settings.notifyChannelJid || st.settings.channelJid || st.settings.notifyGroupJid || st.settings.groupJid;
    if (!target) return;
    const botNum = String(st.settings.botWhatsAppNumber || '').replace(/\D/g, '');
    const deepLink = st.settings.channelStockLink || (botNum ? `https://wa.me/${botNum}?text=${encodeURIComponent('menu')}` : '');
    const text = (st.messages.notifyStockChannel ||
        '📩 *ABASTECIMENTO CONCLUÍDO*\n━━━━━━━━━━━━━━━━━━\n\n📲 *SERVIÇO:* {product}\n📦 *Estoque:* {stock}\n💰 *Preço:* R$ {price}\n\n✅ *BOT ABASTECIMENTO COM SUCESSO*')
        .replace(/{product}/g, product.name).replace(/{stock}/g, String(stockCount)).replace(/{price}/g, money(product.price));
    try {
        if (deepLink) {
            await deps.waBridge.sendInteractive(target, { body: text, buttons: [{ type: 'url', url: deepLink, text: '💎 Comprar Assinatura' }] });
        } else {
            await deps.waBridge.sendText(target, text);
        }
    } catch (e) {}
}

// ============== CREDENCIAIS (FORMULÁRIO BONITO) ==============
function buildFormSummary(flow) {
    const email = flow.email ? `${flow.email} ✅` : '_pendente_';
    const pass = flow.password ? '•••••• ✅' : '_pendente_';
    const confirm = flow.confirmPassword ? '•••••• ✅' : '_pendente_';
    const terms = flow.termsAccepted ? 'Aceito ✅' : '_pendente_';
    return (
        '📋 *FORMULÁRIO DE ATIVAÇÃO*\n' +
        '━━━━━━━━━━━━━━━━━━\n' +
        `1️⃣ E-mail: ${email}\n` +
        `2️⃣ Senha: ${pass}\n` +
        `3️⃣ Confirmar senha: ${confirm}\n` +
        `4️⃣ Termos: ${terms}\n` +
        '━━━━━━━━━━━━━━━━━━'
    );
}

async function handleCredentialsClick(jid, user, purchaseId) {
    const st = db.getState();
    const purchase = (st.purchases || []).find(x => String(x.id) === String(purchaseId) && String(x.userId) === String(user.id));
    if (!purchase) return deps.waBridge.sendText(jid, '❌ Credenciais não encontradas.');
    store.lastPurchase[user.number] = purchase.id;
    saveState(store);

    if (user.emailVerified && user.email) {
        await deliverCredentials(jid, user, purchase);
        return;
    }

    // Tenta Flow nativo se configurado no painel
    const p4 = ensureP4State(db.getState());
    const flowId = p4.settings.credentialFlowId;
    if (flowId) {
        try {
            await deps.waBridge.sendInteractive(jid, {
                body: '🔐 *Ativar credenciais*\n\nCadastre seus dados para receber suas credenciais por e-mail.',
                buttons: [{ type: 'flow', text: '📝 Preencher formulário', flowId }]
            });
            // Fallback após 8s se o usuário não interagir
            setTimeout(async () => {
                if (!store.credFlow[user.number]) {
                    store.credFlow[user.number] = { step: 'email', purchaseId: purchase.id };
                    saveState(store);
                    await deps.waBridge.sendText(jid, '📝 *Preencha seus dados:*\n\n' + buildFormSummary(store.credFlow[user.number]) + '\n\n📧 *Digite seu e-mail:*');
                }
            }, 8000);
            return;
        } catch (e) {}
    }

    // Fluxo bonito em chat (formulário guiado)
    store.credFlow[user.number] = { step: 'email', purchaseId: purchase.id };
    saveState(store);

    await deps.waBridge.sendInteractive(jid, {
        body: '🔐 *Ativar credenciais*\n\nCadastre seus dados para receber suas credenciais por e-mail.\n\nO formulário será preenchido passo a passo.',
        buttons: [
            { id: 'cred_start', text: '📝 Começar cadastro', type: 'reply' },
            { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
        ]
    });
}

async function startCredentialForm(jid, user) {
    const flow = store.credFlow[user.number];
    if (!flow) return;
    await deps.waBridge.sendText(jid, buildFormSummary(flow) + '\n\n📧 *Digite seu e-mail:*');
}

async function deliverCredentials(jid, user, purchase) {
    const st = db.getState();
    const body = (st.messages.credentials || '🔐 *CREDENCIAIS DO PRODUTO*\n📦 {product}\n📧 {email}\n🔑 {pass}')
        .replace(/{product}/g, purchase.productName)
        .replace(/{email}/g, purchase.email || '-')
        .replace(/{pass}/g, purchase.password || '-');
    await deps.waBridge.sendText(jid, body + '\n\n⚠️ Mantenha em segurança.');
    if (user.email) {
        try { await sendCredentialsEmail(user.email, user, purchase); } catch (e) { console.error('[EMAIL-CRED]', e.message); }
    }
}

async function handleCredFlowText(jid, user, text) {
    const flow = store.credFlow[user.number];
    if (!flow) return false;
    const st = db.getState();

    if (text.toLowerCase() === '/cancelar' || text.toLowerCase() === 'cancelar') {
        delete store.credFlow[user.number]; saveState(store);
        await deps.waBridge.sendText(jid, '❌ Cadastro cancelado.');
        return true;
    }

    if (flow.step === 'email') {
        const email = text.trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            await deps.waBridge.sendText(jid, '❌ E-mail inválido. Digite novamente:');
            return true;
        }
        flow.email = email; flow.step = 'password'; saveState(store);
        await deps.waBridge.sendText(jid, buildFormSummary(flow) + '\n\n🔑 *Cadastre uma senha (mín. 6 caracteres):*');
        return true;
    }

    if (flow.step === 'password') {
        if (text.length < 6) { await deps.waBridge.sendText(jid, '❌ Senha muito curta (mín 6). Digite novamente:'); return true; }
        flow.password = text; flow.step = 'confirm_password'; saveState(store);
        await deps.waBridge.sendText(jid, buildFormSummary(flow) + '\n\n🔁 *Repita a senha para confirmar:*');
        return true;
    }

    if (flow.step === 'confirm_password') {
        if (text !== flow.password) {
            flow.step = 'password'; saveState(store);
            await deps.waBridge.sendText(jid, '❌ Senhas não coincidem. Digite a senha novamente:');
            return true;
        }
        flow.confirmPassword = text; flow.step = 'terms'; saveState(store);
        const termsUrl = st.settings.termsLink || '';
        if (termsUrl) {
            await deps.waBridge.sendInteractive(jid, {
                body: buildFormSummary(flow) + '\n\n📜 Leia e aceite os termos para prosseguir.\n\nClique em *Saiba mais* ou em *Aceito os termos*:',
                buttons: [
                    { type: 'url', url: termsUrl, text: '📖 Saiba mais' },
                    { id: 'cred_accept_terms', text: '✅ Aceito os termos', type: 'reply' }
                ]
            });
        } else {
            await deps.waBridge.sendText(jid, buildFormSummary(flow) + '\n\n📜 Envie *ACEITO* para concordar com os termos:');
        }
        return true;
    }

    if (flow.step === 'terms') {
        const t = normText(text);
        if (t !== 'aceito' && t !== 'aceitoostermos' && t !== 'aceitostermos' && t !== 'sim') {
            await deps.waBridge.sendText(jid, '❌ Envie *ACEITO* para continuar.');
            return true;
        }
        flow.termsAccepted = true;
        const code = String(Math.floor(100000 + Math.random() * 900000));
        flow.code = code; flow.codeExpiresAt = Date.now() + 5 * 60 * 1000;
        flow.attempts = 0; flow.step = 'code'; saveState(store);
        try { await sendEmailWithCode(flow.email, code, st.settings.storeName); } catch (e) { console.error('[EMAIL-CODE]', e.message); }
        await deps.waBridge.sendInteractive(jid, {
            body: buildFormSummary(flow) + '\n\n🔐 *Digite o código de 6 dígitos que enviamos para seu e-mail:*',
            buttons: [{ id: 'validate_code_btn', text: '🔢 Informar código', type: 'reply' }]
        });
        return true;
    }

    if (flow.step === 'code') {
        if (Date.now() > flow.codeExpiresAt) {
            delete store.credFlow[user.number]; saveState(store);
            await deps.waBridge.sendText(jid, 'Código expirado. Vamos recomeçar quando quiser. 🔁');
            return true;
        }
        const clean = text.trim();
        if (!/^\d{6}$/.test(clean)) {
            await deps.waBridge.sendText(jid, '❌ O código deve ter exatamente 6 números. Digite novamente:');
            return true;
        }
        if (clean !== flow.code) {
            flow.attempts = (flow.attempts || 0) + 1; saveState(store);
            if (flow.attempts >= 3) {
                delete store.credFlow[user.number]; saveState(store);
                await deps.waBridge.sendText(jid, '❌ Código incorreto 3 vezes. Código expirado. Vamos recomeçar quando quiser. 🔁');
                return true;
            }
            const left = 3 - flow.attempts;
            await deps.waBridge.sendInteractive(jid, {
                body: `❌ Código incorreto. Você ainda tem ${left} tentativas.\nDigite o novo código:`,
                buttons: [{ id: 'validate_code_btn', text: '🔢 Tentar novamente', type: 'reply' }]
            });
            return true;
        }
        // Código correto
        const purchase = (st.purchases || []).find(x => String(x.id) === String(flow.purchaseId));
        user.email = flow.email;
        user.passwordHash = hashPassword(flow.password);
        user.emailVerified = true;
        user.emailVerifiedAt = Date.now();
        db.save();
        delete store.credFlow[user.number]; saveState(store);
        await deps.waBridge.sendText(jid,
            '✅ *E-mail confirmado!*\n\nSua identidade foi validada com sucesso.\nSuas credenciais foram enviadas para seu e-mail cadastrado.\n\n📧 E-mail: ' + maskEmail(flow.email)
        );
        if (purchase) await deliverCredentials(jid, user, purchase);
        return true;
    }
    return false;
}

// ============== CONTA / PDF / BÔNUS / ASSOCIADOS / SUPORTE ==============
async function sendAccount(jid, user) {
    const st = db.getState();
    const body = (st.messages.account || '📋 *SUA CONTA*\n👤 {name}\n📱 {number}\n💰 Saldo: R$ {balance}\n💎 Bônus: R$ {bonus}')
        .replace(/{name}/g, user.name || 'Cliente').replace(/{number}/g, user.number)
        .replace(/{balance}/g, money(user.balance)).replace(/{bonus}/g, money(user.bonus))
        .replace(/{ref}/g, user.referrer || '-').replace(/{role}/g, 'Cliente').replace(/{tgid}/g, '-');
    await deps.waBridge.sendInteractive(jid, {
        body,
        buttons: [
            { id: 'account_buys', text: '🛍️ Minhas Compras', type: 'reply' },
            { id: 'account_bonus', text: '💎 Resgatar Bônus', type: 'reply' },
            { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
        ]
    }).catch(() => deps.waBridge.sendText(jid, body));
}

async function sendPurchasesPDF(jid, user) {
    try {
        const buf = await generatePurchasesPDF(user);
        await deps.waBridge.sendDocument(jid, buf, 'compras_' + user.number + '.pdf', 'application/pdf', '🛍️ *Histórico de Compras*');
    } catch (e) { await deps.waBridge.sendText(jid, '❌ Erro no PDF.'); }
}

async function askBonus(jid, user) {
    const st = db.getState();
    const sec = Number(st.settings.bonusTimeoutSeconds || 80);
    store.states[user.number] = { action: 'await_bonus', expiresAt: Date.now() + sec * 1000 };
    saveState(store);
    await deps.waBridge.sendText(jid, '💎 *RESGATAR BÔNUS*\n\n⏳ Você possui R$ ' + money(user.bonus) + ' em bônus.\n\nInforme a quantidade que deseja converter em saldo.\n\nVocê tem ' + sec + ' segundos para responder.');
}

async function sendAssociate(jid, user) {
    const st = db.getState();
    const botNum = String(st.settings.botWhatsAppNumber || '').replace(/\D/g, '');
    const refLink = botNum
        ? 'https://wa.me/' + botNum + '?text=' + encodeURIComponent('start ref_' + user.id)
        : 'https://wa.me/SEU_NUMERO?text=' + encodeURIComponent('start ref_' + user.id);
    const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
    const totalComm = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);
    const body = (st.messages.associate || '🤝 *ÁREA DE ASSOCIADOS*\n🔗 {link}\n💰 Comissões: R$ {commission}')
        .replace(/{link}/g, refLink).replace(/{commission}/g, money(totalComm));
    try {
        await deps.waBridge.sendInteractive(jid, {
            body,
            buttons: [
                { id: 'copy_ref_' + user.id, text: '🔗 Copiar Link de Indicação', type: 'reply' },
                { id: 'assoc_convert', text: '💰 Converter Comissão em Saldo', type: 'reply' },
                { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
            ]
        });
    } catch (e) { await deps.waBridge.sendText(jid, body); }
}

async function sendReferralLink(jid, user) {
    const st = db.getState();
    const botNum = String(st.settings.botWhatsAppNumber || '').replace(/\D/g, '');
    const link = botNum
        ? `https://wa.me/${botNum}?text=${encodeURIComponent('start ref_' + user.id)}`
        : '';
    await deps.waBridge.sendText(jid, '🔗 *Seu link exclusivo:*\n\n' + link);
}

async function askConvertCommission(jid, user) {
    const st = db.getState();
    const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
    const total = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);
    if (total <= 0) return deps.waBridge.sendText(jid, '💵 Você não possui comissões disponíveis para conversão.');
    const tpl = st.messages.convertConfirm || '💰 *CONVERSÃO DE COMISSÕES*\n\nDeseja converter R$ {commission} em saldo?';
    await deps.waBridge.sendInteractive(jid, {
        body: tpl.replace(/{commission}/g, money(total)),
        buttons: [
            { id: 'assoc_convert_yes', text: '✅ Confirmar conversão', type: 'reply' },
            { id: 'assoc_convert_no', text: '❌ Cancelar', type: 'reply' }
        ]
    }).catch(() => deps.waBridge.sendText(jid, tpl.replace(/{commission}/g, money(total))));
}

async function executeConvertCommission(jid, user) {
    const st = db.getState();
    const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
    const total = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);
    if (total <= 0) return deps.waBridge.sendText(jid, '💵 Nenhuma comissão disponível.');
    const now = Date.now();
    commissions.forEach(c => { c.converted = true; c.convertedAt = now; });
    const freshUser = db.getOrCreateUser(user.id);
    const before = Number(freshUser.balance);
    freshUser.balance = Number((before + total).toFixed(2));
    st.transactions = st.transactions || [];
    st.transactions.unshift({ id: 'tx_conv_' + now, userId: freshUser.id, type: 'commission_convert', amount: total, description: 'Conversão de comissões', createdAt: now });
    db.save();
    await deps.waBridge.sendText(jid,
        '🎉 *SALDO CONVERTIDO COM SUCESSO!*\n\n💰 Valor convertido: R$ ' + money(total) +
        '\n👛 Saldo anterior: R$ ' + money(before) + '\n💳 Saldo atual: R$ ' + money(freshUser.balance)
    );
}

async function cancelConvertCommission(jid, user) {
    const st = db.getState();
    const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
    const total = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);
    await deps.waBridge.sendText(jid, '❌ *CONVERSÃO CANCELADA!*\n\nComissões continuam disponíveis: R$ ' + money(total));
}

async function sendSupport(jid, user) {
    const st = db.getState();
    const link = st.settings.supportLink || 'https://t.me/suporte';
    const body = st.messages.supportText || '🆘 *CENTRAL DE ATENDIMENTO*\n\nClique abaixo:';
    await deps.waBridge.sendInteractive(jid, {
        body,
        buttons: [
            { type: 'url', url: link, text: '💬 Falar com Suporte' },
            { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
        ]
    }).catch(() => deps.waBridge.sendText(jid, body + '\n' + link));
}

// ============== NORMALIZAÇÃO DE ID DE BOTÃO ==============
function normalizeBtnId(id) {
    if (!id) return null;
    const s = String(id).trim();
    const map = {
        btn_add_balance: 'main_pix',
        btn_pix: 'main_pix',
        btn_catalog: 'main_catalog',
        btn_premium: 'main_catalog',
        btn_account: 'main_account',
        btn_associate: 'main_associate',
        btn_support: 'main_support',
        btn_menu: 'main_menu',
        btn_back: 'main_menu'
    };
    return map[s] || s;
}

// ============== HANDLER PRINCIPAL ==============
async function handleMemberMessage(msg, user, btnId) {
    const jid = msg.key.remoteJid;
    const content = deps.normalizeMessageContent(msg.message);
    const text = (content?.conversation || content?.extendedTextMessage?.text || '').trim();
    const lower = text.toLowerCase();
    const st = ensureP4State(db.getState());

    btnId = normalizeBtnId(btnId);

    if (!btnId && text && text.length <= 40) {
        const resolved = resolveButtonFromText(text, st, user.number);
        if (resolved) btnId = normalizeBtnId(resolved);
    }

    // Credenciais
    if (btnId === 'cred_start') {
        await startCredentialForm(jid, user);
        return true;
    }
    if (btnId === 'cred_accept_terms') return await handleCredFlowText(jid, user, 'ACEITO');
    if (btnId === 'validate_code_btn') {
        if (store.credFlow[user.number]) {
            await deps.waBridge.sendText(jid, '🔐 *Digite o código de 6 dígitos enviado para seu e-mail:*');
            return true;
        }
        return true;
    }
    if (store.credFlow[user.number]) return await handleCredFlowText(jid, user, text);

    // Estados (PIX personalizado / bônus)
    const cst = store.states[user.number];
    if (cst && cst.action === 'await_pix_value') {
        if (lower === '/cancelar' || btnId === 'pix_cancel_custom' || normText(text) === 'cancelar') {
            delete store.states[user.number]; saveState(store);
            await deps.waBridge.sendText(jid, st.messages.pixCancel || '❌ RECARGA CANCELADA!');
            return true;
        }
        const val = parseFloat(text.replace(/[^\d.,]/g, '').replace(',', '.'));
        if (isNaN(val) || val <= 0) { await askCustomPixValue(jid, user, true); return true; }
        delete store.states[user.number]; saveState(store);
        await startPixFlow(jid, user, val);
        return true;
    }
    if (cst && cst.action === 'await_bonus') {
        if (Date.now() > cst.expiresAt) {
            delete store.states[user.number]; saveState(store);
            await deps.waBridge.sendText(jid, '❌ Bônus cancelado. Tempo expirado.');
            return true;
        }
        if (lower === '/cancelar' || lower === 'cancelar' || btnId === 'bonus_cancel') {
            delete store.states[user.number]; saveState(store);
            await deps.waBridge.sendText(jid, '❌ Cancelado. Seus bônus continuam: R$ ' + money(user.bonus));
            return true;
        }
        const val = parseFloat(text.replace(/[^\d.,]/g, '').replace(',', '.'));
        if (isNaN(val) || val <= 0 || val > Number(user.bonus)) {
            await deps.waBridge.sendText(jid, '❌ Valor inválido. Seu bônus: R$ ' + money(user.bonus));
            return true;
        }
        delete store.states[user.number];
        const before = Number(user.balance);
        user.bonus = Number((Number(user.bonus) - val).toFixed(2));
        user.balance = Number((before + val).toFixed(2));
        db.save(); saveState(store);
        await deps.waBridge.sendText(jid, '🎉 Bônus convertido!\n👛 Saldo anterior: R$ ' + money(before) + '\n💳 Saldo atual: R$ ' + money(user.balance));
        return true;
    }

    // Verificação de bloqueio
    if (!store.verified[user.number]) {
        const ok = await deps.verifyAllDestinations(deps.getSock(), user.number);
        if (!ok.ok) {
            if (btnId === 'verify_join') {
                deps.markNewsletterDestinationsManualVerified(user.number);
                const recheck = await deps.verifyAllDestinations(deps.getSock(), user.number);
                if (recheck.ok) { await sendUnlockedAndWelcome(jid, user); return true; }
            }
            await sendLockMessage(jid, user);
            return true;
        }
        await sendUnlockedAndWelcome(jid, user);
        return true;
    }

    // Comandos
    if (['oi', 'menu', '/start', 'start', '/menu'].includes(lower)) { await sendMainWelcome(jid, user); return true; }
    const mPix = lower.match(/^\/pix\s+([\d.,]+)$/);
    if (mPix) { await startPixFlow(jid, user, parseFloat(mPix[1].replace(',', '.'))); return true; }
    const mCat = lower.match(/^\/cat\s+(\d+)$/);
    if (mCat) { await sendCatalog(jid, user, Math.max(0, parseInt(mCat[1], 10) - 1)); return true; }
    const mP = lower.match(/^\/p\s+(\d+)$/);
    if (mP) {
        const all = (st.products || []).filter(p => p.active !== false);
        const idx = parseInt(mP[1], 10) - 1;
        if (idx >= 0 && idx < all.length) await sendProductDetails(jid, user, all[idx].id);
        else await deps.waBridge.sendText(jid, '❌ Produto não encontrado.');
        return true;
    }
    if (lower === '/conta') { await sendAccount(jid, user); return true; }
    if (lower === '/compras') { await sendPurchasesPDF(jid, user); return true; }
    if (lower === '/bonus') { await askBonus(jid, user); return true; }
    if (lower === '/assoc') { await sendAssociate(jid, user); return true; }
    if (lower === '/suporte') { await sendSupport(jid, user); return true; }
    if (lower === '/ref') { await sendReferralLink(jid, user); return true; }

    // Botões
    if (btnId) {
        if (btnId === 'main_menu') { await sendMainWelcome(jid, user); return true; }
        if (btnId === 'main_pix') { await sendPixMenu(jid, user); return true; }
        if (btnId === 'pix_custom') { await askCustomPixValue(jid, user); return true; }
        if (btnId === 'pix_cancel_custom') {
            delete store.states[user.number]; saveState(store);
            await deps.waBridge.sendText(jid, st.messages.pixCancel || '❌ RECARGA CANCELADA!');
            return true;
        }
        if (btnId.startsWith('pix_val_')) { await startPixFlow(jid, user, parseFloat(btnId.replace('pix_val_', ''))); return true; }
        if (btnId === 'main_catalog') { await sendCatalog(jid, user, 0); return true; }
        if (btnId === 'catalog_next') { await sendCatalog(jid, user, (store.lastCatalogPage[user.number] || 0) + 1); return true; }
        if (btnId === 'catalog_prev') { await sendCatalog(jid, user, Math.max(0, (store.lastCatalogPage[user.number] || 0) - 1)); return true; }
        if (btnId.startsWith('catalog_page_')) { await sendCatalog(jid, user, parseInt(btnId.replace('catalog_page_', ''), 10) || 0); return true; }

        if (btnId.startsWith('prod_view_')) { await sendProductDetails(jid, user, btnId.replace('prod_view_', '')); return true; }
        if (btnId.startsWith('prod_buy_')) { await confirmProductPurchase(jid, user, btnId.replace('prod_buy_', '')); return true; }
        if (btnId.startsWith('prod_confirm_')) { await executePurchase(jid, user, btnId.replace('prod_confirm_', '')); return true; }
        if (btnId.startsWith('prod_cancel_')) {
            await deps.waBridge.sendText(jid, (st.messages.purchaseCancel || '❌ *OPERAÇÃO CANCELADA!*\n💰 Seu saldo permanece: R$ {balance}').replace(/{balance}/g, money(user.balance)));
            return true;
        }
        if (btnId.startsWith('prod_creds_')) { await handleCredentialsClick(jid, user, btnId.replace('prod_creds_', '')); return true; }
        if (btnId === 'prod_buy' && store.lastProduct[user.number]) { await confirmProductPurchase(jid, user, store.lastProduct[user.number]); return true; }
        if (btnId === 'prod_confirm' && store.lastProduct[user.number]) { await executePurchase(jid, user, store.lastProduct[user.number]); return true; }
        if (btnId === 'prod_creds' && store.lastPurchase[user.number]) { await handleCredentialsClick(jid, user, store.lastPurchase[user.number]); return true; }

        if (btnId === 'main_account') { await sendAccount(jid, user); return true; }
        if (btnId === 'account_buys') { await sendPurchasesPDF(jid, user); return true; }
        if (btnId === 'account_bonus') { await askBonus(jid, user); return true; }
        if (btnId === 'bonus_cancel') {
            delete store.states[user.number]; saveState(store);
            await deps.waBridge.sendText(jid, '❌ Cancelado.');
            return true;
        }
        if (btnId === 'main_associate') { await sendAssociate(jid, user); return true; }
        if (btnId.startsWith('copy_ref_') || btnId === 'copy_ref') {
            const uid = btnId.startsWith('copy_ref_') ? btnId.replace('copy_ref_', '') : user.id;
            const botNum = String(st.settings.botWhatsAppNumber || '').replace(/\D/g, '');
            const link = botNum ? `https://wa.me/${botNum}?text=${encodeURIComponent('start ref_' + uid)}` : '';
            await deps.waBridge.sendText(jid, '🔗 Seu link de indicação:\n\n' + link);
            return true;
        }
        if (btnId === 'assoc_convert') { await askConvertCommission(jid, user); return true; }
        if (btnId === 'assoc_convert_yes') { await executeConvertCommission(jid, user); return true; }
        if (btnId === 'assoc_convert_no') { await cancelConvertCommission(jid, user); return true; }
        if (btnId === 'main_support') { await sendSupport(jid, user); return true; }
        if (btnId === 'cancel_generic') {
            delete store.states[user.number]; delete store.credFlow[user.number]; saveState(store);
            await deps.waBridge.sendText(jid, '❌ Operação cancelada.');
            return true;
        }
    }

    return false;
}

module.exports = {
    initMemberFlow, handleMemberMessage, sendLockMessage,
    sendUnlockedAndWelcome, sendMainWelcome, sendStockToChannel,
    maskNumber, resolveButtonFromText
};
