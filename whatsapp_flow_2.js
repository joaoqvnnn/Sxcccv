let deps = null;

function initFlow2(injected) {
    deps = injected;
}

function money(v) {
    return deps?.db?.fmtMoney ? deps.db.fmtMoney(v) : Number(v || 0).toFixed(2).replace('.', ',');
}

function getSt() { return deps.db.getState(); }

function getProductStock(st, productId) {
    return (st.inventory || []).filter(i => String(i.productId) === String(productId) && !i.sold).length;
}

async function sendListSafe(jid, listObj, fallbackText) {
    try {
        if (deps.waBridge && typeof deps.waBridge.sendList === 'function') {
            await deps.waBridge.sendList(jid, listObj);
            return true;
        }
    } catch (e) {
        console.warn('[FLOW2] sendList falhou:', e.message);
    }
    if (fallbackText) {
        try { await deps.waBridge.sendText(jid, fallbackText); } catch (e) {}
    }
    return false;
}

// =========================================================
// 1) CATÁLOGO EM LIST MESSAGE (IGUAL À IMAGEM)
// =========================================================
async function sendCatalog(jid, user, page = 0) {
    const st = getSt();
    const all = (st.products || []).filter(p => p.active !== false);
    const perPage = 7;
    const totalPages = Math.max(1, Math.ceil(all.length / perPage));
    const safePage = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
    const slice = all.slice(safePage * perPage, safePage * perPage + perPage);

    const rows = slice.map(p => {
        const stock = getProductStock(st, p.id);
        return {
            id: 'prod_view_' + p.id,
            title: p.name,
            description: '💰 R$ ' + money(p.price) + ' | 📦 Estoque: ' + stock
        };
    });

    const navRows = [];
    if (safePage > 0) navRows.push({ id: 'catalog_page_' + (safePage - 1), title: '⬅️ Página Anterior', description: 'Voltar uma página' });
    if (safePage < totalPages - 1) navRows.push({ id: 'catalog_page_' + (safePage + 1), title: '➡️ Próxima Página', description: 'Ver mais produtos' });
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

    // Fallback em texto caso List Message não renderize
    let fallback = '💎 *ASSINATURAS PREMIUM* (Página ' + (safePage + 1) + '/' + totalPages + ')\n\n';
    slice.forEach((p, i) => {
        const stock = getProductStock(st, p.id);
        fallback += (safePage * perPage + i + 1) + '. *' + p.name + '*\n💰 R$ ' + money(p.price) + ' | 📦 Estoque: ' + stock + '\n\n';
    });
    fallback += 'Para abrir um produto envie: /p NÚMERO\nPara próxima página envie: /cat ' + (safePage + 2);

    await sendListSafe(jid, listObj, fallback);
}

// =========================================================
// 2) DETALHES DO PRODUTO
// =========================================================
async function sendProductDetails(jid, user, productId) {
    const st = getSt();
    const p = (st.products || []).find(x => String(x.id) === String(productId));
    if (!p || p.active === false) {
        return deps.waBridge.sendText(jid, st.messages.productUnavailable || '❌ Produto indisponível.');
    }

    const stock = getProductStock(st, p.id);
    const tpl = st.messages.productDetails ||
        '🛍️ *SERVIÇO:* {product} 🛍️\n\n├💸┤ *VALOR:* R$ {price}\n├💰┤ *SEU SALDO:* R$ {balance}\n└📦┘ *ESTOQUE:* {stock}';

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

    try {
        await deps.waBridge.sendInteractive(jid, { body, buttons });
    } catch (e) {
        await deps.waBridge.sendText(jid, body + '\n\nPara comprar envie: /comprar ' + p.id);
    }
}

// =========================================================
// 3) CONFIRMAÇÃO / SALDO INSUFICIENTE
// =========================================================
async function confirmProductPurchase(jid, user, productId) {
    const st = getSt();
    const p = (st.products || []).find(x => String(x.id) === String(productId));
    if (!p || p.active === false) {
        return deps.waBridge.sendText(jid, st.messages.productUnavailable || '❌ Produto indisponível.');
    }

    const stock = getProductStock(st, p.id);
    if (stock <= 0) {
        return deps.waBridge.sendText(jid, st.messages.noStock || '❌ Produto sem estoque no momento.');
    }

    const freshUser = deps.db.getOrCreateUser(user.id);
    if (Number(freshUser.balance) < Number(p.price)) {
        const tpl = st.messages.insufficientBalance ||
            '❌ *SALDO INSUFICIENTE!*\n\nSeu saldo atual não é suficiente para concluir esta compra.\n\n💳 Saldo atual: R$ {balance}\n💸 Valor do produto: R$ {price}';

        const body = tpl.replace(/{balance}/g, money(freshUser.balance)).replace(/{price}/g, money(p.price));

        try {
            await deps.waBridge.sendInteractive(jid, {
                body,
                buttons: [
                    { id: 'main_pix', text: '💸 Adicionar Saldo', type: 'reply' },
                    { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
                ]
            });
        } catch (e) { await deps.waBridge.sendText(jid, body); }
        return;
    }

    const tpl = st.messages.purchaseConfirm ||
        '🛍️ *CONFIRMAÇÃO DO PEDIDO*\n\n📦 Produto: {product}\n💰 Valor: R$ {price}\n👛 Seu saldo: R$ {balance}\n\n━━━━━━━━━━━━━━━━━━\nDeseja confirmar a compra?';

    const body = tpl
        .replace(/{product}/g, p.name)
        .replace(/{price}/g, money(p.price))
        .replace(/{balance}/g, money(freshUser.balance));

    try {
        await deps.waBridge.sendInteractive(jid, {
            body,
            buttons: [
                { id: 'prod_confirm_' + p.id, text: '✅ Confirmar compra', type: 'reply' },
                { id: 'prod_cancel_' + p.id, text: '❌ Cancelar', type: 'reply' }
            ]
        });
    } catch (e) {
        await deps.waBridge.sendText(jid, body + '\n\nPara confirmar envie: /confirmar ' + p.id);
    }
}

// =========================================================
// 4) EXECUÇÃO ATÔMICA DA COMPRA
// =========================================================
async function executeProductPurchase(jid, user, productId) {
    const st = getSt();
    const p = (st.products || []).find(x => String(x.id) === String(productId));
    if (!p || p.active === false) {
        return deps.waBridge.sendText(jid, st.messages.productUnavailable || '❌ Produto indisponível.');
    }

    const invIndex = (st.inventory || []).findIndex(i => String(i.productId) === String(p.id) && !i.sold);
    if (invIndex === -1) {
        return deps.waBridge.sendText(jid, st.messages.noStock || '❌ Produto sem estoque no momento.');
    }

    const freshUser = deps.db.getOrCreateUser(user.id);
    if (Number(freshUser.balance) < Number(p.price)) {
        return confirmProductPurchase(jid, freshUser, productId);
    }

    const invItem = st.inventory[invIndex];
    invItem.sold = true;
    invItem.buyerId = freshUser.id;
    invItem.soldAt = Date.now();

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
    } catch (e) {}

    try { if (deps.db.save) deps.db.save(); } catch (e) {}
    try { if (deps.db.logAudit) deps.db.logAudit('system', 'PURCHASE', freshUser.id + ' comprou ' + p.name); } catch (e) {}
    try { if (deps.trackDeepLinkPurchase) deps.trackDeepLinkPurchase(freshUser, purchase); } catch (e) {}
    try { if (deps.createSubscriptionForPurchase) deps.createSubscriptionForPurchase(freshUser, p, purchase); } catch (e) {}
    try { if (deps.notifyPurchaseInGroup) await deps.notifyPurchaseInGroup(deps.waBridge, freshUser, p); } catch (e) {}

    const tpl = st.messages.purchaseSuccess ||
        '🎉 *COMPRA REALIZADA COM SUCESSO!*\n\nSeu pedido foi confirmado e o pagamento foi aprovado. 💜\n\n📦 Produto: {product}\n💰 Valor pago: R$ {price}\n👛 Saldo restante: R$ {balance}\n\n━━━━━━━━━━━━━━━━━━\n✅ Seu produto está sendo processado para entrega.\n\nObrigado por comprar na {store}! 🐶';

    const body = tpl
        .replace(/{product}/g, p.name)
        .replace(/{price}/g, money(p.price))
        .replace(/{balance}/g, money(freshUser.balance))
        .replace(/{store}/g, st.settings.storeName || 'DOGUINHA STORE');

    // Botão "Ativar produto" agora é URL direta (cta_url), sem interativo
    const buttons = [];
    if (p.activationLink) {
        buttons.push({ type: 'url', url: p.activationLink, text: '🔗 Ativar produto' });
    }
    buttons.push({ id: 'prod_creds_' + purchase.id, text: '🔐 Ver credenciais', type: 'reply' });
    buttons.push({ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' });

    try {
        await deps.waBridge.sendInteractive(jid, { body, buttons });
    } catch (e) {
        let fb = body + '\n\n';
        if (p.activationLink) fb += '🔗 Ativar: ' + p.activationLink + '\n';
        fb += '🔐 Credenciais: /cred ' + purchase.id + '\n🏠 Menu: menu';
        await deps.waBridge.sendText(jid, fb);
    }
}

// =========================================================
// 5) CREDENCIAIS EM LIST MESSAGE (IGUAL AO CATÁLOGO)
// =========================================================
async function sendProductCredentials(jid, user, purchaseId) {
    const st = getSt();
    const purchases = st.purchases || [];
    let purchase = purchaseId ? purchases.find(x => String(x.id) === String(purchaseId)) : null;
    if (!purchase) purchase = purchases.find(x => String(x.userId) === String(user.id));

    if (!purchase || String(purchase.userId) !== String(user.id)) {
        return deps.waBridge.sendText(jid, '❌ Credenciais não encontradas ou acesso negado.');
    }

    const listObj = {
        title: '🔐 Ver Credenciais',
        body: 'Produto: ' + (purchase.productName || '-') + '\n\nToque em um item para copiar:',
        footer: 'Toque para selecionar um item.',
        buttonText: '🔐 Abrir Credenciais',
        sections: [
            {
                title: 'Credenciais',
                rows: [
                    { id: 'cred_email_' + purchase.id, title: '📧 E-mail', description: purchase.email || '-' },
                    { id: 'cred_pass_' + purchase.id, title: '🔑 Senha', description: purchase.password || '-' }
                ]
            },
            {
                title: 'Navegação',
                rows: [
                    { id: 'main_menu', title: '🏠 Menu Principal', description: 'Voltar ao início' }
                ]
            }
        ]
    };

    const fallback =
        '🔐 *CREDENCIAIS DO PRODUTO*\n\n📦 Produto: ' + (purchase.productName || '-') +
        '\n\n📧 E-mail: ' + (purchase.email || '-') +
        '\n🔑 Senha: ' + (purchase.password || '-') +
        '\n\n⚠️ Mantenha seus dados de acesso em segurança.';

    await sendListSafe(jid, listObj, fallback);
}

async function sendSingleCredential(jid, user, kind, purchaseId) {
    const st = getSt();
    const purchases = st.purchases || [];
    const purchase = purchases.find(x => String(x.id) === String(purchaseId));
    if (!purchase || String(purchase.userId) !== String(user.id)) {
        return deps.waBridge.sendText(jid, '❌ Credencial não encontrada.');
    }
    if (kind === 'email') {
        await deps.waBridge.sendText(jid, '📧 E-mail:\n\n`' + (purchase.email || '-') + '`');
    } else {
        await deps.waBridge.sendText(jid, '🔑 Senha:\n\n`' + (purchase.password || '-') + '`');
    }
}

// =========================================================
// 6) ATIVAÇÃO (COMANDO /ativar FALLBACK)
// =========================================================
async function sendProductActivation(jid, user, purchaseId) {
    const st = getSt();
    const purchases = st.purchases || [];
    let purchase = purchaseId ? purchases.find(x => String(x.id) === String(purchaseId)) : null;
    if (!purchase) purchase = purchases.find(x => String(x.userId) === String(user.id));

    if (!purchase || String(purchase.userId) !== String(user.id)) {
        return deps.waBridge.sendText(jid, '❌ Pedido não encontrado ou acesso negado.');
    }

    if (!purchase.activationLink) {
        return deps.waBridge.sendText(jid, '❌ Link de ativação indisponível para este produto.');
    }

    await deps.waBridge.sendText(jid, '🔗 *Link de Ativação (' + purchase.productName + '):*\n\n' + purchase.activationLink);
}

// =========================================================
// 7) ROTEADOR DE BOTÕES
// =========================================================
async function handleCatalogButton(btnId, jid, user, msg) {
    if (!btnId || typeof btnId !== 'string') return false;

    if (['main_catalog', 'btn_catalog', 'main_premium', 'btn_premium'].includes(btnId)) {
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
            '❌ *OPERAÇÃO CANCELADA!*\n\nSua compra foi cancelada com sucesso.\nNenhum valor foi descontado da sua carteira.\n\n💰 Seu saldo permanece: R$ {balance}';
        const body = tpl.replace(/{balance}/g, money(user.balance));
        await deps.waBridge.sendText(jid, body);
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

    if (btnId.startsWith('cred_email_')) {
        await sendSingleCredential(jid, user, 'email', btnId.replace('cred_email_', ''));
        return true;
    }

    if (btnId.startsWith('cred_pass_')) {
        await sendSingleCredential(jid, user, 'pass', btnId.replace('cred_pass_', ''));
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

    const mCat = lower.match(/^\/cat\s+(\d+)$/);
    if (mCat) {
        await sendCatalog(jid, user, Math.max(0, parseInt(mCat[1], 10) - 1));
        return true;
    }

    const mProd = lower.match(/^\/p\s+(\d+)$/);
    if (mProd) {
        const st = getSt();
        const all = (st.products || []).filter(p => p.active !== false);
        const idx = parseInt(mProd[1], 10) - 1;
        if (idx >= 0 && idx < all.length) await sendProductDetails(jid, user, all[idx].id);
        else await deps.waBridge.sendText(jid, '❌ Produto não encontrado.');
        return true;
    }

    if (lower.startsWith('/ver ')) {
        await sendProductDetails(jid, user, text.slice(5).trim());
        return true;
    }

    if (lower.startsWith('/comprar ')) {
        await confirmProductPurchase(jid, user, text.slice(9).trim());
        return true;
    }

    if (lower.startsWith('/confirmar ')) {
        await executeProductPurchase(jid, user, text.slice(11).trim());
        return true;
    }

    if (lower === '/cancelar') {
        const st = getSt();
        const tpl = st.messages.purchaseCancel ||
            '❌ *OPERAÇÃO CANCELADA!*\n\nSua compra foi cancelada com sucesso.\nNenhum valor foi descontado da sua carteira.\n\n💰 Seu saldo permanece: R$ {balance}';
        await deps.waBridge.sendText(jid, tpl.replace(/{balance}/g, money(user.balance)));
        return true;
    }

    if (lower === '/cred' || lower === '/credenciais' || lower.startsWith('/cred ') || lower.startsWith('/credenciais ')) {
        const parts = text.split(/\s+/);
        await sendProductCredentials(jid, user, parts[1] || '');
        return true;
    }

    if (lower === '/ativar' || lower.startsWith('/ativar ')) {
        const parts = text.split(/\s+/);
        await sendProductActivation(jid, user, parts[1] || '');
        return true;
    }

    return false;
}

async function handleFlow2Message(msg, user, btnId) {
    const jid = msg.key.remoteJid;
    if (!jid) return false;

    if (btnId) {
        const handledBtn = await handleCatalogButton(btnId, jid, user, msg);
        if (handledBtn) return true;
    }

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
