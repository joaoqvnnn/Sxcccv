const { Markup } = require('telegraf');
const fs = require('fs');
const db = require('./db');

function isAdmin(ctx) {
    const id = String(ctx.from?.id || '');
    const st = db.getState();
    const list = (st.admins || []).map(String);
    return list.includes(id) || (process.env.ADMIN_CHAT_ID && id === String(process.env.ADMIN_CHAT_ID));
}

function money(v) {
    return db.fmtMoney(v);
}

function safeText(t) {
    return String(t || '');
}

function mainMenuKeyboard() {
    return Markup.inlineKeyboard([
        [Markup.button.callback('📊 Dashboard', 'adm_dash'), Markup.button.callback('👥 Gerenciar Usuários', 'adm_users')],
        [Markup.button.callback('🛍️ Gerenciar Produtos', 'adm_products'), Markup.button.callback('📦 Gerenciar Estoque', 'adm_stock')],
        [Markup.button.callback('💬 Mensagens e Botões', 'adm_msgs'), Markup.button.callback('💳 PIX / Pagamentos (Painel 2)', 'adm2_home')],
        [Markup.button.callback('📢 Grupo / Canal / Links', 'adm_channels'), Markup.button.callback('👮 Administradores', 'adm_admins')],
        [Markup.button.callback('💾 Backup e Logs', 'adm_backup'), Markup.button.callback('📡 Status / WhatsApp', 'adm_status')]
    ]);
}

function backKeyboard(target = 'adm_home') {
    return Markup.inlineKeyboard([[Markup.button.callback('⬅️ Voltar', target)]]);
}

function homeKeyboard() {
    return Markup.inlineKeyboard([[Markup.button.callback('🏠 Painel Principal', 'adm_home')]]);
}

function forceReply() {
    return { reply_markup: { force_reply: true, selective: true } };
}

// Rótulos de todas as mensagens editáveis
const MSG_LABELS = {
    lock: '🔒 Bloqueio (Canal/Grupo)',
    lockFooter: '🔒 Rodapé do Bloqueio',
    unlocked: '✅ Acesso Liberado',
    welcome: '🎉 Boas-Vindas (Menu Principal)',
    pixMenu: '💸 Menu de Opções PIX',
    pixCustomAsk: '⌨️ Pergunta Valor Personalizado',
    pixCancel: '❌ Recarga Cancelada',
    pixGenerating: '⏳ Gerando Pagamento',
    pixDetails: '🧾 Detalhes do PIX / QR',
    pixPending: '⚠️ PIX Pendente',
    pixReminder: '🔔 Lembrete de PIX',
    pixLimitMin: '⚠️ Valor Abaixo do Mínimo',
    pixLimitMax: '⚠️ Valor Acima do Máximo',
    pixApproved: '✅ PIX Aprovado',
    insufficientBalance: '❌ Saldo Insuficiente',
    productDetails: '🛍️ Detalhes do Produto',
    purchaseConfirm: '🛒 Confirmação de Compra',
    purchaseCancel: '❌ Compra Cancelada',
    purchaseSuccess: '🎉 Compra Realizada',
    credentials: '🔐 Credenciais do Produto',
    supportText: '🆘 Central de Atendimento',
    floodBlock: '🚫 Bloqueio Antiflood',
    account: '👤 Minha Conta',
    associate: '🤝 Área de Associados',
    convertConfirm: '💰 Confirmar Conversão',
    convertSuccess: '🎉 Conversão Realizada',
    convertCancel: '❌ Conversão Cancelada',
    maintenanceText: '🛠️ Aviso de Manutenção'
};

function renderUserDetail(user) {
    const st = db.getState();
    const buys = (st.purchases || []).filter(p => String(p.userId) === String(user.id));
    const pays = (st.payments || []).filter(p => String(p.userId) === String(user.id));
    const txs = (st.transactions || []).filter(t => String(t.userId) === String(user.id));
    const totalSpent = buys.reduce((a, b) => a + Number(b.price || 0), 0);

    const text =
        `👤 *USUÁRIO:* ${user.name}\n` +
        `🆔 ID: \`${user.id}\`\n` +
        `📱 Número: ${user.number}\n` +
        `💰 Saldo: *R$ ${money(user.balance)}*\n` +
        `💎 Bônus: *R$ ${money(user.bonus)}*\n` +
        `🚫 Banido: *${user.banned ? 'Sim' : 'Não'}*\n` +
        `📢 Indicador: ${user.referrer || '-'}\n` +
        `🛒 Compras: *${buys.length}* | Gasto: *R$ ${money(totalSpent)}*\n` +
        `💳 PIX gerados: *${pays.length}* | Movimentações: *${txs.length}*`;

    const kb = Markup.inlineKeyboard([
        [Markup.button.callback('➕ Add Saldo', `adm_u_bal_${user.id}`), Markup.button.callback('➖ Rem Saldo', `adm_u_rbal_${user.id}`)],
        [Markup.button.callback('💎 Add Bônus', `adm_u_bon_${user.id}`), Markup.button.callback('➖ Rem Bônus', `adm_u_rbon_${user.id}`)],
        [Markup.button.callback('🛒 Compras', `adm_u_buys_${user.id}`), Markup.button.callback('🧾 Extrato', `adm_u_hist_${user.id}`)],
        [Markup.button.callback(user.banned ? '✅ Desbanir' : '🚫 Banir', `adm_u_ban_${user.id}`)],
        [Markup.button.callback('⬅️ Voltar aos Usuários', 'adm_users')]
    ]);
    return { text, kb };
}

function registerAdminPanel1(bot, waBridge) {
    const stateMap = {};

    async function showHome(ctx) {
        const st = db.getState();
        const activeProducts = (st.products || []).filter(p => p.active).length;
        const availableStock = (st.inventory || []).filter(i => !i.sold).length;
        const text =
            `⚙️ *ADMIN — ${st.settings.storeName}*\n\n` +
            `👥 Usuários: *${Object.keys(st.users || {}).length}*\n` +
            `🛍️ Produtos ativos: *${activeProducts}/${(st.products || []).length}*\n` +
            `📦 Credenciais em estoque: *${availableStock}*\n` +
            `🛠️ Manutenção: *${st.settings.maintenance ? 'ATIVADA' : 'Desativada'}*\n` +
            `📡 WhatsApp: *${waBridge?.getStatus()?.connected ? '✅ Conectado' : '❌ Desconectado'}*\n\n` +
            `Escolha uma opção abaixo:`;

        const kb = mainMenuKeyboard();
        if (ctx.callbackQuery) {
            await ctx.editMessageText(text, { parse_mode: 'Markdown', ...kb })
                .catch(() => ctx.reply(text, { parse_mode: 'Markdown', ...kb }));
        } else {
            await ctx.reply(text, { parse_mode: 'Markdown', ...kb });
        }
    }

    bot.start(async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = null;
        await showHome(ctx);
    });

    bot.command('admin', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.reply('⛔ Acesso negado.');
        stateMap[ctx.from.id] = null;
        await showHome(ctx);
    });

    bot.action('adm_home', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.answerCbQuery('Negado');
        stateMap[ctx.from.id] = null;
        await showHome(ctx);
    });

    // ================= DASHBOARD =================
    bot.action('adm_dash', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const now = Date.now();
        const d = new Date();
        const startDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
        const startMonth = new Date(d.getFullYear(), d.getMonth(), 1).getTime();

        const payments = st.payments || [];
        const purchases = st.purchases || [];
        const users = Object.values(st.users || {});
        const stock = (st.inventory || []).filter(i => !i.sold);

        const paidPix = payments.filter(p => p.status === 'approved');
        const pixToday = paidPix.filter(p => Number(p.approvedAt || p.createdAt) >= startDay);
        const pixTotalVal = paidPix.reduce((a, b) => a + Number(b.amount || 0), 0);
        const pixTodayVal = pixToday.reduce((a, b) => a + Number(b.amount || 0), 0);

        const salesToday = purchases.filter(p => Number(p.createdAt) >= startDay);
        const revToday = salesToday.reduce((a, b) => a + Number(b.price || 0), 0);
        const revMonth = purchases
            .filter(p => Number(p.createdAt) >= startMonth)
            .reduce((a, b) => a + Number(b.price || 0), 0);
        const revTotal = purchases.reduce((a, b) => a + Number(b.price || 0), 0);

        const totalBalance = users.reduce((a, b) => a + Number(b.balance || 0), 0);
        const totalBonus = users.reduce((a, b) => a + Number(b.bonus || 0), 0);

        const text =
            `📊 *DASHBOARD — ${st.settings.storeName}*\n\n` +
            `👥 *Usuários registrados:* ${users.length}\n` +
            `💸 *PIX hoje:* R$ ${money(pixTodayVal)} (${pixToday.length} cobranças)\n` +
            `💳 *PIX total aprovado:* R$ ${money(pixTotalVal)} (${paidPix.length})\n` +
            `🛒 *Vendas hoje:* ${salesToday.length}\n` +
            `💰 *Receita do dia:* R$ ${money(revToday)}\n` +
            `📅 *Receita mensal:* R$ ${money(revMonth)}\n` +
            `🏆 *Receita total:* R$ ${money(revTotal)}\n` +
            `📦 *Total de vendas:* ${purchases.length}\n` +
            `📦 *Estoque disponível:* ${stock.length} itens\n` +
            `👛 *Saldo em carteiras:* R$ ${money(totalBalance)}\n` +
            `💎 *Bônus acumulados:* R$ ${money(totalBonus)}\n` +
            `🗄️ *Banco:* ${db.hasPostgres() ? 'PostgreSQL ✅' : 'JSON Local ⚠️'}`;

        await ctx.editMessageText(text, { parse_mode: 'Markdown', ...homeKeyboard() })
            .catch(() => ctx.reply(text, { parse_mode: 'Markdown', ...homeKeyboard() }));
    });

    // ================= GERENCIAR USUÁRIOS =================
    bot.action('adm_users', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const users = Object.values(st.users || {});
        const banned = users.filter(u => u.banned).length;
        const text =
            `👥 *GERENCIAR USUÁRIOS*\n\n` +
            `Total cadastrados: *${users.length}*\n` +
            `Banidos: *${banned}*\n\n` +
            `Escolha uma ação:`;

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('🔍 Pesquisar Usuário', 'adm_user_search')],
            [Markup.button.callback('📋 Últimos 10 Usuários', 'adm_user_recent')],
            [Markup.button.callback('🚫 Lista de Banidos', 'adm_user_banned')],
            [Markup.button.callback('⬅️ Voltar', 'adm_home')]
        ]);
        await ctx.editMessageText(text, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action('adm_user_search', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'user_search' };
        await ctx.answerCbQuery();
        await ctx.reply('🔍 Envie o *ID, número ou nome* do usuário:', { parse_mode: 'Markdown', ...forceReply() });
    });

    bot.action('adm_user_recent', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const list = Object.values(st.users || {}).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 10);
        if (!list.length) return ctx.answerCbQuery('Nenhum usuário ainda');
        const rows = list.map(u => [
            Markup.button.callback(`👤 ${u.name} (${u.number}) — R$ ${money(u.balance)}`, `adm_u_view_${u.id}`)
        ]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm_users')]);
        await ctx.editMessageText('📋 *ÚLTIMOS 10 USUÁRIOS*\n\nClique para gerenciar:', {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard(rows)
        }).catch(() => {});
    });

    bot.action('adm_user_banned', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const list = Object.values(st.users || {}).filter(u => u.banned).slice(0, 15);
        if (!list.length) return ctx.answerCbQuery('Nenhum usuário banido');
        const rows = list.map(u => [
            Markup.button.callback(`🚫 ${u.name} (${u.number})`, `adm_u_view_${u.id}`)
        ]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm_users')]);
        await ctx.editMessageText('🚫 *USUÁRIOS BANIDOS*', {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard(rows)
        }).catch(() => {});
    });

    bot.action(/^adm_u_view_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const uid = ctx.match[1];
        const u = db.getState().users[uid];
        if (!u) return ctx.answerCbQuery('Não encontrado');
        const r = renderUserDetail(u);
        await ctx.editMessageText(r.text, { parse_mode: 'Markdown', ...r.kb }).catch(() => ctx.reply(r.text, { parse_mode: 'Markdown', ...r.kb }));
    });

    bot.action(/^adm_u_ban_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const uid = ctx.match[1];
        const u = db.getState().users[uid];
        if (!u) return ctx.answerCbQuery('Não encontrado');
        u.banned = !u.banned;
        db.save();
        db.logAudit(ctx.from.id, u.banned ? 'BAN_USER' : 'UNBAN_USER', uid);
        const r = renderUserDetail(u);
        await ctx.editMessageText(r.text + `\n\n🚫 Status: *${u.banned ? 'BANIDO' : 'LIBERADO'}*`, {
            parse_mode: 'Markdown',
            ...r.kb
        }).catch(() => {});
        await ctx.answerCbQuery(u.banned ? 'Banido' : 'Desbanido');
    });

    bot.action(/^adm_u_buys_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const uid = ctx.match[1];
        const st = db.getState();
        const buys = (st.purchases || []).filter(p => String(p.userId) === String(uid)).slice(-10).reverse();
        let txt = `🛒 *COMPRAS DO USUÁRIO ${uid}* (${buys.length})\n\n`;
        if (!buys.length) txt += 'Nenhuma compra registrada.';
        buys.forEach(b => {
            txt += `• *${b.productName}* — R$ ${money(b.price)} — ${new Date(b.createdAt).toLocaleString('pt-BR')}\n`;
        });
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...backKeyboard(`adm_u_view_${uid}`) }).catch(() => {});
    });

    bot.action(/^adm_u_hist_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const uid = ctx.match[1];
        const st = db.getState();
        const txs = (st.transactions || []).filter(t => String(t.userId) === String(uid)).slice(-15).reverse();
        let txt = `🧾 *EXTRATO DO USUÁRIO ${uid}* (${txs.length})\n\n`;
        if (!txs.length) txt += 'Nenhuma movimentação registrada.';
        txs.forEach(t => {
            txt += `• [${t.type}] R$ ${money(t.amount)} — ${t.description} (${new Date(t.createdAt).toLocaleString('pt-BR')})\n`;
        });
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...backKeyboard(`adm_u_view_${uid}`) }).catch(() => {});
    });

    const userPrompts = {
        adm_u_bal: { action: 'user_add_bal', msg: (id) => `💰 Envie o valor para *ADICIONAR* ao saldo de \`${id}\`:` },
        adm_u_rbal: { action: 'user_rem_bal', msg: (id) => `➖ Envie o valor para *REMOVER* do saldo de \`${id}\`:` },
        adm_u_bon: { action: 'user_add_bon', msg: (id) => `💎 Envie o valor de *BÔNUS* para adicionar em \`${id}\`:` },
        adm_u_rbon: { action: 'user_rem_bon', msg: (id) => `➖ Envie o valor de *BÔNUS* para remover de \`${id}\`:` }
    };

    for (const [prefix, info] of Object.entries(userPrompts)) {
        bot.action(new RegExp(`^${prefix}_(.+)$`), async (ctx) => {
            if (!isAdmin(ctx)) return;
            const uid = ctx.match[1];
            if (!db.getState().users[uid]) return ctx.answerCbQuery('Usuário não encontrado');
            stateMap[ctx.from.id] = { action: info.action, uid };
            await ctx.answerCbQuery();
            await ctx.reply(info.msg(uid), { parse_mode: 'Markdown', ...forceReply() });
        });
    }

    // ================= GERENCIAR PRODUTOS =================
    bot.action('adm_products', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const products = st.products || [];
        let txt = `🛍️ *GERENCIAR PRODUTOS (${products.length})*\n\n`;
        const rows = [];
        for (const p of products) {
            const stock = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
            const sales = (st.purchases || []).filter(b => String(b.productId) === String(p.id)).length;
            txt += `• *${p.name}* — R$ ${money(p.price)} | Estoque: ${stock} | Vendas: ${sales} | ${p.active ? '✅' : '❌'}\n`;
            rows.push([Markup.button.callback(`✏️ ${p.name.slice(0, 24)}`, `adm_prod_${p.id}`)]);
        }
        rows.push([Markup.button.callback('➕ Criar Produto', 'adm_prod_new'), Markup.button.callback('⬅️ Voltar', 'adm_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) })
            .catch(() => ctx.reply(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }));
    });

    bot.action('adm_prod_new', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'prod_create' };
        await ctx.answerCbQuery();
        await ctx.reply(
            '➕ *NOVO PRODUTO*\n\nEnvie no formato:\n`Nome | Descrição | Preço | Categoria | Link de Ativação | URL da Imagem(opcional)`',
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    bot.action(/^adm_prod_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const pid = ctx.match[1];
        if (['new'].includes(pid)) return;
        const st = db.getState();
        const p = (st.products || []).find(x => String(x.id) === String(pid));
        if (!p) return ctx.answerCbQuery('Produto não encontrado');
        const stock = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
        const sales = (st.purchases || []).filter(b => String(b.productId) === String(p.id)).length;
        const rev = (st.purchases || [])
            .filter(b => String(b.productId) === String(p.id))
            .reduce((a, b) => a + Number(b.price || 0), 0);

        const txt =
            `✏️ *EDITAR PRODUTO*\n\n` +
            `🆔 ID: \`${p.id}\`\n` +
            `📦 Nome: *${p.name}*\n` +
            `📝 Descrição: ${p.description || '-'}\n` +
            `💰 Preço: *R$ ${money(p.price)}*\n` +
            `🏷 Categoria: ${p.category || '-'}\n` +
            `🔗 Ativação: ${p.activationLink || '-'}\n` +
            `🖼️ Imagem: ${p.imageUrl || '-'}\n` +
            `📦 Estoque disponível: *${stock}*\n` +
            `🛒 Vendas: *${sales}* | Receita: *R$ ${money(rev)}*\n` +
            `Status: *${p.active ? 'Ativo ✅' : 'Inativo ❌'}*`;

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('✏️ Editar Dados', `adm_prod_edit_${p.id}`), Markup.button.callback(p.active ? '❌ Desativar' : '✅ Ativar', `adm_prod_tog_${p.id}`)],
            [Markup.button.callback('✏️ Editar Preço', `adm_prod_price_${p.id}`), Markup.button.callback('🗑️ Excluir Produto', `adm_prod_del_${p.id}`)],
            [Markup.button.callback('⬅️ Voltar', 'adm_products')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action(/^adm_prod_tog_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const p = (db.getState().products || []).find(x => String(x.id) === String(ctx.match[1]));
        if (!p) return ctx.answerCbQuery('Não encontrado');
        p.active = !p.active;
        db.save();
        db.logAudit(ctx.from.id, 'TOGGLE_PRODUCT', p.id);
        await ctx.answerCbQuery(p.active ? 'Ativado' : 'Desativado');
        await ctx.editMessageText(`✅ Produto *${p.name}* agora está *${p.active ? 'ATIVO' : 'INATIVO'}*.`, {
            parse_mode: 'Markdown',
            ...backKeyboard(`adm_prod_${p.id}`)
        });
    });

    bot.action(/^adm_prod_price_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'prod_price', pid: ctx.match[1] };
        await ctx.answerCbQuery();
        await ctx.reply('💰 Envie o novo preço do produto (ex: 19,90):', forceReply());
    });

    bot.action(/^adm_prod_edit_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'prod_edit', pid: ctx.match[1] };
        await ctx.answerCbQuery();
        await ctx.reply(
            '✏️ Envie os novos dados no formato:\n`Nome | Descrição | Preço | Categoria | Link de Ativação | URL da Imagem`',
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    bot.action(/^adm_prod_del_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const pid = ctx.match[1];
        const st = db.getState();
        st.products = (st.products || []).filter(p => String(p.id) !== String(pid));
        st.inventory = (st.inventory || []).filter(i => String(i.productId) !== String(pid));
        db.save();
        db.logAudit(ctx.from.id, 'DELETE_PRODUCT', pid);
        await ctx.answerCbQuery('Produto excluído');
        await ctx.editMessageText('🗑️ Produto removido com sucesso.', backKeyboard('adm_products'));
    });

    // ================= GERENCIAR ESTOQUE =================
    bot.action('adm_stock', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const products = st.products || [];
        const rows = products.map(p => {
            const count = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
            return [Markup.button.callback(`📦 ${p.name} (${count} disp.)`, `adm_stk_${p.id}`)];
        });
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm_home')]);
        const txt = `📦 *GERENCIAR ESTOQUE*\n\nSelecione um produto para gerenciar as credenciais:`;
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) })
            .catch(() => ctx.reply(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }));
    });

    bot.action(/^adm_stk_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const pid = ctx.match[1];
        const st = db.getState();
        const p = (st.products || []).find(x => String(x.id) === String(pid));
        if (!p) return ctx.answerCbQuery('Produto não encontrado');
        const items = (st.inventory || []).filter(i => String(i.productId) === String(pid) && !i.sold);
        let txt = `📦 *ESTOQUE — ${p.name}*\nDisponíveis: *${items.length}*\n\n`;
        items.slice(0, 10).forEach((it, idx) => {
            txt += `${idx + 1}. 📧 \`${it.email}\` | 🔑 \`${it.password}\`\n`;
        });
        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('➕ Adicionar Estoque', `adm_stk_add_${pid}`), Markup.button.callback('🗑️ Limpar Estoque', `adm_stk_clear_${pid}`)],
            [Markup.button.callback('⬅️ Voltar', 'adm_stock')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action(/^adm_stk_add_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'stock_add', pid: ctx.match[1] };
        await ctx.answerCbQuery();
        await ctx.reply('➕ Envie uma ou mais linhas no formato:\n`email | senha`', { parse_mode: 'Markdown', ...forceReply() });
    });

    bot.action(/^adm_stk_clear_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const pid = ctx.match[1];
        const st = db.getState();
        st.inventory = (st.inventory || []).filter(i => !(String(i.productId) === String(pid) && !i.sold));
        db.save();
        db.logAudit(ctx.from.id, 'CLEAR_STOCK', pid);
        await ctx.answerCbQuery('Estoque limpo');
        await ctx.editMessageText('🗑️ Estoque disponível removido.', backKeyboard(`adm_stk_${pid}`));
    });

    // ================= MENSAGENS E BOTÕES =================
    bot.action('adm_msgs', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const keys = Object.keys(MSG_LABELS);
        const rows = [];
        for (let i = 0; i < keys.length; i += 2) {
            const k1 = keys[i], k2 = keys[i + 1];
            const row = [Markup.button.callback(MSG_LABELS[k1], `adm_msg_${k1}`)];
            if (k2) row.push(Markup.button.callback(MSG_LABELS[k2], `adm_msg_${k2}`));
            rows.push(row);
        }
        rows.push([Markup.button.callback('🔘 Editar Botões do Menu', 'adm_btns_main'), Markup.button.callback('🔒 Editar Botões Bloqueio', 'adm_btns_lock')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm_home')]);
        const txt = `💬 *EDITAR MENSAGENS E BOTÕES*\n\nSelecione o que deseja personalizar:`;
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) })
            .catch(() => ctx.reply(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }));
    });

    for (const key of Object.keys(MSG_LABELS)) {
        bot.action(`adm_msg_${key}`, async (ctx) => {
            if (!isAdmin(ctx)) return;
            stateMap[ctx.from.id] = { action: 'edit_msg', key };
            await ctx.answerCbQuery();
            const cur = db.getState().messages[key] || '';
            await ctx.reply(
                `✏️ *Editando:* ${MSG_LABELS[key]}\n\nAtual:\n\`\`\`\n${cur}\n\`\`\`\n\nEnvie o novo texto (use *negrito*, _itálico_ e emojis):`,
                { parse_mode: 'Markdown', ...forceReply() }
            );
        });
    }

    function renderButtonsEditor(section, ctx) {
        const st = db.getState();
        const list = (st.buttons && st.buttons[section]) || [];
        const title = section === 'main' ? '🔘 *BOTÕES DO MENU PRINCIPAL*' : '🔒 *BOTÕES DA TELA DE BLOQUEIO*';
        let txt = `${title} (${list.length})\n\n`;
        const rows = [];
        list.forEach((b, i) => {
            txt += `${i + 1}. *${b.text}* [${b.type}: ${b.value}]\n`;
            rows.push([
                Markup.button.callback(`✏️ Texto ${i + 1}`, `adm_btn_txt_${section}_${i}`),
                Markup.button.callback(`⚙️ Ação ${i + 1}`, `adm_btn_act_${section}_${i}`)
            ]);
            rows.push([
                Markup.button.callback(`⬆️ Subir ${i + 1}`, `adm_btn_up_${section}_${i}`),
                Markup.button.callback(`⬇️ Descer ${i + 1}`, `adm_btn_dn_${section}_${i}`),
                Markup.button.callback(`🗑️ Excluir`, `adm_btn_del_${section}_${i}`)
            ]);
        });
        rows.push([Markup.button.callback('➕ Adicionar Botão', `adm_btn_add_${section}`)]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm_msgs')]);
        return { txt, kb: Markup.inlineKeyboard(rows) };
    }

    bot.action('adm_btns_main', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const r = renderButtonsEditor('main', ctx);
        await ctx.editMessageText(r.txt, { parse_mode: 'Markdown', ...r.kb }).catch(() => {});
    });

    bot.action('adm_btns_lock', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const r = renderButtonsEditor('lock', ctx);
        await ctx.editMessageText(r.txt, { parse_mode: 'Markdown', ...r.kb }).catch(() => {});
    });

    bot.action(/^adm_btn_txt_(main|lock)_(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const section = ctx.match[1], idx = Number(ctx.match[2]);
        stateMap[ctx.from.id] = { action: 'edit_btn_text', section, idx };
        await ctx.answerCbQuery();
        await ctx.reply('✏️ Envie o novo texto para este botão:', forceReply());
    });

    bot.action(/^adm_btn_act_(main|lock)_(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const section = ctx.match[1], idx = Number(ctx.match[2]);
        stateMap[ctx.from.id] = { action: 'edit_btn_act', section, idx };
        await ctx.answerCbQuery();
        await ctx.reply(
            '⚙️ Envie a nova ação no formato:\n`tipo | valor`\n\nTipos: `reply` (id interno) ou `url` (link)\nEx: `url | https://whatsapp.com/channel/...`',
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    bot.action(/^adm_btn_up_(main|lock)_(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const section = ctx.match[1], idx = Number(ctx.match[2]);
        const list = db.getState().buttons[section];
        if (idx > 0) {
            [list[idx - 1], list[idx]] = [list[idx], list[idx - 1]];
            db.save();
            db.logAudit(ctx.from.id, 'REORDER_BUTTON', `${section}:${idx}->${idx - 1}`);
        }
        await ctx.answerCbQuery('Movido');
        const r = renderButtonsEditor(section, ctx);
        await ctx.editMessageText(r.txt, { parse_mode: 'Markdown', ...r.kb }).catch(() => {});
    });

    bot.action(/^adm_btn_dn_(main|lock)_(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const section = ctx.match[1], idx = Number(ctx.match[2]);
        const list = db.getState().buttons[section];
        if (idx < list.length - 1) {
            [list[idx + 1], list[idx]] = [list[idx], list[idx + 1]];
            db.save();
            db.logAudit(ctx.from.id, 'REORDER_BUTTON', `${section}:${idx}->${idx + 1}`);
        }
        await ctx.answerCbQuery('Movido');
        const r = renderButtonsEditor(section, ctx);
        await ctx.editMessageText(r.txt, { parse_mode: 'Markdown', ...r.kb }).catch(() => {});
    });

    bot.action(/^adm_btn_del_(main|lock)_(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const section = ctx.match[1], idx = Number(ctx.match[2]);
        db.getState().buttons[section].splice(idx, 1);
        db.save();
        db.logAudit(ctx.from.id, 'DELETE_BUTTON', `${section}:${idx}`);
        await ctx.answerCbQuery('Removido');
        const r = renderButtonsEditor(section, ctx);
        await ctx.editMessageText(r.txt, { parse_mode: 'Markdown', ...r.kb }).catch(() => {});
    });

    bot.action(/^adm_btn_add_(main|lock)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const section = ctx.match[1];
        stateMap[ctx.from.id] = { action: 'add_btn', section };
        await ctx.answerCbQuery();
        await ctx.reply(
            '➕ Envie o botão no formato:\n`Texto do Botão | tipo | valor`\n\nEx: `🎁 Promoções | reply | btn_promo`\nOu: `📢 Canal | url | https://whatsapp.com/channel/...`',
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    // ================= GRUPO / CANAL / LINKS =================
    bot.action('adm_channels', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const s = db.getState().settings;
        const txt =
            `📢 *GRUPO, CANAL E LINKS OFICIAIS*\n\n` +
            `📢 Link do Canal: ${s.channelLink || '-'}\n` +
            `🆔 JID do Canal: \`${s.channelJid || '-'}\`\n\n` +
            `👥 Link do Grupo: ${s.groupLink || '-'}\n` +
            `🆔 JID do Grupo: \`${s.groupJid || '-'}\`\n\n` +
            `🔔 Grupo de Notificações: \`${s.notifyGroupJid || '-'}\`\n` +
            `📣 Canal de Notificações: \`${s.notifyChannelJid || '-'}\`\n` +
            `🔗 Link do Bot Telegram: ${s.telegramLink || '-'}\n` +
            `🆘 Link do Suporte: ${s.supportLink || '-'}`;

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('📢 Link Canal', 'adm_set_chlink'), Markup.button.callback('🆔 JID Canal', 'adm_set_chjid')],
            [Markup.button.callback('👥 Link Grupo', 'adm_set_grlink'), Markup.button.callback('🆔 JID Grupo', 'adm_set_grjid')],
            [Markup.button.callback('🔔 Grupo Notif.', 'adm_set_notgr'), Markup.button.callback('📣 Canal Notif.', 'adm_set_notch')],
            [Markup.button.callback('🔗 Telegram Link', 'adm_set_tglink'), Markup.button.callback('🆘 Suporte Link', 'adm_set_suplink')],
            [Markup.button.callback('⬅️ Voltar', 'adm_home')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    const channelFields = {
        adm_set_chlink: { action: 'set_setting', key: 'channelLink', label: '📢 Link do Canal' },
        adm_set_chjid: { action: 'set_setting', key: 'channelJid', label: '🆔 JID do Canal (@newsletter ou @g.us)' },
        adm_set_grlink: { action: 'set_setting', key: 'groupLink', label: '👥 Link do Grupo' },
        adm_set_grjid: { action: 'set_setting', key: 'groupJid', label: '🆔 JID do Grupo (@g.us)' },
        adm_set_notgr: { action: 'set_setting', key: 'notifyGroupJid', label: '🔔 JID do Grupo de Notificações' },
        adm_set_notch: { action: 'set_setting', key: 'notifyChannelJid', label: '📣 JID do Canal de Notificações' },
        adm_set_tglink: { action: 'set_setting', key: 'telegramLink', label: '🔗 Link do Bot Telegram' },
        adm_set_suplink: { action: 'set_setting', key: 'supportLink', label: '🆘 Link do Suporte' }
    };

    for (const [act, info] of Object.entries(channelFields)) {
        bot.action(act, async (ctx) => {
            if (!isAdmin(ctx)) return;
            stateMap[ctx.from.id] = { action: info.action, key: info.key, label: info.label };
            await ctx.answerCbQuery();
            await ctx.reply(`✏️ Envie o novo valor para *${info.label}*:`, { parse_mode: 'Markdown', ...forceReply() });
        });
    }

    // ================= ADMINISTRADORES =================
    bot.action('adm_admins', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const list = (st.admins || []).map(String);
        let txt = `👮 *ADMINISTRADORES*\n\n`;
        list.forEach((id, i) => {
            txt += `${i + 1}. \`${id}\` ${id === String(process.env.ADMIN_CHAT_ID) ? '(Principal 👑)' : ''}\n`;
        });
        const rows = [[Markup.button.callback('➕ Adicionar Admin', 'adm_admin_add')]];
        if (list.length > 1) {
            rows.push([Markup.button.callback('➖ Remover Admin Secundário', 'adm_admin_rem')]);
        }
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm_admin_add', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'admin_add' };
        await ctx.answerCbQuery();
        await ctx.reply('👮 Envie o *Telegram ID* do novo administrador:', { parse_mode: 'Markdown', ...forceReply() });
    });

    bot.action('adm_admin_rem', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'admin_rem' };
        await ctx.answerCbQuery();
        await ctx.reply('➖ Envie o *Telegram ID* do administrador a remover:', { parse_mode: 'Markdown', ...forceReply() });
    });

    // ================= BACKUP, LOGS E SISTEMA =================
    bot.action('adm_backup', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const text =
            `💾 *BACKUP, LOGS E SISTEMA*\n\n` +
            `🧾 Logs de auditoria: *${(st.audit_logs || []).length}*\n` +
            `🛠️ Manutenção: *${st.settings.maintenance ? 'ATIVADA' : 'Desativada'}*\n` +
            `🗄️ Banco: *${db.hasPostgres() ? 'PostgreSQL ✅' : 'JSON Local ⚠️'}*`;

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('📤 Exportar Backup JSON', 'adm_backup_export')],
            [Markup.button.callback('🧾 Ver Últimos Logs', 'adm_logs_view')],
            [Markup.button.callback(st.settings.maintenance ? '✅ Desativar Manutenção' : '🛠️ Ativar Manutenção', 'adm_toggle_maint')],
            [Markup.button.callback('⬅️ Voltar', 'adm_home')]
        ]);
        await ctx.editMessageText(text, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action('adm_backup_export', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const data = JSON.stringify(db.getState(), null, 2);
        await ctx.answerCbQuery('Gerando backup...');
        await ctx.replyWithDocument(
            { source: Buffer.from(data, 'utf8'), filename: `backup_doguinha_${Date.now()}.json` },
            { caption: '💾 Backup gerado com sucesso.' }
        );
    });

    bot.action('adm_logs_view', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const logs = (db.getState().audit_logs || []).slice(0, 15);
        let txt = `🧾 *ÚLTIMOS LOGS DE AUDITORIA*\n\n`;
        if (!logs.length) txt += 'Nenhum log registrado.';
        logs.forEach(l => {
            txt += `• [${new Date(l.createdAt).toLocaleString('pt-BR')}] Admin \`${l.adminId}\` — *${l.action}*: ${l.details}\n`;
        });
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...backKeyboard('adm_backup') }).catch(() => {});
    });

    bot.action('adm_toggle_maint', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        st.settings.maintenance = !st.settings.maintenance;
        db.save();
        db.logAudit(ctx.from.id, 'TOGGLE_MAINTENANCE', String(st.settings.maintenance));
        await ctx.answerCbQuery(st.settings.maintenance ? 'Manutenção ON' : 'Manutenção OFF');
        await ctx.editMessageText(
            `🛠️ Manutenção agora está *${st.settings.maintenance ? 'ATIVADA' : 'DESATIVADA'}*.`,
            { parse_mode: 'Markdown', ...backKeyboard('adm_backup') }
        );
    });

    // ================= STATUS / WHATSAPP =================
    bot.action('adm_status', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const info = waBridge ? waBridge.getStatus() : { connected: false };
        const txt =
            `📡 *STATUS DO SISTEMA*\n\n` +
            `WhatsApp: *${info.connected ? '✅ Conectado' : '❌ Desconectado'}*\n` +
            `ID: \`${info.id || '-'}\`\n` +
            `Banco: *${db.hasPostgres() ? 'PostgreSQL ✅' : 'JSON Local ⚠️'}*\n` +
            `Servidor: Online ✅`;

        const rows = [];
        if (waBridge && typeof waBridge.requestPair === 'function') {
            rows.push([Markup.button.callback('🔑 Parear WhatsApp', 'adm_wa_pair')]);
        }
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    if (waBridge && typeof waBridge.requestPair === 'function') {
        bot.action('adm_wa_pair', async (ctx) => {
            if (!isAdmin(ctx)) return;
            stateMap[ctx.from.id] = { action: 'wa_pair_phone' };
            await ctx.answerCbQuery();
            await ctx.reply('📱 Envie o número com DDI (apenas dígitos) para gerar o código:', forceReply());
        });
    }

    // ================= LISTENER DE TEXTO (FORCE REPLY) =================
    bot.on('text', async (ctx, next) => {
        if (!isAdmin(ctx)) return next();
        const stt = stateMap[ctx.from.id];
        if (!stt) return next();

        const txt = ctx.message.text.trim();
        const st = db.getState();

        if (stt.action === 'user_search') {
            stateMap[ctx.from.id] = null;
            const q = txt.toLowerCase();
            const u = Object.values(st.users || {}).find(x =>
                String(x.id).toLowerCase().includes(q) ||
                String(x.number).toLowerCase().includes(q) ||
                String(x.name).toLowerCase().includes(q)
            );
            if (!u) return ctx.reply('❌ Usuário não encontrado.', homeKeyboard());
            const r = renderUserDetail(u);
            return ctx.reply(r.text, { parse_mode: 'Markdown', ...r.kb });
        }

        if (['user_add_bal', 'user_rem_bal', 'user_add_bon', 'user_rem_bon'].includes(stt.action)) {
            stateMap[ctx.from.id] = null;
            const val = parseFloat(txt.replace(',', '.'));
            if (isNaN(val) || val <= 0) return ctx.reply('❌ Valor inválido.', homeKeyboard());
            const u = st.users[stt.uid];
            if (!u) return ctx.reply('Usuário não encontrado.', homeKeyboard());

            if (stt.action === 'user_add_bal') {
                u.balance = Number((Number(u.balance) + val).toFixed(2));
                db.logAudit(ctx.from.id, 'ADD_BALANCE', `${u.id} +${val}`);
            } else if (stt.action === 'user_rem_bal') {
                u.balance = Math.max(0, Number((Number(u.balance) - val).toFixed(2)));
                db.logAudit(ctx.from.id, 'REM_BALANCE', `${u.id} -${val}`);
            } else if (stt.action === 'user_add_bon') {
                u.bonus = Number((Number(u.bonus) + val).toFixed(2));
                db.logAudit(ctx.from.id, 'ADD_BONUS', `${u.id} +${val}`);
            } else {
                u.bonus = Math.max(0, Number((Number(u.bonus) - val).toFixed(2)));
                db.logAudit(ctx.from.id, 'REM_BONUS', `${u.id} -${val}`);
            }
            db.save();
            const r = renderUserDetail(u);
            return ctx.reply(`✅ Operação realizada!\n\n` + r.text, { parse_mode: 'Markdown', ...r.kb });
        }

        if (stt.action === 'prod_create') {
            stateMap[ctx.from.id] = null;
            const p = txt.split('|').map(s => s.trim());
            if (p.length < 4) return ctx.reply('❌ Formato: Nome | Descrição | Preço | Categoria | Link | Imagem', homeKeyboard());
            const newProd = {
                id: 'prod_' + Date.now(),
                name: p[0],
                description: p[1],
                price: parseFloat(p[2].replace(',', '.')) || 0,
                category: p[3],
                activationLink: p[4] || '',
                imageUrl: p[5] || '',
                active: true,
                createdAt: Date.now()
            };
            st.products.push(newProd);
            db.save();
            db.logAudit(ctx.from.id, 'CREATE_PRODUCT', newProd.id);
            return ctx.reply(`✅ Produto *${newProd.name}* criado!`, { parse_mode: 'Markdown', ...homeKeyboard() });
        }

        if (stt.action === 'prod_price') {
            stateMap[ctx.from.id] = null;
            const p = (st.products || []).find(x => String(x.id) === String(stt.pid));
            if (!p) return ctx.reply('Produto não encontrado.', homeKeyboard());
            const val = parseFloat(txt.replace(',', '.'));
            if (isNaN(val) || val < 0) return ctx.reply('❌ Preço inválido.', homeKeyboard());
            p.price = Number(val.toFixed(2));
            db.save();
            db.logAudit(ctx.from.id, 'EDIT_PRICE', `${p.id} -> ${p.price}`);
            return ctx.reply(`✅ Preço de *${p.name}* atualizado para R$ ${money(p.price)}.`, { parse_mode: 'Markdown', ...backKeyboard(`adm_prod_${p.id}`) });
        }

        if (stt.action === 'prod_edit') {
            stateMap[ctx.from.id] = null;
            const p = (st.products || []).find(x => String(x.id) === String(stt.pid));
            if (!p) return ctx.reply('Produto não encontrado.', homeKeyboard());
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 4) return ctx.reply('❌ Formato inválido.', homeKeyboard());
            p.name = parts[0];
            p.description = parts[1];
            p.price = parseFloat(parts[2].replace(',', '.')) || p.price;
            p.category = parts[3];
            if (parts[4] !== undefined) p.activationLink = parts[4];
            if (parts[5] !== undefined) p.imageUrl = parts[5];
            db.save();
            db.logAudit(ctx.from.id, 'EDIT_PRODUCT', p.id);
            return ctx.reply(`✅ Produto *${p.name}* atualizado!`, { parse_mode: 'Markdown', ...backKeyboard(`adm_prod_${p.id}`) });
        }

        if (stt.action === 'stock_add') {
            stateMap[ctx.from.id] = null;
            const lines = txt.split('\n').map(l => l.trim()).filter(Boolean);
            let added = 0;
            for (const line of lines) {
                const [email, pass] = line.split('|').map(s => s.trim());
                if (!email || !pass) continue;
                st.inventory.push({
                    id: 'inv_' + Date.now() + '_' + (added + 1),
                    productId: stt.pid,
                    email,
                    password: pass,
                    sold: false,
                    buyerId: null,
                    soldAt: null
                });
                added++;
            }
            db.save();
            db.logAudit(ctx.from.id, 'ADD_STOCK', `${stt.pid} +${added}`);
            return ctx.reply(`✅ *${added}* credenciais adicionadas ao estoque!`, { parse_mode: 'Markdown', ...backKeyboard(`adm_stk_${stt.pid}`) });
        }

        if (stt.action === 'edit_msg') {
            stateMap[ctx.from.id] = null;
            st.messages[stt.key] = txt.replace(/\\n/g, '\n');
            db.save();
            db.logAudit(ctx.from.id, 'EDIT_MESSAGE', stt.key);
            return ctx.reply(`✅ Mensagem *${MSG_LABELS[stt.key]}* atualizada!`, { parse_mode: 'Markdown', ...backKeyboard('adm_msgs') });
        }

        if (stt.action === 'edit_btn_text') {
            stateMap[ctx.from.id] = null;
            const list = st.buttons[stt.section] || [];
            if (list[stt.idx]) {
                list[stt.idx].text = txt;
                db.save();
                db.logAudit(ctx.from.id, 'EDIT_BUTTON_TEXT', `${stt.section}:${stt.idx} -> ${txt}`);
            }
            return ctx.reply(`✅ Texto do botão atualizado para: *${txt}*`, { parse_mode: 'Markdown', ...backKeyboard(stt.section === 'main' ? 'adm_btns_main' : 'adm_btns_lock') });
        }

        if (stt.action === 'edit_btn_act') {
            stateMap[ctx.from.id] = null;
            const list = st.buttons[stt.section] || [];
            const parts = txt.split('|').map(s => s.trim());
            if (list[stt.idx] && parts.length >= 2) {
                list[stt.idx].type = parts[0].toLowerCase() === 'url' ? 'url' : 'reply';
                list[stt.idx].value = parts.slice(1).join('|');
                db.save();
                db.logAudit(ctx.from.id, 'EDIT_BUTTON_ACTION', `${stt.section}:${stt.idx} -> ${list[stt.idx].type}:${list[stt.idx].value}`);
            }
            return ctx.reply('✅ Ação do botão atualizada!', backKeyboard(stt.section === 'main' ? 'adm_btns_main' : 'adm_btns_lock'));
        }

        if (stt.action === 'add_btn') {
            stateMap[ctx.from.id] = null;
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 3) return ctx.reply('❌ Formato: Texto | tipo | valor', homeKeyboard());
            const type = parts[1].toLowerCase() === 'url' ? 'url' : 'reply';
            const value = parts.slice(2).join('|');
            if (!st.buttons[stt.section]) st.buttons[stt.section] = [];
            st.buttons[stt.section].push({
                id: 'btn_' + Date.now(),
                text: parts[0],
                type,
                value
            });
            db.save();
            db.logAudit(ctx.from.id, 'ADD_BUTTON', `${stt.section}: ${parts[0]}`);
            return ctx.reply(`✅ Botão *${parts[0]}* adicionado!`, { parse_mode: 'Markdown', ...backKeyboard(stt.section === 'main' ? 'adm_btns_main' : 'adm_btns_lock') });
        }

        if (stt.action === 'set_setting') {
            stateMap[ctx.from.id] = null;
            st.settings[stt.key] = txt.replace(/\\n/g, '\n');
            db.save();
            db.logAudit(ctx.from.id, 'SET_SETTING', `${stt.key} = ${st.settings[stt.key]}`);
            return ctx.reply(`✅ *${stt.label}* atualizado!`, { parse_mode: 'Markdown', ...backKeyboard('adm_channels') });
        }

        if (stt.action === 'admin_add') {
            stateMap[ctx.from.id] = null;
            const id = txt.replace(/\D/g, '');
            if (!id) return ctx.reply('❌ ID inválido.', homeKeyboard());
            if (!st.admins.includes(id)) st.admins.push(id);
            db.save();
            db.logAudit(ctx.from.id, 'ADD_ADMIN', id);
            return ctx.reply(`✅ Admin \`${id}\` adicionado!`, { parse_mode: 'Markdown', ...backKeyboard('adm_admins') });
        }

        if (stt.action === 'admin_rem') {
            stateMap[ctx.from.id] = null;
            const id = txt.replace(/\D/g, '');
            if (id === String(process.env.ADMIN_CHAT_ID)) {
                return ctx.reply('❌ Não é possível remover o administrador principal.', homeKeyboard());
            }
            st.admins = st.admins.filter(a => String(a) !== id);
            db.save();
            db.logAudit(ctx.from.id, 'REM_ADMIN', id);
            return ctx.reply(`✅ Admin \`${id}\` removido!`, { parse_mode: 'Markdown', ...backKeyboard('adm_admins') });
        }

        if (stt.action === 'wa_pair_phone') {
            stateMap[ctx.from.id] = null;
            const phone = txt.replace(/\D/g, '');
            if (phone.length < 10) return ctx.reply('❌ Número inválido.', homeKeyboard());
            if (waBridge && typeof waBridge.requestPair === 'function') {
                await waBridge.requestPair(phone);
                return ctx.reply('🔄 Iniciando pareamento... O código de 8 dígitos será enviado aqui.', homeKeyboard());
            }
            return ctx.reply('❌ Função de pareamento indisponível.', homeKeyboard());
        }

        return next();
    });
}

module.exports = { registerAdminPanel1, isAdmin, MSG_LABELS };
