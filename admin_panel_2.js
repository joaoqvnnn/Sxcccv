const { Markup } = require('telegraf');
const db = require('./db');
const pixService = require('./pix_service');
const { isAdmin } = require('./admin_panel_1');

function money(v) { return db.fmtMoney(v); }

function kbBack(target = 'adm2_home') {
    return Markup.inlineKeyboard([[Markup.button.callback('⬅️ Voltar', target)]]);
}

function kbHome() {
    return Markup.inlineKeyboard([[Markup.button.callback('⬅️ Voltar ao Painel', 'adm_home')]]);
}

async function showPanel2Home(ctx) {
    const st = pixService.ensurePixState(db.getState());
    const pending = st.payments.filter(p => p.status === 'pending').length;
    const paidCount = st.payments.filter(p => p.status === 'approved').length;
    const text =
        `💳 *PAINEL ADMINISTRATIVO 2 — PAGAMENTOS & PARCEIROS*\n\n` +
        `💠 PIX Pendentes: *${pending}*\n` +
        `✅ PIX Pagos: *${paidCount}*\n` +
        `📦 Valores de recarga: *${st.settings.pixPresetValues.map(v => 'R$ ' + money(v)).join(' | ')}*\n` +
        `🎁 Bônus depósito: *${st.settings.bonusPercent}%*\n` +
        `🤝 Associados: *${st.settings.referralEnabled ? 'Ativo' : 'Inativo'} (${st.settings.referralPercent}%)*\n` +
        `🎟️ Gift Codes: *${st.giftCodes.length}*\n\n` +
        `Escolha uma seção:`;

    const kb = Markup.inlineKeyboard([
        [Markup.button.callback('💳 Configurar PIX', 'adm2_pix_cfg'), Markup.button.callback('💠 Valores de Recarga', 'adm2_pix_vals')],
        [Markup.button.callback('📄 Cobranças & Pagamentos', 'adm2_pix_list'), Markup.button.callback('🧾 Histórico Financeiro', 'adm2_tx')],
        [Markup.button.callback('🎁 Bônus de Depósito', 'adm2_bonus_cfg'), Markup.button.callback('🤝 Associados & Comissões', 'adm2_ref')],
        [Markup.button.callback('🎟️ Gift Codes', 'adm2_gift'), Markup.button.callback('🔗 Deep Links / Campanhas', 'adm2_deep')],
        [Markup.button.callback('⬅️ Voltar ao Painel Principal', 'adm_home')]
    ]);

    if (ctx.callbackQuery) {
        await ctx.editMessageText(text, { parse_mode: 'Markdown', ...kb }).catch(() => ctx.reply(text, { parse_mode: 'Markdown', ...kb }));
    } else {
        await ctx.reply(text, { parse_mode: 'Markdown', ...kb });
    }
}

function registerAdminPanel2(bot, waBridge) {
    const stateMap = {};

    // Entrada do Painel 2
    bot.action('adm2_home', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.answerCbQuery('Negado');
        stateMap[ctx.from.id] = null;
        await showPanel2Home(ctx);
    });

    // Também acessível pelo comando /admin2
    bot.command('admin2', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.reply('⛔ Acesso negado.');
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
            [Markup.button.callback('🌐 Editar Webhook', 'adm2_set_webhook'), Markup.button.callback('📉 Mín / 📈 Máx', 'adm2_set_limits')],
            [Markup.button.callback('⏳ Expiração', 'adm2_set_expire'), Markup.button.callback(s.pixReminderEnabled ? '🔕 Desativar Lembrete' : '🔔 Ativar Lembrete', 'adm2_tog_reminder')],
            [Markup.button.callback('⏱️ Tempo do Lembrete', 'adm2_set_rem_min')],
            [Markup.button.callback('⬅️ Voltar', 'adm2_home')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    const simplePrompts = {
        adm2_set_token: { action: 'set_token', msg: '🔑 Envie o Access Token do Mercado Pago (ou envie "off" para simulação):' },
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
            await ctx.reply(info.msg, { reply_markup: { force_reply: true } });
        });
    }

    bot.action('adm2_tog_reminder', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        st.settings.pixReminderEnabled = !st.settings.pixReminderEnabled;
        db.save();
        db.logAudit(ctx.from.id, 'TOGGLE_PIX_REMINDER', String(st.settings.pixReminderEnabled));
        await ctx.answerCbQuery(st.settings.pixReminderEnabled ? 'Lembrete ON' : 'Lembrete OFF');
        await ctx.editMessageText(`🔔 Lembrete agora está ${st.settings.pixReminderEnabled ? 'ATIVADO' : 'DESATIVADO'}.`, kbBack('adm2_pix_cfg'));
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
        await ctx.reply('➕ Envie o valor para adicionar (ex: 30 ou 9,90):', { reply_markup: { force_reply: true } });
    });

    bot.action(/^adm2_val_edit_(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'pix_val_edit', idx: Number(ctx.match[1]) };
        await ctx.answerCbQuery();
        await ctx.reply('✏️ Envie o novo valor (ex: 15 ou 12,50):', { reply_markup: { force_reply: true } });
    });

    bot.action(/^adm2_val_del_(\d+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const idx = Number(ctx.match[1]);
        st.settings.pixPresetValues.splice(idx, 1);
        db.save();
        db.logAudit(ctx.from.id, 'DEL_PIX_VALUE', String(idx));
        await ctx.answerCbQuery('Removido');
        await ctx.editMessageText('✅ Valor removido.', kbBack('adm2_pix_vals'));
    });

    // ================= COBRANÇAS & PAGAMENTOS =================
    bot.action('adm2_pix_list', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const pend = st.payments.filter(p => p.status === 'pending').slice(0, 10);
        const paid = st.payments.filter(p => p.status === 'approved').slice(0, 10);
        let txt = `📄 *COBRANÇAS PIX*\n\n`;
        txt += `⏳ *Pendentes (${st.payments.filter(p => p.status === 'pending').length})*\n`;
        pend.forEach(p => { txt += `• \`${p.id}\` — ${p.number} — R$ ${money(p.amount)}\n`; });
        txt += `\n✅ *Aprovadas (${st.payments.filter(p => p.status === 'approved').length})*\n`;
        paid.forEach(p => { txt += `• \`${p.id}\` — ${p.number} — R$ ${money(p.amount)}\n`; });

        const rows = pend.map(p => [
            Markup.button.callback(`✅ Marcar pago ${p.id.slice(-6)}`, `adm2_pay_ok_${p.id}`)
        ]);
        rows.push([Markup.button.callback('🔍 Buscar por ID', 'adm2_pay_search')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm2_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action(/^adm2_pay_ok_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const payId = ctx.match[1];
        const res = await pixService.approvePayment(payId, async (num, text) => {
            if (waBridge) await waBridge.sendText(`${num}@s.whatsapp.net`, text);
        }, bot.telegram);
        await ctx.answerCbQuery(res.ok ? 'Aprovado!' : `Não: ${res.reason}`);
        await ctx.editMessageText(res.ok ? `✅ Pagamento ${payId} aprovado manualmente e saldo creditado.` : `⚠️ Não foi possível aprovar (${res.reason}).`, kbBack('adm2_pix_list'));
    });

    bot.action('adm2_pay_search', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'pay_search' };
        await ctx.answerCbQuery();
        await ctx.reply('🔍 Envie o ID do pagamento:', { reply_markup: { force_reply: true } });
    });

    // ================= HISTÓRICO FINANCEIRO =================
    bot.action('adm2_tx', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const list = st.transactions.slice(0, 15);
        let txt = `🧾 *HISTÓRICO FINANCEIRO (${st.transactions.length})*\n\n`;
        if (!list.length) txt += 'Nenhuma transação registrada.';
        list.forEach(t => {
            txt += `• [${t.type}] ${t.userId} — R$ ${money(t.amount)} — ${t.description}\n`;
        });
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kbBack('adm2_home') }).catch(() => {});
    });

    // ================= BÔNUS DE DEPÓSITO =================
    bot.action('adm2_bonus_cfg', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const txt = `🎁 *BÔNUS DE DEPÓSITO*\n\nPercentual atual: *${st.settings.bonusPercent}%*\n\nQuando o cliente recarrega via PIX, esse percentual é adicionado ao campo de Bônus.`;
        await ctx.editMessageText(txt, {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [Markup.button.callback('✏️ Editar %', 'adm2_set_bonus_pct')],
                [Markup.button.callback('🎁 Dar Bônus em Massa', 'adm2_bonus_mass')],
                [Markup.button.callback('⬅️ Voltar', 'adm2_home')]
            ])
        }).catch(() => {});
    });

    bot.action('adm2_set_bonus_pct', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'set_bonus_pct' };
        await ctx.answerCbQuery();
        await ctx.reply('🎁 Envie o percentual de bônus (ex: 10 para 10%):', { reply_markup: { force_reply: true } });
    });

    bot.action('adm2_bonus_mass', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'bonus_mass' };
        await ctx.answerCbQuery();
        await ctx.reply('🎁 Envie no formato: `valor | bônus` para TODOS os usuários (ex: 2,00 | 2):', { reply_markup: { force_reply: true } });
    });

    // ================= ASSOCIADOS & COMISSÕES =================
    bot.action('adm2_ref', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        const txt =
            `🤝 *ASSOCIADOS & COMISSÕES*\n\n` +
            `Programa: *${st.settings.referralEnabled ? 'Ativo ✅' : 'Inativo ❌'}*\n` +
            `Comissão por venda: *${st.settings.referralPercent}%*\n` +
            `Indicações registradas: *${st.referrals.length}*\n` +
            `Comissões geradas: *${st.commissions.length}*`;
        await ctx.editMessageText(txt, {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [Markup.button.callback(st.settings.referralEnabled ? '❌ Desativar Programa' : '✅ Ativar Programa', 'adm2_tog_ref')],
                [Markup.button.callback('✏️ % Comissão', 'adm2_set_ref_pct'), Markup.button.callback('🏆 Top Associados', 'adm2_ref_top')],
                [Markup.button.callback('⬅️ Voltar', 'adm2_home')]
            ])
        }).catch(() => {});
    });

    bot.action('adm2_tog_ref', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        st.settings.referralEnabled = !st.settings.referralEnabled;
        db.save();
        db.logAudit(ctx.from.id, 'TOGGLE_REFERRAL', String(st.settings.referralEnabled));
        await ctx.answerCbQuery();
        await ctx.editMessageText(`🤝 Programa de associados ${st.settings.referralEnabled ? 'ATIVADO' : 'DESATIVADO'}.`, kbBack('adm2_ref'));
    });

    bot.action('adm2_set_ref_pct', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'set_ref_pct' };
        await ctx.answerCbQuery();
        await ctx.reply('✏️ Envie a porcentagem de comissão (ex: 10):', { reply_markup: { force_reply: true } });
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
        top.forEach(([uid, val], i) => { txt += `${i + 1}. ${uid} — R$ ${money(val)}\n`; });
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kbBack('adm2_ref') }).catch(() => {});
    });

    // ================= GIFT CODES =================
    bot.action('adm2_gift', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        let txt = `🎟️ *GIFT CODES (${st.giftCodes.length})*\n\n`;
        st.giftCodes.slice(0, 10).forEach(g => {
            txt += `• \`${g.code}\` — R$ ${money(g.value)} (${g.type}) | Usos: ${g.uses || 0}/${g.maxUses || 1} | ${g.active ? 'Ativo' : 'Inativo'}\n`;
        });
        const rows = st.giftCodes.slice(0, 10).map(g => [
            Markup.button.callback(g.active ? `❌ Revogar ${g.code}` : `✅ Reativar ${g.code}`, `adm2_gift_tog_${g.code}`)
        ]);
        rows.push([Markup.button.callback('➕ Criar Gift Code', 'adm2_gift_new')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm2_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm2_gift_new', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'gift_new' };
        await ctx.answerCbQuery();
        await ctx.reply('🎟️ Envie no formato:\n`Valor | Tipo(saldo ou bonus) | MaxUsos | Validade em dias`\nEx: `10 | saldo | 5 | 7`', { parse_mode: 'Markdown', reply_markup: { force_reply: true } });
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
        await ctx.editMessageText(`🎟️ Gift Code \`${code}\` agora está ${g.active ? 'ATIVO' : 'REVOGADO'}.`, { parse_mode: 'Markdown', ...kbBack('adm2_gift') });
    });

    // ================= DEEP LINKS / CAMPANHAS =================
    bot.action('adm2_deep', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = pixService.ensurePixState(db.getState());
        let txt = `🔗 *DEEP LINKS / CAMPANHAS (${st.deep_links.length})*\n\n`;
        st.deep_links.slice(0, 10).forEach(d => {
            txt += `• *${d.title}* — \`?start=${d.code}\`\n   👥 ${(d.users || []).length} usuários | 🛒 ${(d.purchases || []).length} compras | 💰 R$ ${money(d.revenue || 0)}\n\n`;
        });
        const rows = st.deep_links.slice(0, 10).map(d => [
            Markup.button.callback(`🗑️ Remover ${d.title.slice(0, 15)}`, `adm2_deep_del_${d.code}`)
        ]);
        rows.push([Markup.button.callback('➕ Criar Deep Link', 'adm2_deep_new')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm2_home')]);
        await ctx.editMessageText(txt || 'Nenhum link criado.', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm2_deep_new', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'deep_new' };
        await ctx.answerCbQuery();
        await ctx.reply('🔗 Envie o nome da campanha (ex: promo_netflix):', { reply_markup: { force_reply: true } });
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

    // ================= RESPOSTAS DE TEXTO DO PAINEL 2 =================
    bot.on('text', async (ctx, next) => {
        if (!isAdmin(ctx)) return next();
        const stt = stateMap[ctx.from.id];
        if (!stt) return next();

        const txt = ctx.message.text.trim();
        const st = pixService.ensurePixState(db.getState());

        if (stt.action === 'set_token') {
            stateMap[ctx.from.id] = null;
            st.settings.pixToken = txt.toLowerCase() === 'off' ? '' : txt;
            db.save(); db.logAudit(ctx.from.id, 'SET_PIX_TOKEN', 'updated');
            return ctx.reply('✅ Token atualizado.', kbBack('adm2_pix_cfg'));
        }
        if (stt.action === 'set_email') {
            stateMap[ctx.from.id] = null;
            st.settings.pixPayerEmail = txt;
            db.save(); db.logAudit(ctx.from.id, 'SET_PIX_EMAIL', txt);
            return ctx.reply('✅ E-mail atualizado.', kbBack('adm2_pix_cfg'));
        }
        if (stt.action === 'set_webhook') {
            stateMap[ctx.from.id] = null;
            st.settings.mpWebhookUrl = txt.toLowerCase() === 'off' ? '' : txt;
            db.save(); db.logAudit(ctx.from.id, 'SET_PIX_WEBHOOK', st.settings.mpWebhookUrl);
            return ctx.reply('✅ Webhook atualizado.', kbBack('adm2_pix_cfg'));
        }
        if (stt.action === 'set_limits') {
            stateMap[ctx.from.id] = null;
            const p = txt.split('|').map(s => parseFloat(s.replace(',', '.')));
            if (p.length < 2 || isNaN(p[0]) || isNaN(p[1])) return ctx.reply('❌ Use: min | max');
            st.settings.pixMin = p[0];
            st.settings.pixMax = p[1];
            db.save(); db.logAudit(ctx.from.id, 'SET_PIX_LIMITS', txt);
            return ctx.reply(`✅ Limites atualizados: R$ ${money(p[0])} a R$ ${money(p[1])}.`, kbBack('adm2_pix_cfg'));
        }
        if (stt.action === 'set_expire') {
            stateMap[ctx.from.id] = null;
            const m = parseInt(txt, 10);
            if (isNaN(m) || m < 1) return ctx.reply('❌ Valor inválido.');
            st.settings.pixExpireMinutes = m;
            db.save(); db.logAudit(ctx.from.id, 'SET_PIX_EXPIRE', String(m));
            return ctx.reply(`✅ Expiração definida para ${m} minutos.`, kbBack('adm2_pix_cfg'));
        }
        if (stt.action === 'set_rem_min') {
            stateMap[ctx.from.id] = null;
            const m = parseInt(txt, 10);
            if (isNaN(m) || m < 1) return ctx.reply('❌ Valor inválido.');
            st.settings.pixReminderMinutes = m;
            db.save(); db.logAudit(ctx.from.id, 'SET_PIX_REMINDER_MIN', String(m));
            return ctx.reply(`✅ Lembrete definido para ${m} minutos.`, kbBack('adm2_pix_cfg'));
        }
        if (stt.action === 'pix_val_add') {
            stateMap[ctx.from.id] = null;
            const v = parseFloat(txt.replace(',', '.'));
            if (isNaN(v) || v <= 0) return ctx.reply('❌ Valor inválido.');
            st.settings.pixPresetValues.push(v);
            db.save(); db.logAudit(ctx.from.id, 'ADD_PIX_VALUE', String(v));
            return ctx.reply(`✅ Valor R$ ${money(v)} adicionado.`, kbBack('adm2_pix_vals'));
        }
        if (stt.action === 'pix_val_edit') {
            stateMap[ctx.from.id] = null;
            const v = parseFloat(txt.replace(',', '.'));
            if (isNaN(v) || v <= 0) return ctx.reply('❌ Valor inválido.');
            st.settings.pixPresetValues[stt.idx] = v;
            db.save(); db.logAudit(ctx.from.id, 'EDIT_PIX_VALUE', `${stt.idx} -> ${v}`);
            return ctx.reply(`✅ Valor atualizado para R$ ${money(v)}.`, kbBack('adm2_pix_vals'));
        }
        if (stt.action === 'pay_search') {
            stateMap[ctx.from.id] = null;
            const p = st.payments.find(x => String(x.id) === txt);
            if (!p) return ctx.reply('❌ Pagamento não encontrado.', kbHome());
            return ctx.reply(
                `📄 *PAGAMENTO*\nID: \`${p.id}\`\nUsuário: ${p.number}\nValor: R$ ${money(p.amount)}\nStatus: *${p.status}*\nCriado: ${new Date(p.createdAt).toLocaleString('pt-BR')}`,
                { parse_mode: 'Markdown', ...kbBack('adm2_pix_list') }
            );
        }
        if (stt.action === 'set_bonus_pct') {
            stateMap[ctx.from.id] = null;
            const v = parseFloat(txt.replace(',', '.'));
            if (isNaN(v) || v < 0) return ctx.reply('❌ Percentual inválido.');
            st.settings.bonusPercent = v;
            db.save(); db.logAudit(ctx.from.id, 'SET_BONUS_PCT', String(v));
            return ctx.reply(`✅ Bônus de depósito definido em ${v}%.`, kbBack('adm2_bonus_cfg'));
        }
        if (stt.action === 'bonus_mass') {
            stateMap[ctx.from.id] = null;
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 2) return ctx.reply('❌ Use: valor | bonus');
            const val = parseFloat(parts[0].replace(',', '.'));
            const bon = parseFloat(parts[1].replace(',', '.'));
            if (isNaN(val) || isNaN(bon)) return ctx.reply('❌ Valores inválidos.');
            let c = 0;
            for (const u of Object.values(st.users)) {
                u.balance = Number((Number(u.balance) + val).toFixed(2));
                u.bonus = Number((Number(u.bonus) + bon).toFixed(2));
                c++;
            }
            db.save(); db.logAudit(ctx.from.id, 'BONUS_MASS', `${c} usuários +${val}/${bon}`);
            return ctx.reply(`✅ Bônus aplicado em ${c} usuários.`, kbBack('adm2_bonus_cfg'));
        }
        if (stt.action === 'set_ref_pct') {
            stateMap[ctx.from.id] = null;
            const v = parseFloat(txt.replace(',', '.'));
            if (isNaN(v) || v < 0) return ctx.reply('❌ Valor inválido.');
            st.settings.referralPercent = v;
            db.save(); db.logAudit(ctx.from.id, 'SET_REFERRAL_PCT', String(v));
            return ctx.reply(`✅ Comissão definida em ${v}%.`, kbBack('adm2_ref'));
        }
        if (stt.action === 'gift_new') {
            stateMap[ctx.from.id] = null;
            const p = txt.split('|').map(s => s.trim());
            if (p.length < 3) return ctx.reply('❌ Use: valor | tipo | maxUsos | validade');
            const val = parseFloat(p[0].replace(',', '.'));
            const type = p[1].toLowerCase() === 'bonus' ? 'bonus' : 'saldo';
            const maxUses = parseInt(p[2], 10) || 1;
            const days = parseInt(p[3], 10) || 7;
            const code = 'DOGUINHA-' + Math.random().toString(36).slice(2, 8).toUpperCase();
            st.giftCodes.push({
                code, value: val, type, maxUses, uses: 0,
                active: true, expiresAt: Date.now() + days * 86400000,
                createdAt: Date.now()
            });
            db.save(); db.logAudit(ctx.from.id, 'CREATE_GIFT', code);
            return ctx.reply(`🎟️ Gift Code criado:\n\`${code}\`\nValor: R$ ${money(val)} (${type})\nUsos: 0/${maxUses}`, { parse_mode: 'Markdown', ...kbBack('adm2_gift') });
        }
        if (stt.action === 'deep_new') {
            stateMap[ctx.from.id] = null;
            const code = txt.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
            if (!code) return ctx.reply('❌ Código inválido.');
            st.deep_links.push({
                code, title: txt, createdAt: Date.now(),
                clicks: 0, users: [], purchases: [], revenue: 0
            });
            db.save(); db.logAudit(ctx.from.id, 'CREATE_DEEPLINK', code);
            return ctx.reply(`🔗 Deep link criado!\nLink: \`https://t.me/SEU_BOT?start=${code}\``, { parse_mode: 'Markdown', ...kbBack('adm2_deep') });
        }

        return next();
    });
}

module.exports = { registerAdminPanel2 };
