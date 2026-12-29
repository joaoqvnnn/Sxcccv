const fs = require('fs');

let deps = null;

function initFlow2(injected) {
    deps = injected;
}

function money(v) {
    if (deps?.db?.fmtMoney) return deps.db.fmtMoney(v);
    return Number(v || 0).toFixed(2).replace('.', ',');
}

function getSt() {
    return deps.db.getState();
}

function getProductStock(st, productId) {
    const inv = st.inventory || [];
    return inv.filter(i => String(i.productId) === String(productId) && !i.sold).length;
}

function buildFallbackText({ body, buttons }) {
    let out = body || '';
    if (Array.isArray(buttons) && buttons.length) {
        out += '\n\n';
        buttons.forEach(b => {
            if (b.type === 'url' && b.url) {
                out += '👉 ' + b.text + ': ' + b.url + '\n';
            } else {
                out += '👉 ' + b.text + '\n';
            }
        });
    }
    return out;
}

async function safeInteractive(jid, opts, extraFallback = '') {
    try {
        await deps.waBridge.sendInteractive(jid, opts);
        return true;
    } catch (e) {
        console.warn('[FLOW2] Interactive falhou, enviando fallback texto:', e.message);
        let txt = buildFallbackText(opts);
        if (extraFallback) txt += '\n\n' + extraFallback;
        try {
            await deps.waBridge.sendText(jid, txt);
        } catch (e2) {
            console.error('[FLOW2] Falha também no texto:', e2.message);
        }
        return false;
    }
}

// =========================================================
// 1) CATÁLOGO
// =========================================================
async function sendCatalog(jid, user, page = 0) {
    const st = getSt();
    const all = (st.products || []).filter(p => p.active !== false);
    const perPage = Number(st.settings.catalogPerPage || 5);
    const totalPages = Math.max(1, Math.ceil(all.length / perPage));
    const safePage = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
    const slice = all.slice(safePage * perPage, safePage * perPage + perPage);

    let txt = "💎 *ASSINATURAS PREMIUM* (Página " + (safePage + 1) + "/" + totalPages + ")\n\n";
    if (!slice.length) {
        txt += "Nenhum produto disponível no momento.";
    }

    const buttons = [];
    slice.forEach((p, idx) => {
        const stock = getProductStock(st, p.id);
        const cat = p.category ? " [" + p.category + "]" : "";
        txt += "*" + p.name + "*" + cat + "\n";
        txt += "💰 R$ " + money(p.price) + " | 📦 Estoque: " + stock + "\n\n";
        const label = p.name.length > 18 ? p.name.slice(0, 18) + '…' : p.name;
        buttons.push({ id: 'prod_view_' + p.id, text: '🛍️ ' + label, type: 'reply' });
    });

    if (safePage > 0) buttons.push({ id: 'catalog_page_' + (safePage - 1), text: '⬅️ Página Anterior', type: 'reply' });
    if (safePage < totalPages - 1) buttons.push({ id: 'catalog_page_' + (safePage + 1), text: 'Próxima Página ➡️', type: 'reply' });
    buttons.push({ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' });

    const fallback = "Para abrir um produto, envie: /p " + (safePage * perPage + 1) + " (ou o número do item).\nPara próximas páginas: /cat " + (safePage + 2);

    await safeInteractive(jid, { body: txt, buttons }, fallback);
}

// =========================================================
// 2) DETALHES DO PRODUTO
// =========================================================
async function sendProductDetails(jid, user, productId) {
    const st = getSt();
    const p = (st.products || []).find(x => String(x.id) === String(productId));
    if (!p || p.active === false) {
        await deps.waBridge.sendText(jid, st.messages.productUnavailable || '❌ Produto indisponível.');
        return;
    }

    const stock = getProductStock(st, p.id);
    const tpl = st.messages.productDetails ||
        "🛍️ *SERVIÇO:* {product} 🛍️\n\n├💸┤ *VALOR:* R$ {price}\n├💰┤ *SEU SALDO:* R$ {balance}\n└📦┘ *ESTOQUE:* {stock}";

    const body = tpl
        .replace(/{product}/g, p.name)
        .replace(/{price}/g, money(p.price))
        .replace(/{balance}/g, money(user.balance))
        .replace(/{stock}/g, String(stock))
        .replace(/{description}/g, p.description || '');

    const buttons = [
        { id: 'prod_buy_' + p.id, text: '🛒 Comprar', type: 'reply' },
        { id: 'main_pix', text: '💸 Adicionar Saldo', type: 'reply' },
        { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
    ];

    await safeInteractive(jid, { body, buttons }, "Para comprar envie: /comprar " + p.id);
}

// =========================================================
// 3) CONFIRMAÇÃO / SALDO INSUFICIENTE
// =========================================================
async function confirmProductPurchase(jid, user, productId) {
    const st = getSt();
    const p = (st.products || []).find(x => String(x.id) === String(productId));
    if (!p || p.active === false) {
        await deps.waBridge.sendText(jid, st.messages.productUnavailable || '❌ Produto indisponível.');
        return;
    }

    const stock = getProductStock(st, p.id);
    if (stock <= 0) {
        await deps.waBridge.sendText(jid, st.messages.noStock || '❌ Produto sem estoque no momento.');
        return;
    }

    const freshUser = deps.db.getOrCreateUser(user.id);
    if (Number(freshUser.balance) < Number(p.price)) {
        const tpl = st.messages.insufficientBalance ||
            "❌ *SALDO INSUFICIENTE!*\n\nSeu saldo atual não é suficiente para concluir esta compra.\n\n💳 Saldo atual: R$ {balance}\n💸 Valor do produto: R$ {price}";

        const body = tpl
            .replace(/{balance}/g, money(freshUser.balance))
            .replace(/{price}/g, money(p.price));

        await safeInteractive(jid, {
            body,
            buttons: [
                { id: 'main_pix', text: '💸 Adicionar Saldo', type: 'reply' },
                { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
            ]
        }, "Envie /pix para recarregar.");
        return;
    }

    const tpl = st.messages.purchaseConfirm ||
        "🛍️ *CONFIRMAÇÃO DO PEDIDO*\n\n📦 Produto: {product}\n💰 Valor: R$ {price}\n👛 Seu saldo: R$ {balance}\n\n━━━━━━━━━━━━━━━━━━\nDeseja confirmar a compra?";

    const body = tpl
        .replace(/{product}/g, p.name)
        .replace(/{price}/g, money(p.price))
        .replace(/{balance}/g, money(freshUser.balance));

    await safeInteractive(jid, {
        body,
        buttons: [
            { id: 'prod_confirm_' + p.id, text: '✅ Confirmar compra', type: 'reply' },
            { id: 'prod_cancel_' + p.id, text: '❌ Cancelar', type: 'reply' }
        ]
    }, "Para confirmar envie: /confirmar " + p.id + "\nPara cancelar envie: /cancelar");
}

// =========================================================
// 4) EXECUÇÃO ATÔMICA DA COMPRA
// =========================================================
async function executeProductPurchase(jid, user, productId) {
    const st = getSt();
    const p = (st.products || []).find(x => String(x.id) === String(productId));
    if (!p || p.active === false) {
        await deps.waBridge.sendText(jid, st.messages.productUnavailable || '❌ Produto indisponível.');
        return;
    }

    // Revalida estoque e saldo no momento da confirmação
    const invIndex = (st.inventory || []).findIndex(i => String(i.productId) === String(p.id) && !i.sold);
    if (invIndex === -1) {
        await deps.waBridge.sendText(jid, st.messages.noStock || '❌ Produto sem estoque no momento.');
        return;
    }

    const freshUser = deps.db.getOrCreateUser(user.id);
    if (Number(freshUser.balance) < Number(p.price)) {
        return confirmProductPurchase(jid, freshUser, productId);
    }

    // Baixa atômica no estoque
    const invItem = st.inventory[invIndex];
    invItem.sold = true;
    invItem.buyerId = freshUser.id;
    invItem.soldAt = Date.now();

    // Desconta saldo
    freshUser.balance = Number((Number(freshUser.balance) - Number(p.price)).toFixed(2));

    const durationDays = Number(p.durationDays || 0);
    const expiresAt = durationDays > 0 ? Date.now() + durationDays * 86400000 : null;

    const purchase = {
        id: 'buy_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        userId: freshUser.id,
        productId: p.id,
        productName: p.name,
        price: Number(p.price),
        inventoryId: invItem.id,
        activationLink: p.activationLink || '',
        email: invItem.email || '',
        password: invItem.password || '',
        createdAt: Date.now(),
        status: 'entregue',
        expiresAt
    };

    st.purchases = st.purchases || [];
    st.purchases.unshift(purchase);

    st.transactions = st.transactions || [];
    st.transactions.unshift({
        id: 'tx_buy_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
        userId: freshUser.id,
        type: 'purchase',
        amount: Number(p.price),
        description: 'Compra: ' + p.name + ' (' + purchase.id + ')',
        createdAt: Date.now()
    });

    // Comissão de indicação por compra
    try {
        if (st.settings && st.settings.referralEnabled && freshUser.referrer && String(freshUser.referrer) !== String(freshUser.id)) {
            const refUser = st.users && st.users[freshUser.referrer];
            if (refUser) {
                const pct = Number(st.settings.referralPercent || 0);
                const commVal = Number((Number(p.price) * (pct / 100)).toFixed(2));
                if (commVal > 0) {
                    st.commissions = st.commissions || [];
                    st.commissions.unshift({
                        id: 'comm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
                        userId: refUser.id,
                        amount: commVal,
                        sourcePurchaseId: purchase.id,
                        converted: false,
                        createdAt: Date.now()
                    });
                }
            }
        }
    } catch (e) {
        console.warn('[FLOW2] Erro ao gerar comissão:', e.message);
    }

    // Salva no banco
    try {
        if (typeof deps.db.save === 'function') deps.db.save();
        if (typeof deps.db.logAudit === 'function') {
            deps.db.logAudit('system', 'PURCHASE', freshUser.id + ' comprou ' + p.name + ' por R$ ' + p.price);
        }
    } catch (e) {}

    // Rastreio de deep link + assinatura
    try {
        if (deps.trackDeepLinkPurchase) deps.trackDeepLinkPurchase(freshUser, purchase);
    } catch (e) {}
    try {
        if (deps.createSubscriptionForPurchase) deps.createSubscriptionForPurchase(freshUser, p, purchase);
    } catch (e) {}

    // Notificação no Grupo
    try {
        if (deps.notifyPurchaseInGroup) {
            await deps.notifyPurchaseInGroup(deps.waBridge, freshUser, p);
        }
    } catch (e) {}

    // Mensagem de sucesso
    const tpl = st.messages.purchaseSuccess ||
        "🎉 *COMPRA REALIZADA COM SUCESSO!*\n\nSeu pedido foi confirmado e o pagamento foi aprovado. 💜\n\n📦 Produto: {product}\n💰 Valor pago: R$ {price}\n👛 Saldo restante: R$ {balance}\n\n━━━━━━━━━━━━━━━━━━\n✅ Seu produto está sendo processado para entrega.\n\nObrigado por comprar na {store}! 🐶";

    const body = tpl
        .replace(/{product}/g, p.name)
        .replace(/{price}/g, money(p.price))
        .replace(/{balance}/g, money(freshUser.balance))
        .replace(/{store}/g, st.settings.storeName || 'DOGUINHA STORE');

    const buttons = [];
    if (p.activationLink) {
        buttons.push({ id: 'prod_activate_' + purchase.id, text: '🔗 Ativar produto', type: 'reply' });
    }
    buttons.push({ id: 'prod_creds_' + purchase.id, text: '🔐 Ver credenciais', type: 'reply' });
    buttons.push({ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' });

    // Fallback: comandos por texto caso o aparelho não suporte botões
    const fallback =
        "Para ver as credenciais envie: /cred " + purchase.id +
        "\nPara abrir a ativação envie: /ativar " + purchase.id +
        "\nPara voltar ao menu envie: menu";

    await safeInteractive(jid, { body, buttons }, fallback);
}

// =========================================================
// 5) ENTREGA DE CREDENCIAIS
// =========================================================
async function sendProductCredentials(jid, user, purchaseId) {
    const st = getSt();
    const purchases = st.purchases || [];
    let purchase = null;

    if (purchaseId) {
        purchase = purchases.find(x => String(x.id) === String(purchaseId));
    }
    if (!purchase) {
        // pega a última compra do próprio usuário
        purchase = purchases.find(x => String(x.userId) === String(user.id));
    }

    if (!purchase || String(purchase.userId) !== String(user.id)) {
        await deps.waBridge.sendText(jid, '❌ Credenciais não encontradas ou acesso negado.');
        return;
    }

    const tpl = st.messages.credentials ||
        "🔐 *CREDENCIAIS DO PRODUTO*\n\n📦 Produto: {product}\n\n📧 E-mail: {email}\n🔑 Senha: {pass}\n\n⚠️ Mantenha seus dados de acesso em segurança.";

    let body = tpl
        .replace(/{product}/g, purchase.productName || '-')
        .replace(/{email}/g, purchase.email || '-')
        .replace(/{pass}/g, purchase.password || '-');

    if (!/segurança/i.test(body)) {
        body += "\n\n⚠️ Mantenha seus dados de acesso em segurança.";
    }

    await safeInteractive(jid, {
        body,
        buttons: [
            { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
        ]
    }, 'Para voltar ao menu envie: menu');
}

// =========================================================
// 6) ATIVAÇÃO DO PRODUTO
// =========================================================
async function sendProductActivation(jid, user, purchaseId) {
    const st = getSt();
    const purchases = st.purchases || [];
    let purchase = null;
    if (purchaseId) purchase = purchases.find(x => String(x.id) === String(purchaseId));
    if (!purchase) purchase = purchases.find(x => String(x.userId) === String(user.id));

    if (!purchase || String(purchase.userId) !== String(user.id)) {
        await deps.waBridge.sendText(jid, '❌ Pedido não encontrado ou acesso negado.');
        return;
    }

    if (!purchase.activationLink) {
        await deps.waBridge.sendText(jid, '❌ Link de ativação indisponível para este produto.');
        return;
    }

    await safeInteractive(jid, {
        body: "🔗 *Ativar " + purchase.productName + "*\n\nClique no botão abaixo para acessar o link de ativação:",
        buttons: [
            { id: 'open_' + purchase.id, text: '🔗 Abrir Ativação', type: 'url', url: purchase.activationLink },
            { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
        ]
    }, "🔗 Link de ativação:\n" + purchase.activationLink);
}

// =========================================================
// 7) ROTEADOR DE BOTÕES DO CATÁLOGO/PRODUTOS
// =========================================================
async function handleCatalogButton(btnId, jid, user, msg) {
    if (!btnId || typeof btnId !== 'string') return false;

    if (btnId === 'main_catalog' || btnId === 'btn_catalog' || btnId === 'main_premium' || btnId === 'btn_premium') {
        await sendCatalog(jid, user, 0);
        return true;
    }

    if (btnId.startsWith('catalog_page_')) {
        const page = parseInt(btnId.replace('catalog_page_', ''), 10) || 0;
        await sendCatalog(jid, user, page);
        return true;
    }

    if (btnId.startsWith('prod_view_')) {
        await sendProductDetails(jid, user, btnId.replace('prod_view_', ''));
        return true;
    }

    if (btnId.startsWith('prod_buy_')) {
        await confirmProductPurchase(jid, user, btnId.replace('prod_buy_', ''));
        return true;
    }

    if (btnId.startsWith('prod_cancel_')) {
        const st = getSt();
        const tpl = st.messages.purchaseCancel ||
            "❌ *OPERAÇÃO CANCELADA!*\n\nSua compra foi cancelada com sucesso.\nNenhum valor foi descontado da sua carteira.\n\n💰 Seu saldo permanece: R$ {balance}";
        const body = tpl.replace(/{balance}/g, money(user.balance));
        await safeInteractive(jid, {
            body,
            buttons: [{ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }]
        }, 'Para voltar ao menu envie: menu');
        return true;
    }

    if (btnId.startsWith('prod_confirm_')) {
        await executeProductPurchase(jid, user, btnId.replace('prod_confirm_', ''));
        return true;
    }

    if (btnId.startsWith('prod_creds_')) {
        await sendProductCredentials(jid, user, btnId.replace('prod_creds_', ''));
        return true;
    }

    if (btnId.startsWith('prod_activate_')) {
        await sendProductActivation(jid, user, btnId.replace('prod_activate_', ''));
        return true;
    }

    return false;
}

// =========================================================
// 8) COMANDOS DE TEXTO (FALLBACK)
// =========================================================
async function handleCatalogText(text, jid, user, msg) {
    const lower = (text || '').trim().toLowerCase();
    if (!lower) return false;

    // /cat N -> página
    const mCat = lower.match(/^\/cat\s+(\d+)$/);
    if (mCat) {
        const page = Math.max(0, parseInt(mCat[1], 10) - 1);
        await sendCatalog(jid, user, page);
        return true;
    }

    // /p N -> abre o N-ésimo produto ativo
    const mProd = lower.match(/^\/p\s+(\d+)$/);
    if (mProd) {
        const st = getSt();
        const all = (st.products || []).filter(p => p.active !== false);
        const idx = parseInt(mProd[1], 10) - 1;
        if (idx >= 0 && idx < all.length) {
            await sendProductDetails(jid, user, all[idx].id);
        } else {
            await deps.waBridge.sendText(jid, '❌ Produto não encontrado.');
        }
        return true;
    }

    // /ver <id>
    if (lower.startsWith('/ver ')) {
        const pid = text.slice(5).trim();
        await sendProductDetails(jid, user, pid);
        return true;
    }

    // /comprar <id>
    if (lower.startsWith('/comprar ')) {
        const pid = text.slice(9).trim();
        await confirmProductPurchase(jid, user, pid);
        return true;
    }

    // /confirmar <id>
    if (lower.startsWith('/confirmar ')) {
        const pid = text.slice(11).trim();
        await executeProductPurchase(jid, user, pid);
        return true;
    }

    // /cancelar
    if (lower === '/cancelar') {
        const st = getSt();
        const tpl = st.messages.purchaseCancel ||
            "❌ *OPERAÇÃO CANCELADA!*\n\nSua compra foi cancelada com sucesso.\nNenhum valor foi descontado da sua carteira.\n\n💰 Seu saldo permanece: R$ {balance}";
        await deps.waBridge.sendText(jid, tpl.replace(/{balance}/g, money(user.balance)));
        return true;
    }

    // /cred ou /cred <id>
    if (lower === '/cred' || lower === '/credenciais' || lower.startsWith('/cred ') || lower.startsWith('/credenciais ')) {
        const parts = text.split(/\s+/);
        const id = parts[1] || '';
        await sendProductCredentials(jid, user, id);
        return true;
    }

    // /ativar ou /ativar <id>
    if (lower === '/ativar' || lower.startsWith('/ativar ')) {
        const parts = text.split(/\s+/);
        const id = parts[1] || '';
        await sendProductActivation(jid, user, id);
        return true;
    }

    return false;
}

// =========================================================
// 9) HANDLER PRINCIPAL DA PARTE 2
// =========================================================
async function handleFlow2Message(msg, user, btnId) {
    const jid = msg.key.remoteJid;
    if (!jid) return false;

    // Botões
    if (btnId) {
        const handledBtn = await handleCatalogButton(btnId, jid, user, msg);
        if (handledBtn) return true;
    }

    // Texto
    const content = deps.normalizeMessageContent(msg.message);
    const text = (content?.conversation || content?.extendedTextMessage?.text || '').trim();
    if (text) {
        const handledText = await handleCatalogText(text, jid, user, msg);
        if (handledText) return true;
    }

    return false;
}

module.exports = {
    initFlow2,
    handleFlow2Message,
    handleCatalogButton,
    handleCatalogText,
    sendCatalog,
    sendProductDetails,
    confirmProductPurchase,
    executeProductPurchase,
    sendProductCredentials,
    sendProductActivation
};
