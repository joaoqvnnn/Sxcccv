const { Markup } = require('telegraf');
const db = require('./db');
const { isAdmin } = require('./admin_panel_1');

function money(v) {
    return db.fmtMoney(v);
}

function forceReply() {
    return { reply_markup: { force_reply: true, selective: true } };
}

function kbBack(target = 'adm3_home') {
    return Markup.inlineKeyboard([[Markup.button.callback('⬅️ Voltar', target)]]);
}

function kbHome() {
    return Markup.inlineKeyboard([[Markup.button.callback('🏠 Painel Principal', 'adm_home')]]);
}

// Garante estruturas do Painel 3 no banco
function ensureP3State(st) {
    if (!Array.isArray(st.campaigns)) st.campaigns = [];
    if (!Array.isArray(st.carousels)) st.carousels = [];
    if (!Array.isArray(st.rate_limits_list)) st.rate_limits_list = [];
    if (!Array.isArray(st.error_logs)) st.error_logs = [];
    if (!st.antiflood) {
        st.antiflood = {
            enabled: true,
            limit: 8,
            windowSec: 10,
            blockMinutes: 10
        };
    }
    if (!st.settings.notifyPurchaseEnabled && st.settings.notifyPurchaseEnabled !== false) {
        st.settings.notifyPurchaseEnabled = true;
    }
    if (!st.settings.notifyStockEnabled && st.settings.notifyStockEnabled !== false) {
        st.settings.notifyStockEnabled = true;
    }
    if (typeof st.settings.lowStockAlert !== 'number') {
        st.settings.lowStockAlert = 3;
    }
    if (!st.messages.notifyPurchaseGroup) {
        st.messages.notifyPurchaseGroup =
            '🎉 *COMPRA REALIZADA COM SUCESSO!*\n\n' +
            '👤 *Cliente:* {number}\n' +
            '📦 *Produto:* {product}\n' +
            '💰 *Valor:* R$ {price}\n\n' +
            '🛍️ Garanta o seu também!';
    }
    if (!st.messages.notifyStockChannel) {
        st.messages.notifyStockChannel =
            '📦 *PRODUTO ABASTECIDO NO ESTOQUE!*\n\n' +
            '📦 *Produto:* {product}\n' +
            '💰 *Preço:* R$ {price}\n' +
            '📊 *Estoque atual:* {stock}\n\n' +
            '🔥 Aproveite antes que acabe!';
    }
    return st;
}

// Constrói botões interativos para o WhatsApp via waBridge
async function sendWaInteractive(waBridge, jidOrNumber, text, buttons = []) {
    if (!waBridge) return false;
    if (typeof waBridge.sendInteractive === 'function') {
        try {
            await waBridge.sendInteractive(jidOrNumber, { body: text, buttons });
            return true;
        } catch (e) {}
    }
    // Fallback: texto + links
    let fallback = text;
    buttons.forEach(b => {
        fallback += `\n\n👉 *${b.text}:* ${b.url || b.value || ''}`;
    });
    if (typeof waBridge.sendText === 'function') {
        await waBridge.sendText(jidOrNumber, fallback);
        return true;
    }
    return false;
}

// ============ NOTIFICAÇÕES AUTOMÁTICAS (EXPORTADAS PARA O INDEX/MEMBRO) ============

async function notifyPurchaseInGroup(waBridge, user, product) {
    const st = ensureP3State(db.getState());
    if (!st.settings.notifyPurchaseEnabled) return;
    const target = st.settings.notifyGroupJid || st.settings.groupJid;
    if (!target) return;

    const text = (st.messages.notifyPurchaseGroup || '')
        .replace(/{number}/g, user.number || user.id)
        .replace(/{product}/g, product.name)
        .replace(/{price}/g, money(product.price))
        .replace(/{store}/g, st.settings.storeName);

    const botUsername = (st.settings.telegramLink || '').split('/').pop() || 'SEU_BOT';
    const deepLink = `https://t.me/${botUsername}?start=buy_${product.id}`;

    const buttons = [
        { id: `buy_${product.id}`, text: '🛒 Comprar no Bot', type: 'url', url: deepLink }
    ];

    await sendWaInteractive(waBridge, target, text, buttons);
}

async function notifyStockInChannel(waBridge, product, stockCount) {
    const st = ensureP3State(db.getState());
    if (!st.settings.notifyStockEnabled) return;
    const target = st.settings.notifyChannelJid || st.settings.channelJid;
    if (!target) return;

    const text = (st.messages.notifyStockChannel || '')
        .replace(/{product}/g, product.name)
        .replace(/{price}/g, money(product.price))
        .replace(/{stock}/g, String(stockCount))
        .replace(/{store}/g, st.settings.storeName);

    const botUsername = (st.settings.telegramLink || '').split('/').pop() || 'SEU_BOT';
    const deepLink = `https://t.me/${botUsername}?start=catalog_${product.id}`;

    const buttons = [
        { id: `catalog_${product.id}`, text: '💎 Comprar Assinatura Premium', type: 'url', url: deepLink }
    ];

    await sendWaInteractive(waBridge, target, text, buttons);
}

// ============ ANTIFLOOD ============

function checkAntiflood(userId, isLegitCommand = false) {
    const st = ensureP3State(db.getState());
    const cfg = st.antiflood;
    if (!cfg.enabled || isLegitCommand) return { blocked: false };

    const key = String(userId);
    const now = Date.now();
    let entry = st.rate_limits_list.find(r => r.userId === key);
    if (!entry) {
        entry = { userId: key, hits: [], blockedUntil: 0 };
        st.rate_limits_list.push(entry);
    }

    if (entry.blockedUntil && entry.blockedUntil > now) {
        const remainingSec = Math.ceil((entry.blockedUntil - now) / 1000);
        const mm = Math.floor(remainingSec / 60);
        const ss = remainingSec % 60;
        return { blocked: true, remaining: `${mm}m ${ss}s` };
    }

    const windowMs = Number(cfg.windowSec || 10) * 1000;
    entry.hits = (entry.hits || []).filter(t => now - t <= windowMs);
    entry.hits.push(now);

    if (entry.hits.length > Number(cfg.limit || 8)) {
        entry.blockedUntil = now + Number(cfg.blockMinutes || 10) * 60 * 1000;
        db.save();
        db.logAudit('system', 'ANTIFLOOD_BLOCK', `${userId} por ${cfg.blockMinutes} min`);
        return { blocked: true, remaining: `${cfg.blockMinutes}m 0s` };
    }

    db.save();
    return { blocked: false };
}

// ============ LOOP DE CAMPANHAS AGENDADAS ============

function startCampaignLoop(waBridge) {
    setInterval(async () => {
        const st = ensureP3State(db.getState());
        const now = Date.now();
        for (const c of st.campaigns) {
            if (c.status !== 'scheduled' || Number(c.scheduledAt || 0) > now) continue;
            c.status = 'sending';
            db.save();
            await runCampaign(c, waBridge, st);
            c.status = 'sent';
            c.sentAt = Date.now();
            c.sentCount = (c.sentCount || 0);
            db.save();
            db.logAudit('system', 'CAMPAIGN_SENT', `${c.id} (${c.title})`);
        }
    }, 30000);
}

async function runCampaign(c, waBridge, st) {
    const targets = resolveCampaignTargets(c, st);
    for (const num of targets) {
        try {
            if (c.imageUrl) {
                if (typeof waBridge.sendImage === 'function') {
                    await waBridge.sendImage(num, c.imageUrl, c.content);
                } else {
                    await waBridge.sendText(num, c.content);
                }
            } else {
                await waBridge.sendText(num, c.content);
            }

            if (Array.isArray(c.buttons) && c.buttons.length) {
                await sendWaInteractive(waBridge, num, c.content, c.buttons);
            }
            c.sentCount = (c.sentCount || 0) + 1;
            await new Promise(r => setTimeout(r, 1200));
        } catch (e) {
            c.failCount = (c.failCount || 0) + 1;
            st.error_logs.unshift({
                id: 'err_' + Date.now(),
                context: 'campaign',
                message: e.message,
                createdAt: Date.now()
            });
            if (st.error_logs.length > 200) st.error_logs.length = 200;
        }
    }
    db.save();
}

function resolveCampaignTargets(c, st) {
    if (c.targetType === 'all') {
        return Object.values(st.users || {}).map(u => u.number).filter(Boolean);
    }
    if (c.targetType === 'active') {
        return Object.values(st.users || {})
            .filter(u => (st.purchases || []).some(p => p.userId === u.id))
            .map(u => u.number)
            .filter(Boolean);
    }
    if (c.targetType === 'specific') {
        return (c.targets || []).map(n => String(n).replace(/\D/g, '')).filter(Boolean);
    }
    return [];
}

// ============ REGISTRO DO PAINEL 3 ============

function registerAdminPanel3(bot, waBridge) {
    const stateMap = {};

    async function showPanel3Home(ctx) {
        const st = ensureP3State(db.getState());
        const scheduled = st.campaigns.filter(c => c.status === 'scheduled').length;
        const blocked = st.rate_limits_list.filter(r => r.blockedUntil > Date.now()).length;
        const errors = st.error_logs.length;

        const text =
            `📢 *PAINEL ADMINISTRATIVO 3 — CAMPANHAS, ANTIFLOOD & NOTIFICAÇÕES*\n\n` +
            `📣 Campanhas agendadas: *${scheduled}* | Total: *${st.campaigns.length}*\n` +
            `🎠 Carrosséis salvos: *${st.carousels.length}*\n` +
            `🛡️ Antiflood: *${st.antiflood.enabled ? `Ativo (${st.antiflood.limit} msg/${st.antiflood.windowSec}s -> ${st.antiflood.blockMinutes}m)` : 'Desativado'}*\n` +
            `🚫 Usuários bloqueados agora: *${blocked}*\n` +
            `🔔 Notif. Compra no Grupo: *${st.settings.notifyPurchaseEnabled ? 'Ativo' : 'Off'}*\n` +
            `📦 Notif. Estoque no Canal: *${st.settings.notifyStockEnabled ? 'Ativo' : 'Off'}*\n` +
            `🐞 Logs de erro: *${errors}*\n\n` +
            `Escolha uma seção:`;

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('📢 Campanhas & Transmissões', 'adm3_camp'), Markup.button.callback('🎠 Carrossel de Divulgação', 'adm3_carousel')],
            [Markup.button.callback('🛡️ Antiflood & Segurança', 'adm3_flood'), Markup.button.callback('🔔 Notificações Grupo/Canal', 'adm3_notify')],
            [Markup.button.callback('🐞 Logs de Erro & Sistema', 'adm3_logs'), Markup.button.callback('🧪 Testar Notificações', 'adm3_test_notif')],
            [Markup.button.callback('⬅️ Voltar ao Painel Principal', 'adm_home')]
        ]);

        if (ctx.callbackQuery) {
            await ctx.editMessageText(text, { parse_mode: 'Markdown', ...kb })
                .catch(() => ctx.reply(text, { parse_mode: 'Markdown', ...kb }));
        } else {
            await ctx.reply(text, { parse_mode: 'Markdown', ...kb });
        }
    }

    bot.action('adm3_home', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.answerCbQuery('Negado');
        stateMap[ctx.from.id] = null;
        await showPanel3Home(ctx);
    });

    bot.command('admin3', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.reply('⛔ Acesso negado.');
        await showPanel3Home(ctx);
    });

    // ================= CAMPANHAS & TRANSMISSÕES =================
    bot.action('adm3_camp', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        const list = st.campaigns.slice(0, 8);

        let txt = `📢 *CAMPANHAS & TRANSMISSÕES*\n\n`;
        if (!list.length) txt += 'Nenhuma campanha criada ainda.\n';
        list.forEach(c => {
            const dt = c.scheduledAt ? new Date(c.scheduledAt).toLocaleString('pt-BR') : 'Imediata';
            txt += `• *${c.title}* [${c.status}] — Alvo: ${c.targetType} — ${dt} — Enviados: ${c.sentCount || 0}\n`;
        });

        const rows = list.map(c => ([
            Markup.button.callback(`👁️ ${c.title.slice(0, 12)}`, `adm3_camp_view_${c.id}`),
            Markup.button.callback(c.status === 'paused' ? '▶️' : '⏸️', `adm3_camp_tog_${c.id}`),
            Markup.button.callback('🗑️', `adm3_camp_del_${c.id}`)
        ]));
        rows.push([Markup.button.callback('➕ Nova Campanha (Texto/Botões)', 'adm3_camp_new')]);
        rows.push([Markup.button.callback('⚡ Enviar Mensagem Individual', 'adm3_camp_single')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm3_home')]);

        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm3_camp_new', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'camp_new_step1' };
        await ctx.answerCbQuery();
        await ctx.reply(
            '➕ *NOVA CAMPANHA — PASSO 1/3*\n\n' +
            'Envie o *Título* e o *Conteúdo* no formato:\n`Título | Texto da mensagem | URL da imagem (opcional)`',
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    bot.action('adm3_camp_single', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'camp_single' };
        await ctx.answerCbQuery();
        await ctx.reply(
            '⚡ *MENSAGEM INDIVIDUAL*\n\nEnvie no formato:\n`número | Texto da mensagem`',
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    bot.action(/^adm3_camp_view_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const id = ctx.match[1];
        const st = ensureP3State(db.getState());
        const c = st.campaigns.find(x => x.id === id);
        if (!c) return ctx.answerCbQuery('Não encontrada');
        const txt =
            `📢 *CAMPANHA:* ${c.title}\n` +
            `📌 Status: *${c.status}*\n` +
            `🎯 Alvo: *${c.targetType}* (${(c.targets || []).length || 'todos'})\n` +
            `🖼️ Imagem: ${c.imageUrl || '-'}\n` +
            `📅 Agendada: ${c.scheduledAt ? new Date(c.scheduledAt).toLocaleString('pt-BR') : 'Imediata'}\n` +
            `✅ Enviados: *${c.sentCount || 0}* | Falhas: *${c.failCount || 0}*\n\n` +
            `📝 Conteúdo:\n${c.content}\n\n` +
            `🔘 Botões: ${(c.buttons || []).map(b => b.text).join(' | ') || '(nenhum)'}`;

        const rows = [
            [Markup.button.callback('🚀 Enviar Agora', `adm3_camp_send_${c.id}`)],
            [Markup.button.callback('⬅️ Voltar', 'adm3_camp')]
        ];
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action(/^adm3_camp_send_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const id = ctx.match[1];
        const st = ensureP3State(db.getState());
        const c = st.campaigns.find(x => x.id === id);
        if (!c) return ctx.answerCbQuery('Não encontrada');
        await ctx.answerCbQuery('Enviando...');
        await runCampaign(c, waBridge, st);
        c.status = 'sent';
        c.sentAt = Date.now();
        db.save();
        await ctx.editMessageText(`🚀 Campanha *${c.title}* enviada! Entregues: ${c.sentCount || 0}`, { parse_mode: 'Markdown', ...kbBack('adm3_camp') });
    });

    bot.action(/^adm3_camp_tog_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const c = ensureP3State(db.getState()).campaigns.find(x => x.id === ctx.match[1]);
        if (!c) return ctx.answerCbQuery('Não encontrada');
        c.status = c.status === 'paused' ? 'scheduled' : 'paused';
        db.save();
        await ctx.answerCbQuery(c.status === 'paused' ? 'Pausada' : 'Retomada');
        await ctx.editMessageText(`📢 Campanha *${c.title}* agora está *${c.status}*.`, { parse_mode: 'Markdown', ...kbBack('adm3_camp') });
    });

    bot.action(/^adm3_camp_del_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        st.campaigns = st.campaigns.filter(x => x.id !== ctx.match[1]);
        db.save();
        db.logAudit(ctx.from.id, 'DELETE_CAMPAIGN', ctx.match[1]);
        await ctx.answerCbQuery('Excluída');
        await ctx.editMessageText('🗑️ Campanha removida.', kbBack('adm3_camp'));
    });

    // ================= CARROSSEL DE DIVULGAÇÃO =================
    bot.action('adm3_carousel', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        let txt = `🎠 *CARROSSEL DE DIVULGAÇÃO (${st.carousels.length})*\n\n`;
        st.carousels.slice(0, 8).forEach(c => {
            txt += `• *${c.title}* — ${c.cards.length} cartões\n`;
        });
        const rows = st.carousels.slice(0, 8).map(c => ([
            Markup.button.callback(`🚀 Enviar ${c.title.slice(0, 14)}`, `adm3_car_send_${c.id}`),
            Markup.button.callback(`🗑️`, `adm3_car_del_${c.id}`)
        ]));
        rows.push([Markup.button.callback('➕ Criar Carrossel', 'adm3_car_new')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm3_home')]);

        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm3_car_new', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'car_new_title' };
        await ctx.answerCbQuery();
        await ctx.reply('🎠 *NOVO CARROSSEL*\n\nEnvie o *Título do carrossel*:', { parse_mode: 'Markdown', ...forceReply() });
    });

    bot.action(/^adm3_car_del_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        st.carousels = st.carousels.filter(x => x.id !== ctx.match[1]);
        db.save();
        await ctx.answerCbQuery('Excluído');
        await ctx.editMessageText('🗑️ Carrossel removido.', kbBack('adm3_carousel'));
    });

    bot.action(/^adm3_car_send_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        const car = st.carousels.find(x => x.id === ctx.match[1]);
        if (!car) return ctx.answerCbQuery('Não encontrado');
        const targets = Object.values(st.users || {}).map(u => u.number).filter(Boolean);
        await ctx.answerCbQuery(`Enviando para ${targets.length}...`);
        for (const num of targets) {
            try {
                if (typeof waBridge.sendCarousel === 'function') {
                    await waBridge.sendCarousel(num, car);
                } else {
                    for (const card of car.cards) {
                        const caption = `*${card.title}*\n${card.description}\n💰 R$ ${money(card.price)}`;
                        if (card.imageUrl && waBridge.sendImage) {
                            await waBridge.sendImage(num, card.imageUrl, caption);
                        } else {
                            await waBridge.sendText(num, `${caption}\n👉 ${card.buttonText}: ${card.buttonUrl}`);
                        }
                    }
                }
                await new Promise(r => setTimeout(r, 1200));
            } catch (e) {}
        }
        await ctx.reply('🚀 Carrossel enviado para todos os usuários.', kbBack('adm3_carousel'));
    });

    // ================= ANTIFLOOD & SEGURANÇA =================
    bot.action('adm3_flood', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        const cfg = st.antiflood;
        const now = Date.now();
        const blocked = st.rate_limits_list.filter(r => r.blockedUntil > now);

        let txt =
            `🛡️ *SEGURANÇA & ANTIFLOOD*\n\n` +
            `Status: *${cfg.enabled ? 'Ativado ✅' : 'Desativado ❌'}*\n` +
            `Limite: *${cfg.limit} mensagens* em *${cfg.windowSec}s*\n` +
            `Bloqueio: *${cfg.blockMinutes} minutos*\n` +
            `Bloqueados agora: *${blocked.length}*\n\n`;

        if (blocked.length) {
            txt += `🚫 *Bloqueados atuais:*\n`;
            blocked.slice(0, 10).forEach(b => {
                const rem = Math.ceil((b.blockedUntil - now) / 1000);
                txt += `• \`${b.userId}\` — faltam ${rem}s\n`;
            });
        }

        const rows = [
            [Markup.button.callback(cfg.enabled ? '❌ Desativar' : '✅ Ativar', 'adm3_flood_tog')],
            [Markup.button.callback('🔢 Limite / Janela', 'adm3_flood_set_limit'), Markup.button.callback('⏱️ Tempo Bloqueio', 'adm3_flood_set_block')],
            [Markup.button.callback('🔓 Desbloquear Todos', 'adm3_flood_clear')],
            [Markup.button.callback('🚫 Bloquear Número Manual', 'adm3_flood_ban_manual')],
            [Markup.button.callback('⬅️ Voltar', 'adm3_home')]
        ];

        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm3_flood_tog', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        st.antiflood.enabled = !st.antiflood.enabled;
        db.save();
        await ctx.answerCbQuery();
        await ctx.editMessageText(`🛡️ Antiflood *${st.antiflood.enabled ? 'ATIVADO' : 'DESATIVADO'}*.`, { parse_mode: 'Markdown', ...kbBack('adm3_flood') });
    });

    bot.action('adm3_flood_set_limit', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'flood_limit' };
        await ctx.answerCbQuery();
        await ctx.reply('🔢 Envie no formato: `limite | janela_segundos` (ex: 8 | 10):', { parse_mode: 'Markdown', ...forceReply() });
    });

    bot.action('adm3_flood_set_block', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'flood_block' };
        await ctx.answerCbQuery();
        await ctx.reply('⏱️ Envie o tempo de bloqueio em minutos (ex: 10):', forceReply());
    });

    bot.action('adm3_flood_clear', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        st.rate_limits_list.forEach(r => { r.blockedUntil = 0; r.hits = []; });
        db.save();
        db.logAudit(ctx.from.id, 'FLOOD_CLEAR_ALL', 'todos liberados');
        await ctx.answerCbQuery('Todos desbloqueados');
        await ctx.editMessageText('🔓 Todos os usuários foram desbloqueados.', kbBack('adm3_flood'));
    });

    bot.action('adm3_flood_ban_manual', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'flood_ban_manual' };
        await ctx.answerCbQuery();
        await ctx.reply('🚫 Envie no formato: `número | minutos` (ex: 5544999999999 | 30):', { parse_mode: 'Markdown', ...forceReply() });
    });

    // ================= NOTIFICAÇÕES GRUPO / CANAL =================
    bot.action('adm3_notify', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        const txt =
            `🔔 *NOTIFICAÇÕES AUTOMÁTICAS*\n\n` +
            `👥 Grupo de Compra: \`${st.settings.notifyGroupJid || st.settings.groupJid || '(não definido)'}\`\n` +
            `📢 Canal de Estoque: \`${st.settings.notifyChannelJid || st.settings.channelJid || '(não definido)'}\`\n\n` +
            `🛒 Notificar Compra no Grupo: *${st.settings.notifyPurchaseEnabled ? 'Ativo ✅' : 'Desativado ❌'}*\n` +
            `📦 Notificar Abastecimento no Canal: *${st.settings.notifyStockEnabled ? 'Ativo ✅' : 'Desativado ❌'}*\n\n` +
            `📝 *Template Compra:*\n${st.messages.notifyPurchaseGroup}\n\n` +
            `📝 *Template Estoque:*\n${st.messages.notifyStockChannel}`;

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback(st.settings.notifyPurchaseEnabled ? '❌ Desativar Compra' : '✅ Ativar Compra', 'adm3_notif_tog_buy')],
            [Markup.button.callback(st.settings.notifyStockEnabled ? '❌ Desativar Estoque' : '✅ Ativar Estoque', 'adm3_notif_tog_stock')],
            [Markup.button.callback('✏️ Template Compra', 'adm3_notif_edit_buy'), Markup.button.callback('✏️ Template Estoque', 'adm3_notif_edit_stock')],
            [Markup.button.callback('⬅️ Voltar', 'adm3_home')]
        ]);

        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action('adm3_notif_tog_buy', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        st.settings.notifyPurchaseEnabled = !st.settings.notifyPurchaseEnabled;
        db.save();
        await ctx.answerCbQuery();
        await ctx.editMessageText(`🛒 Notificação de compra *${st.settings.notifyPurchaseEnabled ? 'ATIVADA' : 'DESATIVADA'}*.`, { parse_mode: 'Markdown', ...kbBack('adm3_notify') });
    });

    bot.action('adm3_notif_tog_stock', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        st.settings.notifyStockEnabled = !st.settings.notifyStockEnabled;
        db.save();
        await ctx.answerCbQuery();
        await ctx.editMessageText(`📦 Notificação de estoque *${st.settings.notifyStockEnabled ? 'ATIVADA' : 'DESATIVADA'}*.`, { parse_mode: 'Markdown', ...kbBack('adm3_notify') });
    });

    bot.action('adm3_notif_edit_buy', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'edit_msg_p3', key: 'notifyPurchaseGroup', label: '🛒 Template Compra' };
        await ctx.answerCbQuery();
        const cur = ensureP3State(db.getState()).messages.notifyPurchaseGroup;
        await ctx.reply(
            `✏️ *Editando Template de Compra*\n\nVariáveis: \`{number}\`, \`{product}\`, \`{price}\`, \`{store}\`\n\nAtual:\n\`\`\`\n${cur}\n\`\`\`\n\nEnvie o novo texto:`,
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    bot.action('adm3_notif_edit_stock', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'edit_msg_p3', key: 'notifyStockChannel', label: '📦 Template Estoque' };
        await ctx.answerCbQuery();
        const cur = ensureP3State(db.getState()).messages.notifyStockChannel;
        await ctx.reply(
            `✏️ *Editando Template de Estoque*\n\nVariáveis: \`{product}\`, \`{price}\`, \`{stock}\`, \`{store}\`\n\nAtual:\n\`\`\`\n${cur}\n\`\`\`\n\nEnvie o novo texto:`,
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    // ================= TESTE DE NOTIFICAÇÕES =================
    bot.action('adm3_test_notif', async (ctx) => {
        if (!isAdmin(ctx)) return;
        await ctx.editMessageText(
            '🧪 *TESTAR NOTIFICAÇÕES*\n\nEscolha qual notificação deseja disparar em teste:',
            {
                parse_mode: 'Markdown',
                ...Markup.inlineKeyboard([
                    [Markup.button.callback('🛒 Testar Compra no Grupo', 'adm3_test_buy')],
                    [Markup.button.callback('📦 Testar Estoque no Canal', 'adm3_test_stock')],
                    [Markup.button.callback('⬅️ Voltar', 'adm3_home')]
                ])
            }
        ).catch(() => {});
    });

    bot.action('adm3_test_buy', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        const prod = (st.products || [])[0] || { id: 'test', name: 'Produto Teste', price: 9.9 };
        const fakeUser = { id: '5544999999999', number: '5544999999999' };
        await notifyPurchaseInGroup(waBridge, fakeUser, prod);
        await ctx.answerCbQuery('Enviado!');
        await ctx.reply('✅ Notificação de compra de teste enviada para o grupo.', kbBack('adm3_test_notif'));
    });

    bot.action('adm3_test_stock', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        const prod = (st.products || [])[0] || { id: 'test', name: 'Produto Teste', price: 9.9 };
        await notifyStockInChannel(waBridge, prod, 10);
        await ctx.answerCbQuery('Enviado!');
        await ctx.reply('✅ Notificação de estoque de teste enviada para o canal.', kbBack('adm3_test_notif'));
    });

    // ================= LOGS DE ERRO & SISTEMA =================
    bot.action('adm3_logs', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        const logs = st.error_logs.slice(0, 10);
        let txt = `🐞 *LOGS DE ERRO (${st.error_logs.length})*\n\n`;
        if (!logs.length) txt += 'Nenhum erro registrado.';
        logs.forEach(l => {
            txt += `• [${new Date(l.createdAt).toLocaleString('pt-BR')}] (${l.context}) ${l.message}\n`;
        });
        await ctx.editMessageText(txt, {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [Markup.button.callback('🗑️ Limpar Logs', 'adm3_logs_clear')],
                [Markup.button.callback('⬅️ Voltar', 'adm3_home')]
            ])
        }).catch(() => {});
    });

    bot.action('adm3_logs_clear', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP3State(db.getState());
        st.error_logs = [];
        db.save();
        db.logAudit(ctx.from.id, 'CLEAR_ERROR_LOGS', 'todos');
        await ctx.answerCbQuery('Logs limpos');
        await ctx.editMessageText('🗑️ Logs de erro limpos.', kbBack('adm3_logs'));
    });

    // ================= HANDLER DE TEXTO (FORCE REPLY) =================
    bot.on('text', async (ctx, next) => {
        if (!isAdmin(ctx)) return next();
        const stt = stateMap[ctx.from.id];
        if (!stt) return next();

        const txt = ctx.message.text.trim();
        const st = ensureP3State(db.getState());

        // Campanha - Passo 1: Título | Conteúdo | Imagem
        if (stt.action === 'camp_new_step1') {
            const p = txt.split('|').map(s => s.trim());
            if (p.length < 2) return ctx.reply('❌ Use: Título | Conteúdo | Imagem(opcional)', forceReply());
            stateMap[ctx.from.id] = {
                action: 'camp_new_step2',
                draft: { title: p[0], content: p[1], imageUrl: p[2] || '' }
            };
            return ctx.reply(
                '➕ *NOVA CAMPANHA — PASSO 2/3 (BOTÕES)*\n\n' +
                'Envie os botões separados por vírgula no formato:\n`Texto | https://link`\nOu envie `nenhum` para não ter botões.',
                { parse_mode: 'Markdown', ...forceReply() }
            );
        }

        // Campanha - Passo 2: Botões
        if (stt.action === 'camp_new_step2') {
            const draft = stt.draft;
            const buttons = [];
            if (txt.toLowerCase() !== 'nenhum') {
                for (const part of txt.split(',')) {
                    const [bText, bUrl] = part.split('|').map(s => s.trim());
                    if (bText && bUrl) buttons.push({ id: 'btn_' + Date.now() + buttons.length, text: bText, type: 'url', url: bUrl });
                }
            }
            stateMap[ctx.from.id] = {
                action: 'camp_new_step3',
                draft: { ...draft, buttons }
            };
            return ctx.reply(
                '➕ *NOVA CAMPANHA — PASSO 3/3 (ALVO E AGENDAMENTO)*\n\n' +
                'Envie no formato:\n`all | agora` (todos os usuários agora)\n' +
                '`active | agora` (apenas quem já comprou)\n' +
                '`specific | 5544999999999,5544888888888`\n' +
                'Ou agende: `all | 28/12/2026 20:30`',
                { parse_mode: 'Markdown', ...forceReply() }
            );
        }

        // Campanha - Passo 3: Alvo / Agendamento
        if (stt.action === 'camp_new_step3') {
            stateMap[ctx.from.id] = null;
            const draft = stt.draft;
            const parts = txt.split('|').map(s => s.trim());
            const targetType = ['all', 'active', 'specific'].includes(parts[0]) ? parts[0] : 'all';
            let targets = [];
            let scheduledAt = Date.now();
            let status = 'scheduled';

            if (targetType === 'specific') {
                targets = (parts[1] || '').split(',').map(n => n.replace(/\D/g, '')).filter(Boolean);
                status = 'scheduled';
            } else if (parts[1] && parts[1].toLowerCase() !== 'agora') {
                const d = new Date(parts[1]);
                if (!isNaN(d.getTime())) scheduledAt = d.getTime();
            }

            const camp = {
                id: 'camp_' + Date.now(),
                title: draft.title,
                content: draft.content,
                imageUrl: draft.imageUrl,
                buttons: draft.buttons || [],
                targetType,
                targets,
                scheduledAt,
                status,
                sentCount: 0,
                failCount: 0,
                createdAt: Date.now()
            };
            st.campaigns.unshift(camp);
            db.save();
            db.logAudit(ctx.from.id, 'CREATE_CAMPAIGN', camp.id);

            if (parts[1] && parts[1].toLowerCase() === 'agora') {
                await runCampaign(camp, waBridge, st);
                camp.status = 'sent';
                camp.sentAt = Date.now();
                db.save();
                return ctx.reply(`🚀 Campanha *${camp.title}* criada e enviada agora! Entregues: ${camp.sentCount || 0}`, { parse_mode: 'Markdown', ...kbBack('adm3_camp') });
            }
            return ctx.reply(`✅ Campanha *${camp.title}* agendada!\nStatus: ${camp.status}`, { parse_mode: 'Markdown', ...kbBack('adm3_camp') });
        }

        // Mensagem individual
        if (stt.action === 'camp_single') {
            stateMap[ctx.from.id] = null;
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 2) return ctx.reply('❌ Use: número | texto', forceReply());
            const num = parts[0].replace(/\D/g, '');
            const msg = parts.slice(1).join('|');
            try {
                await waBridge.sendText(num, msg);
                return ctx.reply(`✅ Mensagem enviada para ${num}.`, kbBack('adm3_camp'));
            } catch (e) {
                return ctx.reply(`❌ Erro ao enviar: ${e.message}`, kbBack('adm3_camp'));
            }
        }

        // Carrossel: Passo 1 - Título
        if (stt.action === 'car_new_title') {
            stateMap[ctx.from.id] = {
                action: 'car_new_cards',
                draft: { title: txt, cards: [] }
            };
            return ctx.reply(
                '🎠 *CARROSSEL — ADICIONAR CARTÃO*\n\n' +
                'Envie um cartão no formato:\n`Título | Descrição | Preço | TextoBotão | LinkBotão | URLImagem`\n\n' +
                'Quando terminar, envie `fim`.',
                { parse_mode: 'Markdown', ...forceReply() }
            );
        }

        // Carrossel: adicionar cartões
        if (stt.action === 'car_new_cards') {
            if (txt.toLowerCase() === 'fim') {
                const draft = stt.draft;
                stateMap[ctx.from.id] = null;
                if (draft.cards.length < 2) {
                    return ctx.reply('❌ Adicione pelo menos 2 cartões antes de finalizar.', kbBack('adm3_carousel'));
                }
                const car = {
                    id: 'car_' + Date.now(),
                    title: draft.title,
                    cards: draft.cards,
                    createdAt: Date.now()
                };
                st.carousels.unshift(car);
                db.save();
                db.logAudit(ctx.from.id, 'CREATE_CAROUSEL', car.id);
                return ctx.reply(`✅ Carrossel *${car.title}* salvo com ${car.cards.length} cartões!`, { parse_mode: 'Markdown', ...kbBack('adm3_carousel') });
            }
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 5) {
                return ctx.reply('❌ Formato: Título | Descrição | Preço | TextoBotão | LinkBotão | Imagem(opcional)', forceReply());
            }
            const [title, description, priceStr, buttonText, buttonUrl, imageUrl] = parts;
            stt.draft.cards.push({
                title,
                description,
                price: parseFloat(String(priceStr).replace(',', '.')) || 0,
                buttonText,
                buttonUrl,
                imageUrl: imageUrl || ''
            });
            return ctx.reply(`✅ Cartão ${stt.draft.cards.length} adicionado! Envie outro ou digite \`fim\`.`, { parse_mode: 'Markdown', ...forceReply() });
        }

        // Antiflood config
        if (stt.action === 'flood_limit') {
            stateMap[ctx.from.id] = null;
            const p = txt.split('|').map(s => parseInt(s.trim(), 10));
            if (p.length < 2 || isNaN(p[0]) || isNaN(p[1])) return ctx.reply('❌ Use: limite | janela_segundos', forceReply());
            st.antiflood.limit = p[0];
            st.antiflood.windowSec = p[1];
            db.save();
            return ctx.reply(`✅ Antiflood: ${p[0]} msg / ${p[1]}s.`, kbBack('adm3_flood'));
        }

        if (stt.action === 'flood_block') {
            stateMap[ctx.from.id] = null;
            const m = parseInt(txt, 10);
            if (isNaN(m) || m < 1) return ctx.reply('❌ Valor inválido.', forceReply());
            st.antiflood.blockMinutes = m;
            db.save();
            return ctx.reply(`✅ Tempo de bloqueio: ${m} minutos.`, kbBack('adm3_flood'));
        }

        if (stt.action === 'flood_ban_manual') {
            stateMap[ctx.from.id] = null;
            const p = txt.split('|').map(s => s.trim());
            const num = (p[0] || '').replace(/\D/g, '');
            const mins = parseInt(p[1], 10) || 10;
            if (!num) return ctx.reply('❌ Número inválido.', forceReply());
            let entry = st.rate_limits_list.find(r => r.userId === num);
            if (!entry) {
                entry = { userId: num, hits: [], blockedUntil: 0 };
                st.rate_limits_list.push(entry);
            }
            entry.blockedUntil = Date.now() + mins * 60 * 1000;
            db.save();
            db.logAudit(ctx.from.id, 'FLOOD_MANUAL_BAN', `${num} por ${mins}m`);
            return ctx.reply(`🚫 ${num} bloqueado por ${mins} minutos.`, kbBack('adm3_flood'));
        }

        // Template de notificação
        if (stt.action === 'edit_msg_p3') {
            stateMap[ctx.from.id] = null;
            st.messages[stt.key] = txt.replace(/\\n/g, '\n');
            db.save();
            db.logAudit(ctx.from.id, 'EDIT_MSG_P3', stt.key);
            return ctx.reply(`✅ ${stt.label} atualizado!`, kbBack('adm3_notify'));
        }

        return next();
    });
}

module.exports = {
    registerAdminPanel3,
    notifyPurchaseInGroup,
    notifyStockInChannel,
    checkAntiflood,
    startCampaignLoop,
    ensureP3State
};
