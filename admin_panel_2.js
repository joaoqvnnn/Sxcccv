const { Markup } = require('telegraf');
const axios = require('axios');
const db = require('./db');
const pixService = require('./pix_service');
const { isAdmin } = require('./admin_panel_1');

function money(v) {
    return db.fmtMoney(v);
}

function forceReply() {
    return { reply_markup: { force_reply: true, selective: true } };
}

function kbBack(target = 'adm2_home') {
    return Markup.inlineKeyboard([[Markup.button.callback('⬅️ Voltar', target)]]);
}

function kbHome() {
    return Markup.inlineKeyboard([[Markup.button.callback('🏠 Painel Principal', 'adm_home')]]);
}

async function showPanel2Home(ctx) {
    const st = pixService.ensurePixState(db.getState());
    const pending = st.payments.filter(p => p.status === 'pending').length;
    const paid = st.payments.filter(p => p.status === 'approved');
    const paidTotal = paid.reduce((a, b) => a + Number(b.amount || 0), 0);
    const txs = (st.transactions || []).length;
    const comms = (st.commissions || []).filter(c => !c.converted).length;
    const gifts = (st.giftCodes || []).filter(g => g.active).length;
    const deeps = (st.deep_links || []).length;

    const text =
        `💳 *PAINEL ADMINISTRATIVO 2 — PAGAMENTOS & PARCEIROS*\n\n` +
        `⏳ PIX pendentes: *${pending}*\n` +
        `✅ PIX aprovados: *${paid.length}* (R$ ${money(paidTotal)})\n` +
        `💠 Valores de recarga: *${st.settings.pixPresetValues.map(v => 'R$ ' + money(v)).join(' | ')}*\n` +
        `📉 Mín / 📈 Máx: *R$ ${money(st.settings.pixMin)} / R$ ${money(st.settings.pixMax)}*\n` +
        `⏱️ Expiração: *${st.settings.pixExpireMinutes} min*\n` +
        `🔔 Lembrete PIX: *${st.settings.pixReminderEnabled ? `Ativo (${st.settings.pixReminderMinutes} min)` : 'Desativado'}*\n` +
        `🎁 Bônus depósito: *${st.settings.bonusPercent}%*\n` +
        `🤝 Associados: *${st.settings.referralEnabled ? 'Ativo' : 'Inativo'} (${st.settings.referralPercent}%)* | Comissões abertas: *${comms}*\n` +
        `🧾 Transações: *${txs}*\n` +
        `🎟️ Gift Codes ativos: *${gifts}*\n` +
        `🔗 Deep links: *${deeps}*\n\n` +
        `Escolha uma seção:`;

    const kb = Markup.inlineKeyboard([
        [Markup.button.callback('💳 Configurar PIX', 'adm2_pix_cfg'), Markup.button.callback('💠 Valores de Recarga', 'adm2_pix_vals')],
        [Markup.button.callback('📄 Cobranças & Pagamentos', 'adm2_pix_list'), Markup.button.callback('🧾 Histórico Financeiro', 'adm2_tx')],
        [Markup.button.callback('🎁 Bônus de Depósito', 'adm2_bonus_cfg'), Markup.button.callback('🤝 Associados & Comissões', 'adm2_ref')],
        [Markup.button.callback('🎟️ Gift Codes', 'adm2_gift'), Markup.button.callback('🔗 Deep Links / Campanhas', 'adm2_deep')],
        [Markup.button.callback('⚡ Gerar PIX Manual', 'adm2_manual_pix')],
        [Markup.button.callback('⬅️ Voltar ao Painel Principal', 'adm_home')]
    ]);

    if (ctx.callbackQuery) {
        await ctx.editMessageText(text, { parse_mode: 'Markdown', ...kb })
            .catch(() => ctx.reply(text, { parse_mode: 'Markdown', ...kb }));
    } else {
        await ctx.reply(text, { parse_mode: 'Markdown', ...kb });
    }
}

function registerAdminPanel2(bot, waBridge) {
    const stateMap = {};

    // ================= ENTRADA =================
    bot.action('adm2_home', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.answerCbQuery('Negado');
        stateMap[ctx.from.id] = null;
        await showPanel2Home(ctx);
    });

    bot.command('admin2', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.reply('⛔ Acesso negado.');
        stateMap[ctx.from.id] = null;
        await showPanel2Home(ctx);
    });

    // ================= CONFIGURAÇÃO PIX =================
    bot.action('adm2_pix_cfg', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const s = st.settings;

        const txt =
            `💳 *CONFIGURAÇÃO DO PIX*\n\n` +
            `🔑 Token MP: *${s.pixToken ? 'Configurado ✅' : 'Simulação ⚠️'}*\n` +
            `📧 E-mail pagador: *${s.pixPayerEmail}*\n` +
            `🌐 Webhook: *${s.mpWebhookUrl || '(não definido)'}*\n` +
            `📉 Valor mínimo: *R$ ${money(s.pixMin)}*\n` +
            `📈 Valor máximo: *R$ ${money(s.pixMax)}*\n` +
            `⏳ Expiração: *${s.pixExpireMinutes} min*\n` +
            `🔔 Lembrete: *${s.pixReminderEnabled ? `Ativo (${s.pixReminderMinutes} min)` : 'Desativado'}*`;

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('🔑 Editar Token', 'adm2_set_token'), Markup.button.callback('📧 Editar E-mail', 'adm2_set_email')],
            [Markup.button.callback('🌐 Editar Webhook', 'adm2_set_webhook'), Markup.button.callback('📉📈 Mín / Máx', 'adm2_set_limits')],
            [Markup.button.callback('⏳ Expiração', 'adm2_set_expire'), Markup.button.callback('⏱️ Tempo Lembrete', 'adm2_set_rem_min')],
            [Markup.button.callback(s.pixReminderEnabled ? '🔕 Desativar Lembrete' : '🔔 Ativar Lembrete', 'adm2_tog_reminder')],
            [Markup.button.callback('🧪 Testar Conexão MP', 'adm2_test_mp')],
            [Markup.button.callback('⬅️ Voltar', 'adm2_home')]
        ]);

        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    const simplePrompts = {
        adm2_set_token: { action: 'set_token', msg: '🔑 Envie o Access Token do Mercado Pago (ou "off" para simulação):' },
        adm2_set_email: { action: 'set_email', msg: '📧 Envie o e-mail do pagador:' },
        adm2_set_webhook: { action: 'set_webhook', msg: '🌐 Envie a URL do webhook (ou "off" para limpar):' },
        adm2_set_limits: { action: 'set_limits', msg: '📉📈 Envie no formato: `min | max` (ex: 5 | 500):' },
        adm2_set_expire: { action: 'set_expire', msg: '⏳ Envie o tempo de expiração em minutos (ex: 30):' },
        adm2_set_rem_min: { action: 'set_rem_min', msg: '⏱️ Envie o intervalo do lembrete em minutos (ex: 10):' }
    };

    for (const [action, info] of Object.entries(simplePrompts)) {
        bot.action(action, async (ctx) => {
            if (!isAdmin(ctx)) return;
            stateMap[ctx.from.id] = { action: info.action };
            await ctx.answerCbQuery();
            await ctx.reply(info.msg, forceReply());
        });
    }

    bot.action('adm2_tog_reminder', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        st.settings.pixReminderEnabled = !st.settings.pixReminderEnabled;
        db.save();
        db.logAudit(ctx.from.id, 'TOGGLE_PIX_REMINDER', String(st.settings.pixReminderEnabled));
        await ctx.answerCbQuery(st.settings.pixReminderEnabled ? 'Lembrete ON' : 'Lembrete OFF');
        await ctx.editMessageText(
            `🔔 Lembrete PIX agora está *${st.settings.pixReminderEnabled ? 'ATIVADO' : 'DESATIVADO'}*.`,
            { parse_mode: 'Markdown', ...kbBack('adm2_pix_cfg') }
        );
    });

    bot.action('adm2_test_mp', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const token = String(st.settings.pixToken || '').trim();
        if (!token) return ctx.answerCbQuery('Sem token (modo simulação)', { show_alert: true });
        await ctx.answerCbQuery('Testando...');
        try {
            const res = await axios.get('https://api.mercadopago.com/v1/payments/search?limit=1', {
                headers: { Authorization: `Bearer ${token}` },
                timeout: 10000
            });
            await ctx.reply(`✅ *Mercado Pago conectado!*\nStatus HTTP: ${res.status}`, { parse_mode: 'Markdown' });
        } catch (e) {
            await ctx.reply(`❌ *Falha na conexão com Mercado Pago:*\n${e.response?.data?.message || e.message}`, { parse_mode: 'Markdown' });
        }
    });

    // ================= VALORES DE RECARGA =================
    bot.action('adm2_pix_vals', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const vals = st.settings.pixPresetValues;
        let txt = `💠 *VALORES DE RECARGA PIX*\n\nAtuais: ${vals.map(v => 'R$ ' + money(v)).join(' | ')}\n\nClique em um valor para editar ou remova:`;
        const rows = vals.map((v, i) => [
            Markup.button.callback(`✏️ R$ ${money(v)}`, `adm2_val_edit_${i}`),
            Markup.button.callback('🗑️ Remover', `adm2_val_del_${i}`)
        ]);
        rows.push([Markup.button.callback('➕ Adicionar Valor', 'adm2_val_add')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm2_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm2_val_add', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'pix_val_add' };
        await ctx.answerCbQuery();
        await ctx.reply('➕ Envie o valor para adicionar (ex: 30 ou 9,90):', forceReply());
    });

    bot.action(/^adm2_val_edit_(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'pix_val_edit', idx: Number(ctx.match[1]) };
        await ctx.answerCbQuery();
        await ctx.reply('✏️ Envie o novo valor (ex: 15 ou 12,50):', forceReply());
    });

    bot.action(/^adm2_val_del_(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const idx = Number(ctx.match[1]);
        if (idx >= 0 && idx < st.settings.pixPresetValues.length) {
            const removed = st.settings.pixPresetValues.splice(idx, 1)[0];
            db.save();
            db.logAudit(ctx.from.id, 'DEL_PIX_VALUE', String(removed));
        }
        await ctx.answerCbQuery('Removido');
        await ctx.editMessageText('✅ Valor removido.', kbBack('adm2_pix_vals'));
    });

    // ================= GERAR PIX MANUAL =================
    bot.action('adm2_manual_pix', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'manual_pix' };
        await ctx.answerCbQuery();
        await ctx.reply('⚡ Envie no formato:\n`número | valor`\nEx: `5544999999999 | 15,00`', { parse_mode: 'Markdown', ...forceReply() });
    });

    // ================= COBRANÇAS & PAGAMENTOS =================
    bot.action('adm2_pix_list', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const pendingList = st.payments.filter(p => p.status === 'pending');
        const paidList = st.payments.filter(p => p.status === 'approved');

        let txt = `📄 *COBRANÇAS PIX*\n\n`;
        txt += `⏳ *Pendentes (${pendingList.length})*\n`;
        pendingList.slice(0, 10).forEach(p => {
            txt += `• \`${p.id}\` — ${p.number} — R$ ${money(p.amount)} — exp: ${pixService.formatExpiry(p.expiresAt)}\n`;
        });
        txt += `\n✅ *Aprovadas (${paidList.length})*\n`;
        paidList.slice(0, 10).forEach(p => {
            txt += `• \`${p.id}\` — ${p.number} — R$ ${money(p.amount)}\n`;
        });

        const rows = pendingList.slice(0, 5).map(p => ([
            Markup.button.callback(`✅ Aprovar ${p.id.slice(-6)}`, `adm2_pay_ok_${p.id}`),
            Markup.button.callback(`🔔 Lembrar`, `adm2_pay_rem_${p.id}`),
            Markup.button.callback(`❌ Cancelar`, `adm2_pay_cancel_${p.id}`)
        ]));
        rows.push([Markup.button.callback('🔍 Buscar por ID/Número', 'adm2_pay_search')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm2_home')]);

        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action(/^adm2_pay_ok_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const payId = ctx.match[1];
        const res = await pixService.approvePayment(payId, async (num, text) => {
            if (waBridge) await waBridge.sendText(num, text);
        }, bot.telegram);
        await ctx.answerCbQuery(res.ok ? 'Aprovado!' : `Não aprovado: ${res.reason}`);
        await ctx.editMessageText(
            res.ok
                ? `✅ Pagamento \`${payId}\` aprovado manualmente e saldo creditado.`
                : `⚠️ Não foi possível aprovar (${res.reason}).`,
            { parse_mode: 'Markdown', ...kbBack('adm2_pix_list') }
        );
    });

    bot.action(/^adm2_pay_rem_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const payId = ctx.match[1];
        const st = pixService.ensurePixState(db.getState());
        const p = st.payments.find(x => String(x.id) === String(payId));
        if (!p) return ctx.answerCbQuery('Não encontrado');
        if (waBridge) {
            await waBridge.sendText(
                p.number,
                `🔔 *LEMBRETE DE PAGAMENTO PENDENTE*\n\n💰 Valor: R$ ${money(p.amount)}\n🆔 Pedido: ${p.id}\n\n\`${p.qrCode}\``
            );
        }
        db.logAudit(ctx.from.id, 'MANUAL_PIX_REMINDER', p.id);
        await ctx.answerCbQuery('Lembrete enviado!');
    });

    bot.action(/^adm2_pay_cancel_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const payId = ctx.match[1];
        const st = pixService.ensurePixState(db.getState());
        const p = st.payments.find(x => String(x.id) === String(payId));
        if (p && p.status === 'pending') {
            p.status = 'cancelled';
            db.save();
            db.logAudit(ctx.from.id, 'CANCEL_PIX', p.id);
        }
        await ctx.answerCbQuery('Cancelado');
        await ctx.editMessageText(`❌ Cobrança \`${payId}\` cancelada.`, { parse_mode: 'Markdown', ...kbBack('adm2_pix_list') });
    });

    bot.action('adm2_pay_search', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'pay_search' };
        await ctx.answerCbQuery();
        await ctx.reply('🔍 Envie o ID do pagamento ou número do usuário:', forceReply());
    });

    // ================= HISTÓRICO FINANCEIRO =================
    bot.action('adm2_tx', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const deposits = st.transactions.filter(t => t.type === 'deposit');
        const purchases = st.transactions.filter(t => t.type === 'purchase');
        const totalDep = deposits.reduce((a, b) => a + Number(b.amount || 0), 0);
        const totalBuy = purchases.reduce((a, b) => a + Number(b.amount || 0), 0);

        let txt =
            `🧾 *HISTÓRICO FINANCEIRO*\n\n` +
            `📥 Total recargas: *R$ ${money(totalDep)}* (${deposits.length})\n` +
            `📤 Total compras: *R$ ${money(totalBuy)}* (${purchases.length})\n` +
            `📊 Transações registradas: *${st.transactions.length}*\n\n` +
            `*Últimas 15 movimentações:*\n`;

        st.transactions.slice(0, 15).forEach(t => {
            txt += `• [${t.type}] ${t.userId} — R$ ${money(t.amount)} — ${t.description}\n`;
        });

        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kbBack('adm2_home') }).catch(() => {});
    });

    // ================= BÔNUS DE DEPÓSITO =================
    bot.action('adm2_bonus_cfg', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const topBonus = Object.values(st.users || {})
            .sort((a, b) => Number(b.bonus || 0) - Number(a.bonus || 0))
            .slice(0, 5);

        let txt =
            `🎁 *BÔNUS DE DEPÓSITO*\n\n` +
            `Percentual automático: *${st.settings.bonusPercent}%*\n\n` +
            `*Top 5 maiores bônus:*\n`;
        topBonus.forEach(u => { txt += `• ${u.number} — R$ ${money(u.bonus)}\n`; });

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('✏️ Editar %', 'adm2_set_bonus_pct')],
            [Markup.button.callback('🎁 Bônus em Massa', 'adm2_bonus_mass'), Markup.button.callback('👤 Bônus p/ Usuário', 'adm2_bonus_user')],
            [Markup.button.callback('⬅️ Voltar', 'adm2_home')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action('adm2_set_bonus_pct', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'set_bonus_pct' };
        await ctx.answerCbQuery();
        await ctx.reply('🎁 Envie o percentual de bônus sobre recargas (ex: 10 para 10%):', forceReply());
    });

    bot.action('adm2_bonus_mass', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'bonus_mass' };
        await ctx.answerCbQuery();
        await ctx.reply('🎁 Envie no formato:\n`saldo | bônus` para TODOS os usuários (ex: 0 | 2,00):', { parse_mode: 'Markdown', ...forceReply() });
    });

    bot.action('adm2_bonus_user', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'bonus_user' };
        await ctx.answerCbQuery();
        await ctx.reply('👤 Envie no formato:\n`número | valor_bônus` (ex: 5544999999999 | 5,00):', { parse_mode: 'Markdown', ...forceReply() });
    });

    // ================= ASSOCIADOS & COMISSÕES =================
    bot.action('adm2_ref', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const openComms = st.commissions.filter(c => !c.converted);
        const converted = st.commissions.filter(c => c.converted);
        const openVal = openComms.reduce((a, b) => a + Number(b.amount || 0), 0);
        const convVal = converted.reduce((a, b) => a + Number(b.amount || 0), 0);

        const txt =
            `🤝 *ASSOCIADOS & COMISSÕES*\n\n` +
            `Programa: *${st.settings.referralEnabled ? 'Ativo ✅' : 'Inativo ❌'}*\n` +
            `Comissão por venda/recarga: *${st.settings.referralPercent}%*\n` +
            `Indicações registradas: *${st.referrals.length}*\n` +
            `Comissões abertas: *R$ ${money(openVal)}* (${openComms.length})\n` +
            `Comissões já convertidas: *R$ ${money(convVal)}* (${converted.length})`;

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback(st.settings.referralEnabled ? '❌ Desativar Programa' : '✅ Ativar Programa', 'adm2_tog_ref')],
            [Markup.button.callback('✏️ % Comissão', 'adm2_set_ref_pct'), Markup.button.callback('🏆 Top Associados', 'adm2_ref_top')],
            [Markup.button.callback('📋 Indicações', 'adm2_ref_list'), Markup.button.callback('💸 Lançar Comissão', 'adm2_ref_manual')],
            [Markup.button.callback('⬅️ Voltar', 'adm2_home')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action('adm2_tog_ref', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        st.settings.referralEnabled = !st.settings.referralEnabled;
        db.save();
        db.logAudit(ctx.from.id, 'TOGGLE_REFERRAL', String(st.settings.referralEnabled));
        await ctx.answerCbQuery();
        await ctx.editMessageText(
            `🤝 Programa de associados agora está *${st.settings.referralEnabled ? 'ATIVADO' : 'DESATIVADO'}*.`,
            { parse_mode: 'Markdown', ...kbBack('adm2_ref') }
        );
    });

    bot.action('adm2_set_ref_pct', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'set_ref_pct' };
        await ctx.answerCbQuery();
        await ctx.reply('✏️ Envie a porcentagem de comissão (ex: 10):', forceReply());
    });

    bot.action('adm2_ref_top', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const map = {};
        st.commissions.forEach(c => {
            map[c.userId] = (map[c.userId] || 0) + Number(c.amount || 0);
        });
        const top = Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, 10);
        let txt = `🏆 *TOP ASSOCIADOS*\n\n`;
        if (!top.length) txt += 'Nenhuma comissão gerada ainda.';
        top.forEach(([uid, val], i) => { txt += `${i + 1}. \`${uid}\` — R$ ${money(val)}\n`; });
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kbBack('adm2_ref') }).catch(() => {});
    });

    bot.action('adm2_ref_list', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const refs = st.referrals.slice(-15).reverse();
        let txt = `📋 *ÚLTIMAS INDICAÇÕES (${st.referrals.length})*\n\n`;
        if (!refs.length) txt += 'Nenhuma indicação registrada.';
        refs.forEach(r => {
            txt += `• Indicador: \`${r.referrerId}\` -> Indicado: \`${r.referredId}\` (${new Date(r.createdAt).toLocaleString('pt-BR')})\n`;
        });
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kbBack('adm2_ref') }).catch(() => {});
    });

    bot.action('adm2_ref_manual', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'ref_manual' };
        await ctx.answerCbQuery();
        await ctx.reply('💸 Envie no formato:\n`usuário | valor_comissão`\nEx: `5544999999999 | 5,00`', { parse_mode: 'Markdown', ...forceReply() });
    });

    // ================= GIFT CODES =================
    bot.action('adm2_gift', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        let txt = `🎟️ *GIFT CODES (${st.giftCodes.length})*\n\n`;
        if (!st.giftCodes.length) txt += 'Nenhum gift code criado.';
        st.giftCodes.slice(0, 10).forEach(g => {
            txt += `• \`${g.code}\` — R$ ${money(g.value)} (${g.type}) | Usos: ${g.uses || 0}/${g.maxUses || 1} | ${g.active ? 'Ativo ✅' : 'Inativo ❌'}\n`;
        });

        const rows = st.giftCodes.slice(0, 8).map(g => ([
            Markup.button.callback(g.active ? `❌ Revogar ${g.code}` : `✅ Reativar ${g.code}`, `adm2_gift_tog_${g.code}`),
            Markup.button.callback('🗑️ Excluir', `adm2_gift_del_${g.code}`)
        ]));
        rows.push([Markup.button.callback('➕ Criar Gift Code', 'adm2_gift_new')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm2_home')]);

        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm2_gift_new', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'gift_new' };
        await ctx.answerCbQuery();
        await ctx.reply(
            '🎟️ Envie no formato:\n`Valor | Tipo(saldo ou bonus) | MaxUsos | ValidadeDias`\nEx: `10 | saldo | 5 | 7`',
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    bot.action(/^adm2_gift_tog_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const code = ctx.match[1];
        const g = st.giftCodes.find(x => x.code === code);
        if (!g) return ctx.answerCbQuery('Não encontrado');
        g.active = !g.active;
        db.save();
        db.logAudit(ctx.from.id, 'TOGGLE_GIFT', code);
        await ctx.answerCbQuery(g.active ? 'Ativado' : 'Revogado');
        await ctx.editMessageText(
            `🎟️ Gift Code \`${code}\` agora está *${g.active ? 'ATIVO' : 'REVOGADO'}*.`,
            { parse_mode: 'Markdown', ...kbBack('adm2_gift') }
        );
    });

    bot.action(/^adm2_gift_del_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const code = ctx.match[1];
        st.giftCodes = st.giftCodes.filter(g => g.code !== code);
        db.save();
        db.logAudit(ctx.from.id, 'DELETE_GIFT', code);
        await ctx.answerCbQuery('Excluído');
        await ctx.editMessageText(`🗑️ Gift Code \`${code}\` excluído.`, { parse_mode: 'Markdown', ...kbBack('adm2_gift') });
    });

    // ================= DEEP LINKS / CAMPANHAS =================
    bot.action('adm2_deep', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        let txt = `🔗 *DEEP LINKS / CAMPANHAS (${st.deep_links.length})*\n\n`;
        if (!st.deep_links.length) txt += 'Nenhum deep link criado.';
        st.deep_links.slice(0, 10).forEach(d => {
            txt += `• *${d.title || d.code}* — \`?start=${d.code}\`\n   👥 ${(d.users || []).length} usuários | 🛒 ${(d.purchases || []).length} compras | 💰 R$ ${money(d.revenue || 0)} | 👁️ ${d.clicks || 0} acessos\n\n`;
        });

        const rows = st.deep_links.slice(0, 8).map(d => ([
            Markup.button.callback(`📋 Copiar ${d.code}`, `adm2_deep_copy_${d.code}`),
            Markup.button.callback('🗑️ Excluir', `adm2_deep_del_${d.code}`)
        ]));
        rows.push([Markup.button.callback('➕ Criar Deep Link', 'adm2_deep_new')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm2_home')]);

        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm2_deep_new', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'deep_new' };
        await ctx.answerCbQuery();
        await ctx.reply('🔗 Envie o código/título da campanha (sem espaços, ex: promo_netflix):', forceReply());
    });

    bot.action(/^adm2_deep_copy_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const code = ctx.match[1];
        const d = st.deep_links.find(x => x.code === code);
        if (!d) return ctx.answerCbQuery('Não encontrado');
        const botUsername = (st.settings.telegramLink || '').split('/').pop() || 'SEU_BOT';
        const link = `https://t.me/${botUsername}?start=${code}`;
        await ctx.answerCbQuery('Copiado!');
        await ctx.reply(`🔗 Link da campanha *${d.title || code}*:\n\`${link}\``, { parse_mode: 'Markdown' });
    });

    bot.action(/^adm2_deep_del_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const code = ctx.match[1];
        st.deep_links = st.deep_links.filter(d => d.code !== code);
        db.save();
        db.logAudit(ctx.from.id, 'DEL_DEEPLINK', code);
        await ctx.answerCbQuery('Removido');
        await ctx.editMessageText('🗑️ Deep link removido.', kbBack('adm2_deep'));
    });

    // ================= HANDLER DE TEXTO (FORCE REPLY) =================
    bot.on('text', async (ctx, next) => {
        if (!isAdmin(ctx)) return next();
        const stt = stateMap[ctx.from.id];
        if (!stt) return next();

        const txt = ctx.message.text.trim();
        const st = pixService.ensurePixState(db.getState());

        if (stt.action === 'set_token') {
            stateMap[ctx.from.id] = null;
            st.settings.pixToken = txt.toLowerCase() === 'off' ? '' : txt;
            db.save();
            db.logAudit(ctx.from.id, 'SET_PIX_TOKEN', 'updated');
            return ctx.reply('✅ Token atualizado.', kbBack('adm2_pix_cfg'));
        }

        if (stt.action === 'set_email') {
            stateMap[ctx.from.id] = null;
            st.settings.pixPayerEmail = txt;
            db.save();
            db.logAudit(ctx.from.id, 'SET_PIX_EMAIL', txt);
            return ctx.reply('✅ E-mail atualizado.', kbBack('adm2_pix_cfg'));
        }

        if (stt.action === 'set_webhook') {
            stateMap[ctx.from.id] = null;
            st.settings.mpWebhookUrl = txt.toLowerCase() === 'off' ? '' : txt;
            db.save();
            db.logAudit(ctx.from.id, 'SET_PIX_WEBHOOK', st.settings.mpWebhookUrl);
            return ctx.reply('✅ Webhook atualizado.', kbBack('adm2_pix_cfg'));
        }

        if (stt.action === 'set_limits') {
            stateMap[ctx.from.id] = null;
            const p = txt.split('|').map(s => parseFloat(s.replace(',', '.')));
            if (p.length < 2 || isNaN(p[0]) || isNaN(p[1])) return ctx.reply('❌ Use: min | max', forceReply());
            st.settings.pixMin = p[0];
            st.settings.pixMax = p[1];
            db.save();
            db.logAudit(ctx.from.id, 'SET_PIX_LIMITS', txt);
            return ctx.reply(`✅ Limites atualizados: R$ ${money(p[0])} a R$ ${money(p[1])}.`, kbBack('adm2_pix_cfg'));
        }

        if (stt.action === 'set_expire') {
            stateMap[ctx.from.id] = null;
            const m = parseInt(txt, 10);
            if (isNaN(m) || m < 1) return ctx.reply('❌ Valor inválido.', forceReply());
            st.settings.pixExpireMinutes = m;
            db.save();
            db.logAudit(ctx.from.id, 'SET_PIX_EXPIRE', String(m));
            return ctx.reply(`✅ Expiração definida para ${m} minutos.`, kbBack('adm2_pix_cfg'));
        }

        if (stt.action === 'set_rem_min') {
            stateMap[ctx.from.id] = null;
            const m = parseInt(txt, 10);
            if (isNaN(m) || m < 1) return ctx.reply('❌ Valor inválido.', forceReply());
            st.settings.pixReminderMinutes = m;
            db.save();
            db.logAudit(ctx.from.id, 'SET_PIX_REMINDER_MIN', String(m));
            return ctx.reply(`✅ Lembrete definido para ${m} minutos.`, kbBack('adm2_pix_cfg'));
        }

        if (stt.action === 'pix_val_add') {
            stateMap[ctx.from.id] = null;
            const v = parseFloat(txt.replace(',', '.'));
            if (isNaN(v) || v <= 0) return ctx.reply('❌ Valor inválido.', forceReply());
            st.settings.pixPresetValues.push(v);
            db.save();
            db.logAudit(ctx.from.id, 'ADD_PIX_VALUE', String(v));
            return ctx.reply(`✅ Valor R$ ${money(v)} adicionado.`, kbBack('adm2_pix_vals'));
        }

        if (stt.action === 'pix_val_edit') {
            stateMap[ctx.from.id] = null;
            const v = parseFloat(txt.replace(',', '.'));
            if (isNaN(v) || v <= 0) return ctx.reply('❌ Valor inválido.', forceReply());
            st.settings.pixPresetValues[stt.idx] = v;
            db.save();
            db.logAudit(ctx.from.id, 'EDIT_PIX_VALUE', `${stt.idx} -> ${v}`);
            return ctx.reply(`✅ Valor atualizado para R$ ${money(v)}.`, kbBack('adm2_pix_vals'));
        }

        if (stt.action === 'manual_pix') {
            stateMap[ctx.from.id] = null;
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 2) return ctx.reply('❌ Use: número | valor', forceReply());
            const num = parts[0].replace(/\D/g, '');
            const amount = parseFloat(parts[1].replace(',', '.'));
            if (!num || isNaN(amount) || amount <= 0) return ctx.reply('❌ Dados inválidos.', forceReply());
            const u = db.getOrCreateUser(num);
            const res = await pixService.createPixCharge(u, amount);
            if (res.pendingExists) {
                return ctx.reply(`⚠️ Usuário já possui PIX pendente: \`${res.payment.id}\` — R$ ${money(res.payment.amount)}`, { parse_mode: 'Markdown', ...kbBack('adm2_home') });
            }
            const p = res.payment;
            if (waBridge) {
                const details = (st.messages.pixDetails || 'PIX R$ {amount}\nID: {txid}')
                    .replace(/{txid}/g, p.id)
                    .replace(/{amount}/g, money(p.amount))
                    .replace(/{expiry}/g, pixService.formatExpiry(p.expiresAt))
                    .replace(/{expire}/g, String(st.settings.pixExpireMinutes || 30));
                try {
                    const qrBuf = await pixService.generateQrBuffer(p.qrCode);
                    await waBridge.sendImage(num, qrBuf, details);
                    await waBridge.sendText(num, `🔑 Código PIX Copia e Cola:\n\n\`${p.qrCode}\``);
                } catch (e) {}
            }
            db.logAudit(ctx.from.id, 'MANUAL_PIX_CREATE', `${num} R$ ${amount}`);
            return ctx.reply(`✅ PIX manual gerado para ${num}!\nID: \`${p.id}\`\nValor: R$ ${money(p.amount)}`, { parse_mode: 'Markdown', ...kbBack('adm2_home') });
        }

        if (stt.action === 'pay_search') {
            stateMap[ctx.from.id] = null;
            const q = txt.replace(/[^a-zA-Z0-9]/g, '');
            const p = st.payments.find(x => String(x.id).includes(q) || String(x.number).includes(q));
            if (!p) return ctx.reply('❌ Nenhum pagamento encontrado.', kbBack('adm2_pix_list'));
            return ctx.reply(
                `📄 *PAGAMENTO ENCONTRADO*\n\n` +
                `🆔 ID: \`${p.id}\`\n` +
                `📱 Usuário: ${p.number}\n` +
                `💰 Valor: R$ ${money(p.amount)}\n` +
                `📌 Status: *${p.status}*\n` +
                `📅 Criado: ${new Date(p.createdAt).toLocaleString('pt-BR')}\n` +
                `📅 Expira: ${pixService.formatExpiry(p.expiresAt)}`,
                { parse_mode: 'Markdown', ...kbBack('adm2_pix_list') }
            );
        }

        if (stt.action === 'set_bonus_pct') {
            stateMap[ctx.from.id] = null;
            const v = parseFloat(txt.replace(',', '.'));
            if (isNaN(v) || v < 0) return ctx.reply('❌ Percentual inválido.', forceReply());
            st.settings.bonusPercent = v;
            db.save();
            db.logAudit(ctx.from.id, 'SET_BONUS_PCT', String(v));
            return ctx.reply(`✅ Bônus de depósito definido em ${v}%.`, kbBack('adm2_bonus_cfg'));
        }

        if (stt.action === 'bonus_mass') {
            stateMap[ctx.from.id] = null;
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 2) return ctx.reply('❌ Use: saldo | bônus', forceReply());
            const val = parseFloat(parts[0].replace(',', '.')) || 0;
            const bon = parseFloat(parts[1].replace(',', '.')) || 0;
            let c = 0;
            for (const u of Object.values(st.users || {})) {
                if (val > 0) u.balance = Number((Number(u.balance) + val).toFixed(2));
                if (bon > 0) u.bonus = Number((Number(u.bonus) + bon).toFixed(2));
                c++;
            }
            db.save();
            db.logAudit(ctx.from.id, 'BONUS_MASS', `${c} usuários +${val}/${bon}`);
            return ctx.reply(`✅ Aplicado em ${c} usuários.`, kbBack('adm2_bonus_cfg'));
        }

        if (stt.action === 'bonus_user') {
            stateMap[ctx.from.id] = null;
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 2) return ctx.reply('❌ Use: número | valor', forceReply());
            const num = parts[0].replace(/\D/g, '');
            const bon = parseFloat(parts[1].replace(',', '.'));
            if (!num || isNaN(bon) || bon <= 0) return ctx.reply('❌ Dados inválidos.', forceReply());
            const u = db.getOrCreateUser(num);
            u.bonus = Number((Number(u.bonus) + bon).toFixed(2));
            db.save();
            db.logAudit(ctx.from.id, 'BONUS_USER', `${num} +${bon}`);
            return ctx.reply(`✅ Bônus de R$ ${money(bon)} adicionado a ${num}. Novo bônus: R$ ${money(u.bonus)}`, kbBack('adm2_bonus_cfg'));
        }

        if (stt.action === 'set_ref_pct') {
            stateMap[ctx.from.id] = null;
            const v = parseFloat(txt.replace(',', '.'));
            if (isNaN(v) || v < 0) return ctx.reply('❌ Valor inválido.', forceReply());
            st.settings.referralPercent = v;
            db.save();
            db.logAudit(ctx.from.id, 'SET_REFERRAL_PCT', String(v));
            return ctx.reply(`✅ Comissão definida em ${v}%.`, kbBack('adm2_ref'));
        }

        if (stt.action === 'ref_manual') {
            stateMap[ctx.from.id] = null;
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 2) return ctx.reply('❌ Use: usuário | valor', forceReply());
            const num = parts[0].replace(/\D/g, '');
            const val = parseFloat(parts[1].replace(',', '.'));
            if (!num || isNaN(val) || val <= 0) return ctx.reply('❌ Dados inválidos.', forceReply());
            const u = db.getOrCreateUser(num);
            st.commissions.unshift({
                id: 'comm_' + Date.now(),
                userId: u.id,
                amount: val,
                sourcePurchaseId: 'manual',
                converted: false,
                createdAt: Date.now()
            });
            db.save();
            db.logAudit(ctx.from.id, 'MANUAL_COMMISSION', `${num} +${val}`);
            return ctx.reply(`✅ Comissão de R$ ${money(val)} lançada para ${num}.`, kbBack('adm2_ref'));
        }

        if (stt.action === 'gift_new') {
            stateMap[ctx.from.id] = null;
            const p = txt.split('|').map(s => s.trim());
            if (p.length < 3) return ctx.reply('❌ Use: valor | tipo | maxUsos | validadeDias', forceReply());
            const val = parseFloat(p[0].replace(',', '.'));
            if (isNaN(val) || val <= 0) return ctx.reply('❌ Valor inválido.', forceReply());
            const type = p[1].toLowerCase() === 'bonus' ? 'bonus' : 'saldo';
            const maxUses = parseInt(p[2], 10) || 1;
            const days = parseInt(p[3], 10) || 7;
            const code = 'DOGUINHA-' + Math.random().toString(36).slice(2, 8).toUpperCase();
            st.giftCodes.push({
                code,
                value: val,
                type,
                maxUses,
                uses: 0,
                active: true,
                expiresAt: Date.now() + days * 86400000,
                createdAt: Date.now()
            });
            db.save();
            db.logAudit(ctx.from.id, 'CREATE_GIFT', code);
            return ctx.reply(
                `🎟️ *Gift Code criado!*\n\nCódigo: \`${code}\`\nValor: R$ ${money(val)} (${type})\nUsos: 0/${maxUses}\nValidade: ${days} dias`,
                { parse_mode: 'Markdown', ...kbBack('adm2_gift') }
            );
        }

        if (stt.action === 'deep_new') {
            stateMap[ctx.from.id] = null;
            const code = txt.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
            if (!code) return ctx.reply('❌ Código inválido.', forceReply());
            st.deep_links.push({
                code,
                title: txt,
                createdAt: Date.now(),
                clicks: 0,
                users: [],
                purchases: [],
                revenue: 0
            });
            db.save();
            db.logAudit(ctx.from.id, 'CREATE_DEEPLINK', code);
            const botUsername = (st.settings.telegramLink || '').split('/').pop() || 'SEU_BOT';
            return ctx.reply(
                `🔗 *Deep Link criado!*\n\nCódigo: \`${code}\`\nLink: \`https://t.me/${botUsername}?start=${code}\``,
                { parse_mode: 'Markdown', ...kbBack('adm2_deep') }
            );
        }

        return next();
    });
}

module.exports = { registerAdminPanel2 };
