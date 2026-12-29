const { Markup } = require('telegraf');
const fs = require('fs');
const db = require('./db');

function isAdmin(ctx) {
    const id = String(ctx.from?.id || '');
    const list = db.getState().admins.map(String);
    return list.includes(id) || id === String(process.env.ADMIN_CHAT_ID || '');
}

function money(v) { return db.fmtMoney(v); }

function mainMenuKeyboard() {
    return Markup.inlineKeyboard([
        [Markup.button.callback('📊 Dashboard', 'adm_dash'), Markup.button.callback('👥 Gerenciar usuários', 'adm_users')],
        [Markup.button.callback('🛍️ Gerenciar produtos', 'adm_products'), Markup.button.callback('📦 Gerenciar estoque', 'adm_stock')],
        [Markup.button.callback('💬 Mensagens e botões', 'adm_msgs'), Markup.button.callback('💾 Backup e logs', 'adm_backup')],
        [Markup.button.callback('🔄 Status / WhatsApp', 'adm_status')]
    ]);
}

function backKeyboard() {
    return Markup.inlineKeyboard([[Markup.button.callback('⬅️ Voltar ao Painel', 'adm_home')]]);
}

async function showHome(ctx) {
    const st = db.getState();
    const text =
        `⚙️ *ADMIN — ${st.settings.storeName}*\n\n` +
        `📊 Dashboard: indicadores reais\n` +
        `👥 Usuários cadastrados: ${Object.keys(st.users).length}\n` +
        `🛍️ Produtos: ${st.products.length}\n` +
        `📦 Itens em estoque: ${st.inventory.filter(i => !i.sold).length}\n\n` +
        `Escolha uma opção:`;
    const kb = mainMenuKeyboard();
    if (ctx.callbackQuery) {
        await ctx.editMessageText(text, { parse_mode: 'Markdown', ...kb }).catch(() => ctx.reply(text, { parse_mode: 'Markdown', ...kb }));
    } else {
        await ctx.reply(text, { parse_mode: 'Markdown', ...kb });
    }
}

function registerAdminPanel1(bot, waBridge) {
    const stateMap = {};

    bot.start(async (ctx) => {
        if (!isAdmin(ctx)) return ctx.reply('⛔ Acesso negado. Envie /start para o bot de clientes no WhatsApp.');
        await showHome(ctx);
    });

    bot.command('admin', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.reply('⛔ Acesso negado.');
        await showHome(ctx);
    });

    bot.action('adm_home', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.answerCbQuery('Negado');
        stateMap[ctx.from.id] = null;
        await showHome(ctx);
    });

    // ---------- DASHBOARD ----------
    bot.action('adm_dash', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const now = Date.now();
        const startDay = new Date(); startDay.setHours(0, 0, 0, 0);
        const startMonth = new Date(); startMonth.setDate(1); startMonth.setHours(0, 0, 0, 0);

        const paidPix = st.payments.filter(p => p.status === 'approved');
        const pixToday = paidPix.filter(p => Number(p.approvedAt || p.createdAt) >= startDay.getTime());
        const salesToday = st.purchases.filter(p => Number(p.createdAt) >= startDay.getTime());
        const revToday = salesToday.reduce((a, b) => a + Number(b.price || 0), 0);
        const revMonth = st.purchases.filter(p => Number(p.createdAt) >= startMonth.getTime()).reduce((a, b) => a + Number(b.price || 0), 0);
        const revTotal = st.purchases.reduce((a, b) => a + Number(b.price || 0), 0);

        const text =
            `📊 *PAINEL ADMINISTRATIVO — DASHBOARD*\n\n` +
            `👥 Usuários registrados: *${Object.keys(st.users).length}*\n` +
            `💸 PIX recebidos hoje: *R$ ${money(pixToday.reduce((a, b) => a + Number(b.amount || 0), 0))}* (${pixToday.length})\n` +
            `🛒 Vendas hoje: *${salesToday.length}*\n` +
            `💰 Receita do dia: *R$ ${money(revToday)}*\n` +
            `📅 Receita mensal: *R$ ${money(revMonth)}*\n` +
            `🏆 Receita total: *R$ ${money(revTotal)}*\n` +
            `📦 Total de vendas: *${st.purchases.length}*\n` +
            `🗄️ Banco: *${db.hasPostgres() ? 'PostgreSQL' : 'JSON local'}*`;

        await ctx.editMessageText(text, { parse_mode: 'Markdown', ...backKeyboard() }).catch(() => ctx.reply(text, { parse_mode: 'Markdown', ...backKeyboard() }));
    });

    // ---------- GERENCIAR USUÁRIOS ----------
    bot.action('adm_users', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'user_search' };
        await ctx.answerCbQuery();
        await ctx.reply('🔍 *Pesquisar usuário*\n\nEnvie o ID, número ou nome do usuário:', {
            parse_mode: 'Markdown',
            reply_markup: { force_reply: true }
        });
    });

    function renderUserDetail(user) {
        const st = db.getState();
        const buys = st.purchases.filter(p => p.userId === user.id);
        const totalSpent = buys.reduce((a, b) => a + Number(b.price || 0), 0);
        const text =
            `👤 *USUÁRIO:* ${user.name}\n` +
            `🆔 ID: \`${user.id}\`\n` +
            `📱 Número: ${user.number}\n` +
            `💰 Saldo: *R$ ${money(user.balance)}*\n` +
            `💎 Bônus: *R$ ${money(user.bonus)}*\n` +
            `🚫 Banido: *${user.banned ? 'Sim' : 'Não'}*\n` +
            `📢 Indicador: ${user.referrer || '-'}\n` +
            `🛒 Compras: ${buys.length} | Total gasto: R$ ${money(totalSpent)}`;

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('➕ Add Saldo', `adm_u_bal_${user.id}`), Markup.button.callback('➖ Rem Saldo', `adm_u_rbal_${user.id}`)],
            [Markup.button.callback('💎 Add Bônus', `adm_u_bon_${user.id}`), Markup.button.callback('🚫 Ban/Desbanir', `adm_u_ban_${user.id}`)],
            [Markup.button.callback('⬅️ Voltar ao Painel', 'adm_home')]
        ]);
        return { text, kb };
    }

    // Ações de usuário por callback
    bot.action(/^adm_u_ban_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const uid = ctx.match[1];
        const u = db.getState().users[uid];
        if (!u) return ctx.answerCbQuery('Não encontrado');
        u.banned = !u.banned;
        db.save();
        db.logAudit(ctx.from.id, u.banned ? 'BAN_USER' : 'UNBAN_USER', uid);
        const r = renderUserDetail(u);
        await ctx.editMessageText(r.text + `\n\n🚫 Status atualizado: ${u.banned ? 'BANIDO' : 'LIBERADO'}`, { parse_mode: 'Markdown', ...r.kb }).catch(() => {});
        await ctx.answerCbQuery('Atualizado');
    });

    bot.action(/^adm_u_bal_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'user_add_bal', uid: ctx.match[1] };
        await ctx.answerCbQuery();
        await ctx.reply(`💰 Envie o valor para *ADICIONAR* ao saldo de ${ctx.match[1]}:`, { parse_mode: 'Markdown', reply_markup: { force_reply: true } });
    });

    bot.action(/^adm_u_rbal_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'user_rem_bal', uid: ctx.match[1] };
        await ctx.answerCbQuery();
        await ctx.reply(`➖ Envie o valor para *REMOVER* do saldo de ${ctx.match[1]}:`, { parse_mode: 'Markdown', reply_markup: { force_reply: true } });
    });

    bot.action(/^adm_u_bon_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'user_add_bon', uid: ctx.match[1] };
        await ctx.answerCbQuery();
        await ctx.reply(`💎 Envie o valor de *BÔNUS* para adicionar em ${ctx.match[1]}:`, { parse_mode: 'Markdown', reply_markup: { force_reply: true } });
    });

    // ---------- GERENCIAR PRODUTOS ----------
    bot.action('adm_products', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        let txt = `🛍️ *GERENCIAR PRODUTOS (${st.products.length})*\n\n`;
        const rows = [];
        for (const p of st.products) {
            const stock = st.inventory.filter(i => i.productId === p.id && !i.sold).length;
            txt += `• *${p.name}* — R$ ${money(p.price)} | Estoque: ${stock} | ${p.active ? '✅ Ativo' : '❌ Inativo'}\n`;
            rows.push([Markup.button.callback(`✏️ ${p.name.slice(0, 22)}`, `adm_prod_${p.id}`)]);
        }
        rows.push([Markup.button.callback('➕ Criar Produto', 'adm_prod_new'), Markup.button.callback('⬅️ Voltar', 'adm_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => ctx.reply(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }));
    });

    bot.action('adm_prod_new', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'prod_create' };
        await ctx.answerCbQuery();
        await ctx.reply('➕ *Novo Produto*\n\nEnvie no formato:\n`Nome | Descrição | Preço | Categoria | Link de Ativação | URL da Imagem(opcional)`', { parse_mode: 'Markdown', reply_markup: { force_reply: true } });
    });

    bot.action(/^adm_prod_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const pid = ctx.match[1];
        if (pid === 'new') return;
        const st = db.getState();
        const p = st.products.find(x => x.id === pid);
        if (!p) return ctx.answerCbQuery('Produto não encontrado');
        const stock = st.inventory.filter(i => i.productId === p.id && !i.sold).length;
        const txt =
            `✏️ *EDITAR PRODUTO*\n\n` +
            `🆔 ID: \`${p.id}\`\n` +
            `📦 Nome: *${p.name}*\n` +
            `📝 Descrição: ${p.description}\n` +
            `💰 Preço: *R$ ${money(p.price)}*\n` +
            `🏷 Categoria: ${p.category}\n` +
            `🔗 Ativação: ${p.activationLink || '-'}\n` +
            `🖼️ Imagem: ${p.imageUrl || '-'}\n` +
            `📦 Estoque: *${stock}*\n` +
            `Status: *${p.active ? 'Ativo' : 'Inativo'}*`;

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('✏️ Editar Dados', `adm_prod_edit_${p.id}`), Markup.button.callback(p.active ? '❌ Desativar' : '✅ Ativar', `adm_prod_tog_${p.id}`)],
            [Markup.button.callback('⬅️ Voltar', 'adm_products')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action(/^adm_prod_tog_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const p = db.getState().products.find(x => x.id === ctx.match[1]);
        if (!p) return;
        p.active = !p.active;
        db.save();
        db.logAudit(ctx.from.id, 'TOGGLE_PRODUCT', p.id);
        await ctx.answerCbQuery(p.active ? 'Ativado' : 'Desativado');
        await ctx.editMessageText(`✅ Produto *${p.name}* agora está ${p.active ? 'ATIVO' : 'INATIVO'}.`, { parse_mode: 'Markdown', ...backKeyboard() });
    });

    bot.action(/^adm_prod_edit_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'prod_edit', pid: ctx.match[1] };
        await ctx.answerCbQuery();
        await ctx.reply('✏️ Envie os novos dados no formato:\n`Nome | Descrição | Preço | Categoria | Link de Ativação | URL da Imagem`', { parse_mode: 'Markdown', reply_markup: { force_reply: true } });
    });

    // ---------- GERENCIAR ESTOQUE ----------
    bot.action('adm_stock', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const rows = st.products.map(p => {
            const count = st.inventory.filter(i => i.productId === p.id && !i.sold).length;
            return [Markup.button.callback(`📦 ${p.name} (${count} disp.)`, `adm_stk_${p.id}`)];
        });
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm_home')]);
        const txt = `📦 *GERENCIAR ESTOQUE*\n\nSelecione um produto para adicionar/remover credenciais:`;
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => ctx.reply(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }));
    });

    bot.action(/^adm_stk_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const pid = ctx.match[1];
        const st = db.getState();
        const p = st.products.find(x => x.id === pid);
        if (!p) return ctx.answerCbQuery('Não encontrado');
        const items = st.inventory.filter(i => i.productId === pid && !i.sold);
        let txt = `📦 *ESTOQUE — ${p.name}*\nDisponíveis: ${items.length}\n\n`;
        items.slice(0, 10).forEach((it, idx) => {
            txt += `${idx + 1}. 📧 ${it.email} | 🔑 ${it.password}\n`;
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
        await ctx.reply('➕ Envie uma ou mais linhas no formato:\n`email | senha`', { parse_mode: 'Markdown', reply_markup: { force_reply: true } });
    });

    bot.action(/^adm_stk_clear_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const pid = ctx.match[1];
        const st = db.getState();
        st.inventory = st.inventory.filter(i => !(i.productId === pid && !i.sold));
        db.save();
        db.logAudit(ctx.from.id, 'CLEAR_STOCK', pid);
        await ctx.answerCbQuery('Estoque limpo');
        await ctx.editMessageText('🗑️ Estoque disponível removido.', backKeyboard());
    });

    // ---------- MENSAGENS E BOTÕES ----------
    const MSG_LABELS = {
        lock: '🔒 Bloqueio', lockFooter: '🔒 Rodapé Bloqueio', unlocked: '✅ Acesso Liberado',
        welcome: '🎉 Boas-Vindas', pixMenu: '💸 Menu PIX', pixCustomAsk: '⌨️ Digitar Valor',
        pixCancel: '❌ Recarga Cancelada', pixGenerating: '⏳ Gerando PIX', pixDetails: '🧾 Detalhes PIX',
        pixPending: '⚠️ PIX Pendente', pixApproved: '✅ PIX Aprovado', insufficientBalance: '❌ Saldo Insuficiente',
        productDetails: '🛍️ Detalhes Produto', purchaseConfirm: '🛒 Confirmar Compra', purchaseCancel: '❌ Compra Cancelada',
        purchaseSuccess: '🎉 Compra Sucesso', credentials: '🔐 Credenciais', supportText: '🆘 Suporte',
        floodBlock: '🚫 Antiflood', account: '👤 Minha Conta', associate: '🤝 Associados',
        convertConfirm: '💰 Conf. Conversão', convertSuccess: '🎉 Conversão OK', convertCancel: '❌ Conversão Cancelada'
    };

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
        rows.push([Markup.button.callback('🔘 Editar Botões do Menu', 'adm_btns')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm_home')]);
        await ctx.editMessageText('💬 *EDITAR MENSAGENS DO BOT*\n\nSelecione qual mensagem deseja editar:', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    for (const key of Object.keys(MSG_LABELS)) {
        bot.action(`adm_msg_${key}`, async (ctx) => {
            if (!isAdmin(ctx)) return;
            stateMap[ctx.from.id] = { action: 'edit_msg', key };
            await ctx.answerCbQuery();
            const cur = db.getState().messages[key] || '';
            await ctx.reply(
                `✏️ *Editando:* ${MSG_LABELS[key]}\n\nAtual:\n\`\`\`\n${cur}\n\`\`\`\n\nEnvie o novo texto (use *negrito*, _itálico_ e emojis):`,
                { parse_mode: 'Markdown', reply_markup: { force_reply: true } }
            );
        });
    }

    bot.action('adm_btns', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const btns = db.getState().buttons.main || [];
        const rows = btns.map((b, i) => [Markup.button.callback(`✏️ ${i + 1}. ${b.text}`, `adm_btn_${i}`)]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm_msgs')]);
        await ctx.editMessageText('🔘 *BOTÕES DO MENU PRINCIPAL*\n\nClique para alterar o texto:', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action(/^adm_btn_(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'edit_btn', idx: Number(ctx.match[1]) };
        await ctx.answerCbQuery();
        await ctx.reply('✏️ Envie o novo texto para este botão:', { reply_markup: { force_reply: true } });
    });

    // ---------- BACKUP E LOGS ----------
    bot.action('adm_backup', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        const text =
            `💾 *BACKUP E SISTEMA*\n\n` +
            `🧾 Logs de auditoria: ${st.audit_logs.length}\n` +
            `🛠️ Manutenção: ${st.settings.maintenance ? 'ATIVADA' : 'Desativada'}\n` +
            `🗄️ Banco: ${db.hasPostgres() ? 'PostgreSQL' : 'JSON Local'}`;
        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('📤 Exportar Backup (JSON)', 'adm_backup_export')],
            [Markup.button.callback(st.settings.maintenance ? '✅ Desativar Manutenção' : '🛠️ Ativar Manutenção', 'adm_toggle_maint')],
            [Markup.button.callback('⬅️ Voltar', 'adm_home')]
        ]);
        await ctx.editMessageText(text, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action('adm_backup_export', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const data = JSON.stringify(db.getState(), null, 2);
        await ctx.answerCbQuery('Gerando backup...');
        await ctx.replyWithDocument({ source: Buffer.from(data, 'utf8'), filename: `backup_doguinha_${Date.now()}.json` }, { caption: '💾 Backup gerado com sucesso.' });
    });

    bot.action('adm_toggle_maint', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = db.getState();
        st.settings.maintenance = !st.settings.maintenance;
        db.save();
        db.logAudit(ctx.from.id, 'TOGGLE_MAINTENANCE', String(st.settings.maintenance));
        await ctx.answerCbQuery(st.settings.maintenance ? 'Manutenção ON' : 'Manutenção OFF');
        await ctx.editMessageText(`🛠️ Manutenção agora está ${st.settings.maintenance ? 'ATIVADA' : 'DESATIVADA'}.`, backKeyboard());
    });

    // ---------- STATUS / WHATSAPP ----------
    bot.action('adm_status', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const info = waBridge ? waBridge.getStatus() : { connected: false };
        const txt =
            `📡 *STATUS DO SISTEMA*\n\n` +
            `WhatsApp: *${info.connected ? '✅ Conectado' : '❌ Desconectado'}*\n` +
            `ID: ${info.id || '-'}\n` +
            `Banco: *${db.hasPostgres() ? 'PostgreSQL' : 'JSON Local'}*`;
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...backKeyboard() }).catch(() => {});
    });

    // ---------- TEXTOS (FORCE REPLY) ----------
    bot.on('text', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const stt = stateMap[ctx.from.id];
        if (!stt) return;
        const txt = ctx.message.text.trim();
        const st = db.getState();

        if (stt.action === 'user_search') {
            stateMap[ctx.from.id] = null;
            const q = txt.toLowerCase();
            const u = Object.values(st.users).find(x =>
                String(x.id).toLowerCase().includes(q) ||
                String(x.number).toLowerCase().includes(q) ||
                String(x.name).toLowerCase().includes(q)
            );
            if (!u) return ctx.reply('❌ Usuário não encontrado.');
            const r = renderUserDetail(u);
            return ctx.reply(r.text, { parse_mode: 'Markdown', ...r.kb });
        }

        if (stt.action === 'user_add_bal' || stt.action === 'user_rem_bal' || stt.action === 'user_add_bon') {
            stateMap[ctx.from.id] = null;
            const val = parseFloat(txt.replace(',', '.'));
            if (isNaN(val) || val <= 0) return ctx.reply('❌ Valor inválido.');
            const u = st.users[stt.uid];
            if (!u) return ctx.reply('Usuário não encontrado.');
            if (stt.action === 'user_add_bal') {
                u.balance = Number((Number(u.balance) + val).toFixed(2));
                db.logAudit(ctx.from.id, 'ADD_BALANCE', `${u.id} +${val}`);
            } else if (stt.action === 'user_rem_bal') {
                u.balance = Math.max(0, Number((Number(u.balance) - val).toFixed(2)));
                db.logAudit(ctx.from.id, 'REM_BALANCE', `${u.id} -${val}`);
            } else {
                u.bonus = Number((Number(u.bonus) + val).toFixed(2));
                db.logAudit(ctx.from.id, 'ADD_BONUS', `${u.id} +${val}`);
            }
            db.save();
            return ctx.reply(`✅ Operação realizada! Novo saldo: R$ ${money(u.balance)} | Bônus: R$ ${money(u.bonus)}`, backKeyboard());
        }

        if (stt.action === 'prod_create') {
            stateMap[ctx.from.id] = null;
            const p = txt.split('|').map(s => s.trim());
            if (p.length < 4) return ctx.reply('❌ Formato: Nome | Descrição | Preço | Categoria | Link | Imagem');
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
            return ctx.reply(`✅ Produto *${newProd.name}* criado!`, { parse_mode: 'Markdown', ...backKeyboard() });
        }

        if (stt.action === 'prod_edit') {
            stateMap[ctx.from.id] = null;
            const p = st.products.find(x => x.id === stt.pid);
            if (!p) return ctx.reply('Produto não encontrado.');
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 4) return ctx.reply('❌ Formato inválido.');
            p.name = parts[0];
            p.description = parts[1];
            p.price = parseFloat(parts[2].replace(',', '.')) || p.price;
            p.category = parts[3];
            p.activationLink = parts[4] || p.activationLink;
            p.imageUrl = parts[5] || p.imageUrl;
            db.save();
            db.logAudit(ctx.from.id, 'EDIT_PRODUCT', p.id);
            return ctx.reply(`✅ Produto *${p.name}* atualizado!`, { parse_mode: 'Markdown', ...backKeyboard() });
        }

        if (stt.action === 'stock_add') {
            stateMap[ctx.from.id] = null;
            const lines = txt.split('\n').map(l => l.trim()).filter(Boolean);
            let added = 0;
            for (const line of lines) {
                const [email, pass] = line.split('|').map(s => s.trim());
                if (!email || !pass) continue;
                st.inventory.push({
                    id: 'inv_' + Date.now() + '_' + added,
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
            return ctx.reply(`✅ ${added} credenciais adicionadas ao estoque!`, backKeyboard());
        }

        if (stt.action === 'edit_msg') {
            stateMap[ctx.from.id] = null;
            st.messages[stt.key] = txt.replace(/\\n/g, '\n');
            db.save();
            db.logAudit(ctx.from.id, 'EDIT_MESSAGE', stt.key);
            return ctx.reply(`✅ Mensagem *${MSG_LABELS[stt.key]}* atualizada!`, { parse_mode: 'Markdown', ...backKeyboard() });
        }

        if (stt.action === 'edit_btn') {
            stateMap[ctx.from.id] = null;
            if (st.buttons.main[stt.idx]) {
                st.buttons.main[stt.idx].text = txt;
                db.save();
                db.logAudit(ctx.from.id, 'EDIT_BUTTON', `${stt.idx}: ${txt}`);
            }
            return ctx.reply(`✅ Botão atualizado para: *${txt}*`, { parse_mode: 'Markdown', ...backKeyboard() });
        }
    });

    // Captura de erros de callback não tratados
    bot.catch((err, ctx) => {
        console.error('[ADM1-ERR]', err?.message || err);
    });
}

module.exports = { registerAdminPanel1, isAdmin };
