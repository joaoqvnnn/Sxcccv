const { Markup } = require('telegraf');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const { isAdmin } = require('./admin_panel_1');

function money(v) { return db.fmtMoney(v); }
function forceReply() { return { reply_markup: { force_reply: true, selective: true } }; }
function kbBack(target) { return Markup.inlineKeyboard([[Markup.button.callback('⬅️ Voltar', target || 'adm4_home')]]); }
function kbHome() { return Markup.inlineKeyboard([[Markup.button.callback('🏠 Painel Principal', 'adm_home')]]); }
function cleanNum(raw) { return String(raw || '').split('@')[0].split(':')[0].replace(/\D/g, ''); }
function isPrincipal(ctx) {
    const id = String(ctx.from?.id || '');
    if (id === String(process.env.ADMIN_CHAT_ID || '')) return true;
    const st = ensureP4State(db.getState());
    return (st.adminRoles && st.adminRoles[id] === 'principal');
}

// Verificações manuais de destinos do tipo newsletter (não verificáveis via Baileys)
const manualDestVerify = {}; // number -> { destId: true }

function ensureP4State(st) {
    if (!st) st = db.getState();
    if (!Array.isArray(st.destinations)) st.destinations = [];
    if (!Array.isArray(st.subscriptions)) st.subscriptions = [];
    if (!Array.isArray(st.deep_links)) st.deep_links = [];
    if (!Array.isArray(st.campaigns)) st.campaigns = [];
    if (!Array.isArray(st.admins)) st.admins = [];
    if (!st.adminRoles || typeof st.adminRoles !== 'object') st.adminRoles = {};
    if (!st.messages) st.messages = {};
    if (!st.settings) st.settings = {};
    if (!st.settings.lowStockLastAlert) st.settings.lowStockLastAlert = {};

    const msgDefaults = {
        pixReminder: '🔔 *VOCÊ AINDA NÃO REALIZOU SEU PAGAMENTO!*\n\nIdentificamos que sua cobrança PIX continua pendente.\n\n💰 Valor: R$ {amount}\n🆔 Pedido: {txid}\n\nSe ainda deseja concluir sua recarga, utilize o código PIX abaixo.',
        maintenanceText: '🛠️ *MANUTENÇÃO EM ANDAMENTO*\n\nEstamos realizando melhorias. Voltamos em breve!',
        noStock: '❌ Produto sem estoque no momento.',
        productUnavailable: '❌ Produto indisponível.',
        invalidValue: '❌ Valor inválido.',
        expiredRequest: '⏰ SOLICITAÇÃO EXPIRADA!\n\nO tempo para informar o valor terminou.\nSua solicitação foi cancelada.',
        lowStockAdminAlert: '⚠️ *ALERTA DE ESTOQUE BAIXO*\n\nLoja: {store}',
        subscriptionExpired: '⏰ Sua assinatura de {product} expirou. Renove para continuar usando.',
        bonusInsufficient: '⚠️ SALDO INSUFICIENTE!\n💎 Seu bônus atual: R$ {bonus}',
        bonusExpired: '⏰ SOLICITAÇÃO EXPIRADA!\n💎 Seus bônus continuam disponíveis: R$ {bonus}',
        pixLimitMin: '⚠️ VALOR ABAIXO DO LIMITE!\nO valor mínimo permitido é R$ {min}.',
        pixLimitMax: '⚠️ VALOR ACIMA DO LIMITE!\nO valor máximo permitido é R$ {max}.'
    };
    for (const k in msgDefaults) {
        if (!st.messages[k]) st.messages[k] = msgDefaults[k];
    }

    const setDefaults = {
        backupAutoEnabled: false,
        backupIntervalHours: 24,
        backupAdminChatId: '',
        lastBackupAt: 0,
        lowStockAlert: 3,
        lowStockAlertEnabled: true,
        bonusTimeoutSeconds: 80,
        depositCommissionPercent: 0,
        webhookSecret: '',
        botWhatsAppNumber: '',
        antiFloodExemptStates: true
    };
    for (const k in setDefaults) {
        if (st.settings[k] === undefined) st.settings[k] = setDefaults[k];
    }

    const mainId = String(process.env.ADMIN_CHAT_ID || '');
    if (mainId && !st.adminRoles[mainId]) st.adminRoles[mainId] = 'principal';

    // Normaliza deep links antigos
    st.deep_links.forEach(d => {
        if (typeof d.clicks !== 'number') d.clicks = 0;
        if (!Array.isArray(d.users)) d.users = [];
        if (!Array.isArray(d.purchases)) d.purchases = [];
        if (typeof d.revenue !== 'number') d.revenue = 0;
    });
    return st;
}

// ============ DESTINOS MÚLTIPLOS ============
function participantIdentitySet(p) {
    const set = new Set();
    if (!p) return set;
    if (typeof p === 'string') {
        const s = p.toLowerCase();
        set.add(s);
        const n = cleanNum(s);
        if (n) set.add(n);
        return set;
    }
    [p.id, p.phoneNumber, p.jid, p.lid].filter(Boolean).forEach(raw => {
        const s = String(raw).toLowerCase();
        set.add(s);
        const n = cleanNum(s);
        if (n) set.add(n);
    });
    return set;
}

async function isNumberInGroup(sock, groupJid, number) {
    if (!sock || !groupJid || !groupJid.endsWith('@g.us')) return false;
    const target = cleanNum(number);
    try {
        const meta = await sock.groupMetadata(groupJid);
        const parts = meta?.participants || [];
        return parts.some(p => {
            const ids = participantIdentitySet(p);
            for (const id of ids) if (cleanNum(id) === target) return true;
            return false;
        });
    } catch (e) {
        return false;
    }
}

async function verifyAllDestinations(sock, number) {
    const st = ensureP4State(db.getState());
    const dests = (st.destinations || []).filter(d => d.required !== false);
    if (!dests.length) return { ok: true, details: [] };
    let ok = true;
    const details = [];
    for (const d of dests) {
        let inDest = false;
        if (d.type === 'group' && d.jid && d.jid.endsWith('@g.us')) {
            inDest = await isNumberInGroup(sock, d.jid, number);
        } else if (d.type === 'channel' || (d.jid && d.jid.endsWith('@newsletter'))) {
            inDest = !!(manualDestVerify[number] && manualDestVerify[number][d.id]);
        } else {
            inDest = true;
        }
        if (!inDest) ok = false;
        details.push({ id: d.id, name: d.name, type: d.type, ok: inDest });
    }
    return { ok, details };
}

function markNewsletterDestinationsManualVerified(number) {
    const st = ensureP4State(db.getState());
    if (!manualDestVerify[number]) manualDestVerify[number] = {};
    for (const d of st.destinations || []) {
        if (d.type === 'channel' || (d.jid && d.jid.endsWith('@newsletter')) || !d.jid) {
            manualDestVerify[number][d.id] = true;
        }
    }
}

// ============ DEEP LINKS / ATRIBUIÇÃO ============
function attributeIncomingCode(user, text) {
    const st = ensureP4State(db.getState());
    const raw = String(text || '').trim();
    const m = raw.match(/^(?:start|ref|promo|buy|camp|link)[_\s-]?([a-zA-Z0-9_-]{2,})$/i);
    if (!m) return null;
    const code = m[1].toLowerCase();

    // Indicação de associado: ref_<userId>
    if (code.startsWith('ref_') || /^ref/i.test(m[0])) {
        const refId = cleanNum(code.replace(/^ref[_-]?/i, ''));
        if (refId && refId !== user.id && !user.referrer) {
            if (!db.getState().users[refId]) { /* refere-se a id existente? opcional */ }
            user.referrer = refId;
            if (!Array.isArray(st.referrals)) st.referrals = [];
            st.referrals.unshift({ id: 'ref_' + Date.now(), referrerId: refId, referredId: user.id, createdAt: Date.now() });
            db.save();
        }
    }

    const link = (st.deep_links || []).find(d => String(d.code).toLowerCase() === code);
    if (link) {
        link.clicks = (link.clicks || 0) + 1;
        if (!link.users.includes(user.id)) link.users.push(user.id);
        user.deepLinkCode = link.code;
        db.save();
    }
    return link;
}

function trackDeepLinkPurchase(user, purchase) {
    const st = ensureP4State(db.getState());
    if (!user.deepLinkCode) return;
    const link = (st.deep_links || []).find(d => d.code === user.deepLinkCode);
    if (!link) return;
    if (!link.purchases.includes(purchase.id)) link.purchases.push(purchase.id);
    link.revenue = Number((Number(link.revenue || 0) + Number(purchase.price || 0)).toFixed(2));
    db.save();
}

// ============ ASSINATURAS ============
function createSubscriptionForPurchase(user, product, purchase) {
    const st = ensureP4State(db.getState());
    const days = Number(product.durationDays || 0);
    if (!days || days <= 0) return null;
    const sub = {
        id: 'sub_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
        userId: user.id,
        productId: product.id,
        productName: product.name,
        purchaseId: purchase.id,
        expiresAt: Date.now() + days * 86400000,
        active: true,
        createdAt: Date.now()
    };
    st.subscriptions.unshift(sub);
    db.save();
    return sub;
}

function expireSubscriptions() {
    const st = ensureP4State(db.getState());
    const now = Date.now();
    let changed = false;
    const expired = [];
    for (const s of st.subscriptions) {
        if (s.active && Number(s.expiresAt) <= now) {
            s.active = false;
            expired.push(s);
            changed = true;
        }
    }
    if (changed) db.save();
    return expired;
}

// ============ ALERTA DE ESTOQUE BAIXO ============
async function checkLowStock(waBridge, bot) {
    const st = ensureP4State(db.getState());
    if (!st.settings.lowStockAlertEnabled) return;
    const threshold = Number(st.settings.lowStockAlert || 3);
    const alerts = [];
    for (const p of st.products || []) {
        const cnt = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
        const last = st.settings.lowStockLastAlert[p.id] || 0;
        if (cnt <= threshold && Date.now() - last > 6 * 3600000) {
            alerts.push({ p, cnt });
            st.settings.lowStockLastAlert[p.id] = Date.now();
        }
    }
    if (!alerts.length) return;
    db.save();
    let txt = (st.messages.lowStockAdminAlert || '⚠️ Estoque baixo').replace(/{store}/g, st.settings.storeName);
    txt += '\n\n' + alerts.map(a => '• ' + a.p.name + ' — restam ' + a.cnt).join('\n');
    if (process.env.ADMIN_CHAT_ID) {
        try { await bot.telegram.sendMessage(process.env.ADMIN_CHAT_ID, txt, { parse_mode: 'Markdown' }); } catch (e) {}
    }
    const target = st.settings.notifyGroupJid || st.settings.groupJid;
    if (target && waBridge) {
        try { await waBridge.sendText(target, txt); } catch (e) {}
    }
}

// ============ CARROSSEL REAL ============
async function sendCarouselReal(waBridge, target, carousel) {
    if (!waBridge || !carousel || !Array.isArray(carousel.cards)) return;
    for (const card of carousel.cards) {
        const caption = '*' + card.title + '*\n' + (card.description || '') + '\n💰 R$ ' + money(card.price);
        if (card.imageUrl) {
            try { await waBridge.sendImage(target, card.imageUrl, caption); }
            catch (e) { await waBridge.sendText(target, caption); }
        } else {
            await waBridge.sendText(target, caption);
        }
        if (card.buttonText && card.buttonUrl) {
            try {
                await waBridge.sendInteractive(target, {
                    body: '🛒 ' + card.title,
                    buttons: [{ id: 'car_' + Date.now(), text: card.buttonText, type: 'url', url: card.buttonUrl }]
                });
            } catch (e) {}
        }
        await new Promise(r => setTimeout(r, 800));
    }
}

// ============ BACKUP AUTOMÁTICO ============
let autoBackupTimer = null;

function startAutoBackup(bot) {
    if (autoBackupTimer) clearInterval(autoBackupTimer);
    autoBackupTimer = setInterval(async () => {
        const st = ensureP4State(db.getState());
        if (!st.settings.backupAutoEnabled) return;
        const intervalH = Number(st.settings.backupIntervalHours || 24);
        const last = Number(st.settings.lastBackupAt || 0);
        if (Date.now() - last < intervalH * 3600000) return;
        const data = JSON.stringify(st, null, 2);
        const target = st.settings.backupAdminChatId || process.env.ADMIN_CHAT_ID;
        if (!target) return;
        try {
            await bot.telegram.sendDocument(target, {
                source: Buffer.from(data, 'utf8'),
                filename: 'backup_auto_' + Date.now() + '.json'
            }, { caption: '💾 Backup automático — ' + new Date().toLocaleString('pt-BR') });
            st.settings.lastBackupAt = Date.now();
            db.save();
        } catch (e) {}
    }, 10 * 60 * 1000);
}

// ============ REGISTRO DO PAINEL 4 ============
function registerAdminPanel4(bot, waBridge) {
    const stateMap = {};

    const ADV_MSG_LABELS = {
        pixReminder: '🔔 Lembrete de PIX',
        maintenanceText: '🛠️ Manutenção',
        noStock: '❌ Sem Estoque',
        productUnavailable: '❌ Produto Indisponível',
        invalidValue: '❌ Valor Inválido',
        expiredRequest: '⏰ Solicitação Expirada',
        lowStockAdminAlert: '⚠️ Alerta Estoque Baixo',
        subscriptionExpired: '⏰ Assinatura Expirada',
        bonusInsufficient: '⚠️ Bônus Insuficiente',
        bonusExpired: '⏰ Bônus Expirado',
        pixLimitMin: '📉 PIX Abaixo do Mínimo',
        pixLimitMax: '📈 PIX Acima do Máximo'
    };

    async function showHome(ctx) {
        const st = ensureP4State(db.getState());
        const dests = st.destinations.length;
        const subs = st.subscriptions.filter(s => s.active).length;
        const deeps = st.deep_links.length;
        const lowStockCount = (st.products || []).filter(p => {
            const cnt = (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length;
            return cnt <= Number(st.settings.lowStockAlert || 3);
        }).length;

        const text =
            '⚙️ *PAINEL ADMINISTRATIVO 4 — COMPLEMENTOS & CORREÇÕES*\n\n' +
            '🔐 Destinos obrigatórios: *' + dests + '*\n' +
            '🔗 Deep links: *' + deeps + '*\n' +
            '⏳ Assinaturas ativas: *' + subs + '*\n' +
            '📉 Produtos com estoque baixo: *' + lowStockCount + '*\n' +
            '💾 Backup automático: *' + (st.settings.backupAutoEnabled ? 'Ativo (' + st.settings.backupIntervalHours + 'h)' : 'Desativado') + '*\n' +
            '🛡️ Webhook Secret: *' + (st.settings.webhookSecret ? 'Configurado ✅' : 'Não definido ⚠️') + '*\n' +
            '🤝 Comissão por recarga: *' + st.settings.depositCommissionPercent + '%*\n\n' +
            'Escolha uma seção:';

        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('🔐 Destinos Obrigatórios', 'adm4_dest'), Markup.button.callback('🔗 Deep Links', 'adm4_deep')],
            [Markup.button.callback('🎠 Carrossel com Imagens', 'adm4_car'), Markup.button.callback('⏳ Assinaturas & Vencimentos', 'adm4_subs')],
            [Markup.button.callback('🎁 Tempo do Bônus', 'adm4_bonus'), Markup.button.callback('📉 Alerta Estoque Baixo', 'adm4_lowstock')],
            [Markup.button.callback('🧾 Mensagens Avançadas', 'adm4_msgs'), Markup.button.callback('👮 Permissões de Admins', 'adm4_admins')],
            [Markup.button.callback('📊 Relatórios de Campanhas', 'adm4_reports'), Markup.button.callback('💾 Backup Automático', 'adm4_backup')],
            [Markup.button.callback('🛡️ Webhook Secret', 'adm4_sec'), Markup.button.callback('🤝 Comissão por Recarga', 'adm4_depcom')],
            [Markup.button.callback('⚡ Ações de Sistema', 'adm4_sys')],
            [Markup.button.callback('⬅️ Voltar ao Painel Principal', 'adm_home')]
        ]);

        if (ctx.callbackQuery) {
            await ctx.editMessageText(text, { parse_mode: 'Markdown', ...kb })
                .catch(() => ctx.reply(text, { parse_mode: 'Markdown', ...kb }));
        } else {
            await ctx.reply(text, { parse_mode: 'Markdown', ...kb });
        }
    }

    bot.action('adm4_home', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.answerCbQuery('Negado');
        stateMap[ctx.from.id] = null;
        await showHome(ctx);
    });

    bot.command('admin4', async (ctx) => {
        if (!isAdmin(ctx)) return ctx.reply('⛔ Acesso negado.');
        await showHome(ctx);
    });

    // ================= DESTINOS OBRIGATÓRIOS =================
    bot.action('adm4_dest', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        let txt = '🔐 *DESTINOS OBRIGATÓRIOS (' + st.destinations.length + ')*\n\n';
        if (!st.destinations.length) txt += 'Nenhum destino configurado. Use o botão abaixo para adicionar.';
        st.destinations.forEach((d, i) => {
            txt += (i + 1) + '. *' + d.name + '* [' + d.type + ']\n';
            txt += '   Link: ' + (d.link || '-') + '\n';
            txt += '   JID: `' + (d.jid || '-') + '`\n\n';
        });
        const rows = st.destinations.slice(0, 8).map(d => ([
            Markup.button.callback('✏️ ' + d.name.slice(0, 14), 'adm4_dest_edit_' + d.id),
            Markup.button.callback('🗑️', 'adm4_dest_del_' + d.id)
        ]));
        rows.push([Markup.button.callback('➕ Adicionar Destino', 'adm4_dest_add')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm4_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm4_dest_add', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'dest_add' };
        await ctx.answerCbQuery();
        await ctx.reply(
            '➕ *NOVO DESTINO OBRIGATÓRIO*\n\nEnvie no formato:\n`Nome | tipo(group/channel) | link | JID(opcional)`\n\nEx: `Canal Oficial | channel | https://whatsapp.com/channel/... | 120363...@newsletter`\nEx: `Grupo VIP | group | https://chat.whatsapp.com/... | 120363...@g.us`\n\nTipos: `group` (verificação automática) ou `channel` (newsletter — verificação manual).',
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    bot.action(/^adm4_dest_edit_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const id = ctx.match[1];
        stateMap[ctx.from.id] = { action: 'dest_edit', id };
        await ctx.answerCbQuery();
        await ctx.reply('✏️ Envie os novos dados no formato:\n`Nome | tipo(group/channel) | link | JID`', { parse_mode: 'Markdown', ...forceReply() });
    });

    bot.action(/^adm4_dest_del_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const id = ctx.match[1];
        const st = ensureP4State(db.getState());
        st.destinations = st.destinations.filter(d => d.id !== id);
        db.save();
        db.logAudit(ctx.from.id, 'DEL_DESTINATION', id);
        await ctx.answerCbQuery('Removido');
        await ctx.editMessageText('🗑️ Destino removido.', kbBack('adm4_dest'));
    });

    // ================= DEEP LINKS =================
    bot.action('adm4_deep', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        let txt = '🔗 *DEEP LINKS WHATSAPP (' + st.deep_links.length + ')*\n\n';
        if (!st.deep_links.length) txt += 'Nenhum deep link criado.';
        st.deep_links.slice(0, 10).forEach(d => {
            txt += '• *' + (d.title || d.code) + '* — `start ' + d.code + '`\n';
            txt += '   👁️ ' + (d.clicks || 0) + ' acessos | 👥 ' + (d.users || []).length + ' usuários | 🛒 ' + (d.purchases || []).length + ' compras | 💰 R$ ' + money(d.revenue || 0) + '\n\n';
        });
        const rows = st.deep_links.slice(0, 8).map(d => ([
            Markup.button.callback('📋 Copiar ' + d.code.slice(0, 10), 'adm4_deep_copy_' + d.code),
            Markup.button.callback('🗑️', 'adm4_deep_del_' + d.code)
        ]));
        rows.push([Markup.button.callback('➕ Criar Deep Link', 'adm4_deep_new')]);
        rows.push([Markup.button.callback('📱 Número do Bot WhatsApp', 'adm4_deep_num'), Markup.button.callback('⬅️ Voltar', 'adm4_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm4_deep_num', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'set_wa_number' };
        await ctx.answerCbQuery();
        await ctx.reply('📱 Envie o número do WhatsApp do bot com DDI (apenas dígitos):\nEx: `5544999999999`', { reply_markup: { force_reply: true } });
    });

    bot.action('adm4_deep_new', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'deep_new' };
        await ctx.answerCbQuery();
        await ctx.reply(
            '➕ *NOVO DEEP LINK*\n\nEnvie no formato:\n`Código | Título | ProdutoId(opcional)`\nEx: `promo_netflix | Promo Netflix | prod_example`',
            { parse_mode: 'Markdown', ...forceReply() }
        );
    });

    bot.action(/^adm4_deep_copy_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const code = ctx.match[1];
        const st = ensureP4State(db.getState());
        const num = String(st.settings.botWhatsAppNumber || '').replace(/\D/g, '');
        const link = num
            ? 'https://wa.me/' + num + '?text=' + encodeURIComponent('start ' + code)
            : 'https://wa.me/SEU_NUMERO?text=' + encodeURIComponent('start ' + code);
        await ctx.answerCbQuery('Link gerado');
        await ctx.reply('🔗 Deep Link para WhatsApp:\n`' + link + '`', { parse_mode: 'Markdown' });
    });

    bot.action(/^adm4_deep_del_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const code = ctx.match[1];
        const st = ensureP4State(db.getState());
        st.deep_links = st.deep_links.filter(d => d.code !== code);
        db.save();
        db.logAudit(ctx.from.id, 'DEL_DEEPLINK', code);
        await ctx.answerCbQuery('Removido');
        await ctx.editMessageText('🗑️ Deep link removido.', kbBack('adm4_deep'));
    });

    // ================= CARROSSEL COM IMAGENS =================
    bot.action('adm4_car', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        let txt = '🎠 *CARROSSEL COM IMAGENS (' + (st.carousels || []).length + ')*\n\n';
        (st.carousels || []).slice(0, 8).forEach(c => {
            txt += '• *' + c.title + '* — ' + (c.cards || []).length + ' cartões\n';
        });
        const rows = (st.carousels || []).slice(0, 6).map(c => ([
            Markup.button.callback('🧪 Teste ' + c.title.slice(0, 10), 'adm4_car_test_' + c.id),
            Markup.button.callback('🚀 Todos', 'adm4_car_all_' + c.id),
            Markup.button.callback('🗑️', 'adm4_car_del_' + c.id)
        ]));
        rows.push([Markup.button.callback('➕ Criar Carrossel', 'adm4_car_new')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm4_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm4_car_new', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'car_title' };
        await ctx.answerCbQuery();
        await ctx.reply('🎠 *NOVO CARROSSEL*\n\nEnvie o *Título do carrossel*:', { parse_mode: 'Markdown', ...forceReply() });
    });

    bot.action(/^adm4_car_test_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const car = (st.carousels || []).find(c => c.id === ctx.match[1]);
        if (!car) return ctx.answerCbQuery('Não encontrado');
        const num = (process.env.TEST_NUMBER || process.env.ADMIN_CHAT_ID || '').replace(/\D/g, '');
        if (!num) return ctx.answerCbQuery('Configure TEST_NUMBER');
        await ctx.answerCbQuery('Enviando teste...');
        await sendCarouselReal(waBridge, num + '@s.whatsapp.net', car);
        await ctx.reply('✅ Carrossel de teste enviado para ' + num);
    });

    bot.action(/^adm4_car_all_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const car = (st.carousels || []).find(c => c.id === ctx.match[1]);
        if (!car) return ctx.answerCbQuery('Não encontrado');
        const targets = Object.values(st.users || {}).map(u => u.number).filter(Boolean);
        await ctx.answerCbQuery('Enviando para ' + targets.length + '...');
        for (const num of targets) {
            try { await sendCarouselReal(waBridge, num + '@s.whatsapp.net', car); } catch (e) {}
        }
        await ctx.reply('🚀 Carrossel enviado para ' + targets.length + ' usuários.');
    });

    bot.action(/^adm4_car_del_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        st.carousels = (st.carousels || []).filter(c => c.id !== ctx.match[1]);
        db.save();
        await ctx.answerCbQuery('Removido');
        await ctx.editMessageText('🗑️ Carrossel removido.', kbBack('adm4_car'));
    });

    // ================= ASSINATURAS =================
    bot.action('adm4_subs', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const active = st.subscriptions.filter(s => s.active);
        const expired = st.subscriptions.filter(s => !s.active);
        let txt = '⏳ *ASSINATURAS & VENCIMENTOS*\n\n';
        txt += 'Ativas: *' + active.length + '* | Expiradas: *' + expired.length + '*\n\n';
        active.slice(0, 8).forEach(s => {
            txt += '• ' + s.productName + ' — ' + s.userId + ' — expira ' + new Date(s.expiresAt).toLocaleDateString('pt-BR') + '\n';
        });
        const rows = active.slice(0, 6).map(s => ([
            Markup.button.callback('➕ +30 dias ' + s.productName.slice(0, 8), 'adm4_sub_renew_' + s.id)
        ]));
        rows.push([Markup.button.callback('➕ Criar Assinatura Manual', 'adm4_sub_add')]);
        rows.push([Markup.button.callback('🔄 Expirar Vencidas Agora', 'adm4_sub_expire')]);
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm4_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action('adm4_sub_add', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'sub_add' };
        await ctx.answerCbQuery();
        await ctx.reply('➕ Envie no formato:\n`número | produtoId | dias`\nEx: `5544999999999 | prod_example | 30`', { parse_mode: 'Markdown', ...forceReply() });
    });

    bot.action(/^adm4_sub_renew_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const sub = st.subscriptions.find(s => s.id === ctx.match[1]);
        if (!sub) return ctx.answerCbQuery('Não encontrada');
        sub.expiresAt = Math.max(Date.now(), Number(sub.expiresAt)) + 30 * 86400000;
        sub.active = true;
        db.save();
        db.logAudit(ctx.from.id, 'RENEW_SUB', sub.id);
        await ctx.answerCbQuery('Renovada +30 dias');
        await ctx.editMessageText('✅ Assinatura renovada por +30 dias.', kbBack('adm4_subs'));
    });

    bot.action('adm4_sub_expire', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const expired = expireSubscriptions();
        await ctx.answerCbQuery(expired.length + ' expiradas');
        await ctx.editMessageText('🔄 ' + expired.length + ' assinaturas marcadas como expiradas.', kbBack('adm4_subs'));
    });

    // ================= BÔNUS TEMPO =================
    bot.action('adm4_bonus', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const txt = '🎁 *TEMPO PARA RESGATAR BÔNUS*\n\nAtual: *' + st.settings.bonusTimeoutSeconds + ' segundos*\n\nO cliente tem esse tempo para informar o valor do bônus.';
        await ctx.editMessageText(txt, {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [Markup.button.callback('✏️ Editar Tempo', 'adm4_bonus_edit')],
                [Markup.button.callback('⬅️ Voltar', 'adm4_home')]
            ])
        }).catch(() => {});
    });

    bot.action('adm4_bonus_edit', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'bonus_time' };
        await ctx.answerCbQuery();
        await ctx.reply('⏱️ Envie o tempo em segundos (ex: 80):', forceReply());
    });

    // ================= ESTOQUE BAIXO =================
    bot.action('adm4_lowstock', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        let txt = '📉 *ALERTA DE ESTOQUE BAIXO*\n\n';
        txt += 'Status: *' + (st.settings.lowStockAlertEnabled ? 'Ativado ✅' : 'Desativado ❌') + '*\n';
        txt += 'Limite: *' + st.settings.lowStockAlert + ' unidades*\n\n';
        const lows = (st.products || []).map(p => ({
            p, cnt: (st.inventory || []).filter(i => String(i.productId) === String(p.id) && !i.sold).length
        })).filter(x => x.cnt <= Number(st.settings.lowStockAlert));
        if (lows.length) {
            txt += '⚠️ *Produtos em alerta:*\n';
            lows.forEach(x => { txt += '• ' + x.p.name + ' — ' + x.cnt + '\n'; });
        }
        await ctx.editMessageText(txt, {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [Markup.button.callback(st.settings.lowStockAlertEnabled ? '❌ Desativar' : '✅ Ativar', 'adm4_low_tog')],
                [Markup.button.callback('✏️ Editar Limite', 'adm4_low_edit')],
                [Markup.button.callback('⬅️ Voltar', 'adm4_home')]
            ])
        }).catch(() => {});
    });

    bot.action('adm4_low_tog', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        st.settings.lowStockAlertEnabled = !st.settings.lowStockAlertEnabled;
        db.save();
        await ctx.answerCbQuery();
        await ctx.editMessageText('📉 Alerta de estoque baixo *' + (st.settings.lowStockAlertEnabled ? 'ATIVADO' : 'DESATIVADO') + '*.', { parse_mode: 'Markdown', ...kbBack('adm4_lowstock') });
    });

    bot.action('adm4_low_edit', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'low_thr' };
        await ctx.answerCbQuery();
        await ctx.reply('📉 Envie o limite de unidades (ex: 3):', forceReply());
    });

    // ================= MENSAGENS AVANÇADAS =================
    bot.action('adm4_msgs', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const keys = Object.keys(ADV_MSG_LABELS);
        const rows = [];
        for (let i = 0; i < keys.length; i += 2) {
            const k1 = keys[i], k2 = keys[i + 1];
            const row = [Markup.button.callback(ADV_MSG_LABELS[k1], 'adm4_msg_' + k1)];
            if (k2) row.push(Markup.button.callback(ADV_MSG_LABELS[k2], 'adm4_msg_' + k2));
            rows.push(row);
        }
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm4_home')]);
        await ctx.editMessageText('🧾 *MENSAGENS AVANÇADAS*\n\nSelecione para editar:', { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    Object.keys(ADV_MSG_LABELS).forEach(key => {
        bot.action('adm4_msg_' + key, async (ctx) => {
            if (!isAdmin(ctx)) return;
            stateMap[ctx.from.id] = { action: 'msg_adv', key };
            await ctx.answerCbQuery();
            const st = ensureP4State(db.getState());
            const cur = st.messages[key] || '';
            await ctx.reply(
                '✏️ *Editando:* ' + ADV_MSG_LABELS[key] + '\n\nAtual:\n```\n' + cur + '\n```\n\nEnvie o novo texto:',
                { parse_mode: 'Markdown', ...forceReply() }
            );
        });
    });

    // ================= PERMISSÕES ADMINS =================
    bot.action('adm4_admins', async (ctx) => {
        if (!isPrincipal(ctx)) return ctx.answerCbQuery('Somente admin principal');
        const st = ensureP4State(db.getState());
        const ids = Array.from(new Set([...(st.admins || []), String(process.env.ADMIN_CHAT_ID || '')].filter(Boolean)));
        let txt = '👮 *PERMISSÕES DE ADMINISTRADORES*\n\n';
        ids.forEach(id => {
            const role = String(id) === String(process.env.ADMIN_CHAT_ID || '') ? 'principal' : (st.adminRoles[id] || 'secundario');
            txt += '• `' + id + '` — *' + role + '*\n';
        });
        const rows = ids.filter(id => String(id) !== String(process.env.ADMIN_CHAT_ID || '')).slice(0, 6).map(id => ([
            Markup.button.callback('⚙️ Papel ' + id.slice(-6), 'adm4_adm_role_' + id),
            Markup.button.callback('🗑️', 'adm4_adm_del_' + id)
        ]));
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm4_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action(/^adm4_adm_role_(.+)$/, async (ctx) => {
        if (!isPrincipal(ctx)) return;
        stateMap[ctx.from.id] = { action: 'adm_role', id: ctx.match[1] };
        await ctx.answerCbQuery();
        await ctx.reply('👮 Envie o papel para `' + ctx.match[1] + '`:\n`principal`, `secundario` ou `suporte`', { parse_mode: 'Markdown', ...forceReply() });
    });

    bot.action(/^adm4_adm_del_(.+)$/, async (ctx) => {
        if (!isPrincipal(ctx)) return;
        const id = ctx.match[1];
        if (String(id) === String(process.env.ADMIN_CHAT_ID || '')) return ctx.answerCbQuery('Não pode remover principal');
        const st = ensureP4State(db.getState());
        st.admins = (st.admins || []).filter(a => String(a) !== String(id));
        delete st.adminRoles[id];
        db.save();
        db.logAudit(ctx.from.id, 'REM_ADMIN_ROLE', id);
        await ctx.answerCbQuery('Removido');
        await ctx.editMessageText('🗑️ Admin removido.', kbBack('adm4_admins'));
    });

    // ================= RELATÓRIOS DE CAMPANHAS =================
    bot.action('adm4_reports', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        let txt = '📊 *RELATÓRIOS DE CAMPANHAS*\n\n';
        const list = (st.campaigns || []).slice(0, 10);
        if (!list.length) txt += 'Nenhuma campanha registrada.';
        list.forEach(c => {
            txt += '• *' + c.title + '* [' + c.status + ']\n   ✅ ' + (c.sentCount || 0) + ' | ❌ ' + (c.failCount || 0) + '\n';
        });
        const rows = list.slice(0, 6).map(c => ([
            Markup.button.callback('👁️ ' + c.title.slice(0, 12), 'adm4_rep_view_' + c.id)
        ]));
        rows.push([Markup.button.callback('⬅️ Voltar', 'adm4_home')]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...Markup.inlineKeyboard(rows) }).catch(() => {});
    });

    bot.action(/^adm4_rep_view_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const c = (st.campaigns || []).find(x => x.id === ctx.match[1]);
        if (!c) return ctx.answerCbQuery('Não encontrada');
        const txt =
            '📊 *CAMPANHA:* ' + c.title + '\n\n' +
            '📌 Status: *' + c.status + '*\n' +
            '🎯 Alvo: *' + c.targetType + '*\n' +
            '✅ Enviados: *' + (c.sentCount || 0) + '*\n' +
            '❌ Falhas: *' + (c.failCount || 0) + '*\n' +
            '📅 Criada: ' + new Date(c.createdAt).toLocaleString('pt-BR');
        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('🔁 Reenviar p/ Falhas', 'adm4_rep_retry_' + c.id)],
            [Markup.button.callback('⬅️ Voltar', 'adm4_reports')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action(/^adm4_rep_retry_(.+)$/, async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const c = (st.campaigns || []).find(x => x.id === ctx.match[1]);
        if (!c) return ctx.answerCbQuery('Não encontrada');
        const targets = Array.isArray(c.failedTargets) && c.failedTargets.length
            ? c.failedTargets
            : [];
        if (!targets.length) return ctx.answerCbQuery('Nenhuma falha registrada', { show_alert: true });
        await ctx.answerCbQuery('Reenviando ' + targets.length);
        let ok = 0;
        for (const num of targets) {
            try {
                await waBridge.sendText(num, c.content);
                ok++;
                await new Promise(r => setTimeout(r, 900));
            } catch (e) {}
        }
        await ctx.reply('🔁 Reenvio concluído: ' + ok + '/' + targets.length);
    });

    // ================= BACKUP AUTOMÁTICO =================
    bot.action('adm4_backup', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const txt =
            '💾 *BACKUP AUTOMÁTICO*\n\n' +
            'Status: *' + (st.settings.backupAutoEnabled ? 'Ativado ✅' : 'Desativado ❌') + '*\n' +
            'Intervalo: *' + st.settings.backupIntervalHours + ' horas*\n' +
            'Destino: `' + (st.settings.backupAdminChatId || '(admin principal)') + '`\n' +
            'Último backup: ' + (st.settings.lastBackupAt ? new Date(st.settings.lastBackupAt).toLocaleString('pt-BR') : 'nunca');
        const kb = Markup.inlineKeyboard([
            [Markup.button.callback(st.settings.backupAutoEnabled ? '❌ Desativar' : '✅ Ativar', 'adm4_bkp_tog')],
            [Markup.button.callback('⏱️ Intervalo', 'adm4_bkp_int'), Markup.button.callback('📬 Chat Destino', 'adm4_bkp_chat')],
            [Markup.button.callback('📤 Enviar Backup Agora', 'adm4_bkp_now')],
            [Markup.button.callback('⬅️ Voltar', 'adm4_home')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action('adm4_bkp_tog', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        st.settings.backupAutoEnabled = !st.settings.backupAutoEnabled;
        db.save();
        await ctx.answerCbQuery();
        await ctx.editMessageText('💾 Backup automático *' + (st.settings.backupAutoEnabled ? 'ATIVADO' : 'DESATIVADO') + '*.', { parse_mode: 'Markdown', ...kbBack('adm4_backup') });
    });

    bot.action('adm4_bkp_int', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'bkp_int' };
        await ctx.answerCbQuery();
        await ctx.reply('⏱️ Envie o intervalo em horas (ex: 24):', forceReply());
    });

    bot.action('adm4_bkp_chat', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'bkp_chat' };
        await ctx.answerCbQuery();
        await ctx.reply('📬 Envie o Chat ID do Telegram para receber o backup (ex: -1001234567890):', forceReply());
    });

    bot.action('adm4_bkp_now', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const data = JSON.stringify(st, null, 2);
        const target = st.settings.backupAdminChatId || process.env.ADMIN_CHAT_ID;
        await ctx.answerCbQuery('Gerando...');
        try {
            await bot.telegram.sendDocument(target, { source: Buffer.from(data, 'utf8'), filename: 'backup_manual_' + Date.now() + '.json' }, { caption: '💾 Backup manual' });
            st.settings.lastBackupAt = Date.now();
            db.save();
            await ctx.reply('✅ Backup enviado!');
        } catch (e) {
            await ctx.reply('❌ Erro ao enviar backup: ' + e.message);
        }
    });

    // ================= WEBHOOK SECRET =================
    bot.action('adm4_sec', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const masked = st.settings.webhookSecret ? st.settings.webhookSecret.slice(0, 6) + '••••' : '(não definido)';
        const txt = '🛡️ *SEGURANÇA DO WEBHOOK*\n\nSecret atual: `' + masked + '`\n\nValide em /webhook/mercadopago usando ?secret=SEU_SECRET';
        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('✏️ Definir Secret', 'adm4_sec_set'), Markup.button.callback('🎲 Gerar Secret', 'adm4_sec_gen')],
            [Markup.button.callback('⬅️ Voltar', 'adm4_home')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action('adm4_sec_set', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'sec_set' };
        await ctx.answerCbQuery();
        await ctx.reply('🛡️ Envie o novo Webhook Secret:', forceReply());
    });

    bot.action('adm4_sec_gen', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        st.settings.webhookSecret = crypto.randomBytes(16).toString('hex');
        db.save();
        await ctx.answerCbQuery('Gerado');
        await ctx.reply('🛡️ Novo Secret:\n`' + st.settings.webhookSecret + '`', { parse_mode: 'Markdown' });
    });

    // ================= COMISSÃO POR RECARGA =================
    bot.action('adm4_depcom', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const txt = '🤝 *COMISSÃO POR RECARGA*\n\nPercentual atual: *' + st.settings.depositCommissionPercent + '%*\n\nAplicado ao indicador quando o indicado recarrega via PIX.';
        await ctx.editMessageText(txt, {
            parse_mode: 'Markdown',
            ...Markup.inlineKeyboard([
                [Markup.button.callback('✏️ Editar %', 'adm4_depcom_set')],
                [Markup.button.callback('⬅️ Voltar', 'adm4_home')]
            ])
        }).catch(() => {});
    });

    bot.action('adm4_depcom_set', async (ctx) => {
        if (!isAdmin(ctx)) return;
        stateMap[ctx.from.id] = { action: 'depcom_set' };
        await ctx.answerCbQuery();
        await ctx.reply('✏️ Envie o percentual de comissão por recarga (0 a 100):', forceReply());
    });

    // ================= AÇÕES DE SISTEMA =================
    bot.action('adm4_sys', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        const txt = '⚡ *AÇÕES DE SISTEMA*\n\nWhatsApp: ' + (waBridge?.getStatus()?.connected ? '✅ Conectado' : '❌ Desconectado') + '\nBanco: ' + (db.hasPostgres() ? 'PostgreSQL' : 'JSON Local');
        const kb = Markup.inlineKeyboard([
            [Markup.button.callback('🔄 Reiniciar WhatsApp', 'adm4_sys_wa'), Markup.button.callback('♻️ Reiniciar Bot (Render)', 'adm4_sys_bot')],
            [Markup.button.callback('🧹 Limpar Cache', 'adm4_sys_cache')],
            [Markup.button.callback('⬅️ Voltar', 'adm4_home')]
        ]);
        await ctx.editMessageText(txt, { parse_mode: 'Markdown', ...kb }).catch(() => {});
    });

    bot.action('adm4_sys_wa', async (ctx) => {
        if (!isAdmin(ctx)) return;
        if (waBridge && typeof waBridge.restart === 'function') {
            await ctx.answerCbQuery('Reiniciando WhatsApp...');
            await waBridge.restart();
            await ctx.reply('🔄 WhatsApp reiniciado.');
        } else {
            await ctx.answerCbQuery('Função não disponível', { show_alert: true });
        }
    });

    bot.action('adm4_sys_bot', async (ctx) => {
        if (!isAdmin(ctx)) return;
        await ctx.answerCbQuery('Reiniciando em 2s...');
        await ctx.reply('♻️ O bot será reiniciado em 2 segundos. O Render fará o restart automático.');
        setTimeout(() => process.exit(0), 2000);
    });

    bot.action('adm4_sys_cache', async (ctx) => {
        if (!isAdmin(ctx)) return;
        const st = ensureP4State(db.getState());
        st.rate_limits_list = [];
        db.save();
        await ctx.answerCbQuery('Cache limpo');
        await ctx.editMessageText('🧹 Cache de rate limits limpo.', kbBack('adm4_sys'));
    });

    // ================= HANDLER DE TEXTO (FORCE REPLY) =================
    bot.on('text', async (ctx, next) => {
        if (!isAdmin(ctx)) return next();
        const stt = stateMap[ctx.from.id];
        if (!stt) return next();

        const txt = ctx.message.text.trim();
        const st = ensureP4State(db.getState());

        if (stt.action === 'dest_add' || stt.action === 'dest_edit') {
            stateMap[ctx.from.id] = null;
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 3) return ctx.reply('❌ Formato: Nome | tipo | link | JID', forceReply());
            const [name, typeRaw, link, jid] = parts;
            const type = typeRaw.toLowerCase() === 'group' ? 'group' : 'channel';
            if (stt.action === 'dest_add') {
                st.destinations.push({
                    id: 'dest_' + Date.now(),
                    name,
                    type,
                    link,
                    jid: jid || '',
                    required: true,
                    createdAt: Date.now()
                });
            } else {
                const d = st.destinations.find(x => x.id === stt.id);
                if (d) { d.name = name; d.type = type; d.link = link; d.jid = jid || ''; }
            }
            db.save();
            db.logAudit(ctx.from.id, 'SAVE_DESTINATION', name);
            return ctx.reply('✅ Destino salvo.', kbBack('adm4_dest'));
        }

        if (stt.action === 'set_wa_number') {
            stateMap[ctx.from.id] = null;
            st.settings.botWhatsAppNumber = txt.replace(/\D/g, '');
            db.save();
            return ctx.reply('✅ Número do bot WhatsApp salvo: ' + st.settings.botWhatsAppNumber, kbBack('adm4_deep'));
        }

        if (stt.action === 'deep_new') {
            stateMap[ctx.from.id] = null;
            const parts = txt.split('|').map(s => s.trim());
            if (parts.length < 2) return ctx.reply('❌ Formato: Código | Título | ProdutoId(opcional)', forceReply());
            const code = parts[0].replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
            if (!code) return ctx.reply('❌ Código inválido.', forceReply());
            st.deep_links.push({
                code, title: parts[1], productId: parts[2] || '',
                clicks: 0, users: [], purchases: [], revenue: 0, createdAt: Date.now()
            });
            db.save();
            db.logAudit(ctx.from.id, 'CREATE_DEEPLINK', code);
            return ctx.reply('✅ Deep link criado: `' + code + '`', { parse_mode: 'Markdown', ...kbBack('adm4_deep') });
        }

        if (stt.action === 'car_title') {
            stateMap[ctx.from.id] = { action: 'car_cards', draft: { title: txt, cards: [] } };
            return ctx.reply(
                '🎠 *ADICIONAR CARTÃO*\n\nEnvie no formato:\n`Título | Descrição | Preço | TextoBotão | LinkBotão | URLImagem`\n\nQuando terminar, envie `fim`.',
                { parse_mode: 'Markdown', ...forceReply() }
            );
        }

        if (stt.action === 'car_cards') {
            if (txt.toLowerCase() === 'fim') {
                const draft = stt.draft;
                stateMap[ctx.from.id] = null;
                if (draft.cards.length < 2) return ctx.reply('❌ Adicione pelo menos 2 cartões.', kbBack('adm4_car'));
                const car = { id: 'car_' + Date.now(), title: draft.title, cards: draft.cards, createdAt: Date.now() };
                st.carousels = st.carousels || [];
                st.carousels.unshift(car);
                db.save();
                db.logAudit(ctx.from.id, 'CREATE_CAROUSEL', car.id);
                return ctx.reply('✅ Carrossel salvo com ' + car.cards.length + ' cartões.', kbBack('adm4_car'));
            }
            const p = txt.split('|').map(s => s.trim());
            if (p.length < 5) return ctx.reply('❌ Formato: Título | Descrição | Preço | Botão | Link | Imagem', forceReply());
            stt.draft.cards.push({
                title: p[0], description: p[1],
                price: parseFloat(p[2].replace(',', '.')) || 0,
                buttonText: p[3], buttonUrl: p[4], imageUrl: p[5] || ''
            });
            return ctx.reply('✅ Cartão ' + stt.draft.cards.length + ' adicionado. Envie outro ou `fim`.', { parse_mode: 'Markdown', ...forceReply() });
        }

        if (stt.action === 'sub_add') {
            stateMap[ctx.from.id] = null;
            const p = txt.split('|').map(s => s.trim());
            if (p.length < 3) return ctx.reply('❌ Use: número | produtoId | dias', forceReply());
            const num = cleanNum(p[0]);
            const prod = (st.products || []).find(x => String(x.id) === String(p[1]));
            const days = parseInt(p[2], 10) || 30;
            if (!num || !prod) return ctx.reply('❌ Usuário ou produto não encontrado.', kbBack('adm4_subs'));
            st.subscriptions.unshift({
                id: 'sub_' + Date.now(), userId: num, productId: prod.id, productName: prod.name,
                expiresAt: Date.now() + days * 86400000, active: true, createdAt: Date.now()
            });
            db.save();
            return ctx.reply('✅ Assinatura criada para ' + num + ' (' + prod.name + ') por ' + days + ' dias.', kbBack('adm4_subs'));
        }

        if (stt.action === 'bonus_time') {
            stateMap[ctx.from.id] = null;
            const sec = parseInt(txt, 10);
            if (isNaN(sec) || sec < 10) return ctx.reply('❌ Tempo inválido (mín 10s).', forceReply());
            st.settings.bonusTimeoutSeconds = sec;
            db.save();
            return ctx.reply('✅ Tempo do bônus definido para ' + sec + 's.', kbBack('adm4_bonus'));
        }

        if (stt.action === 'low_thr') {
            stateMap[ctx.from.id] = null;
            const n = parseInt(txt, 10);
            if (isNaN(n) || n < 0) return ctx.reply('❌ Valor inválido.', forceReply());
            st.settings.lowStockAlert = n;
            db.save();
            return ctx.reply('✅ Limite definido para ' + n + ' unidades.', kbBack('adm4_lowstock'));
        }

        if (stt.action === 'msg_adv') {
            stateMap[ctx.from.id] = null;
            st.messages[stt.key] = txt.replace(/\\n/g, '\n');
            db.save();
            db.logAudit(ctx.from.id, 'EDIT_ADV_MSG', stt.key);
            return ctx.reply('✅ Mensagem atualizada.', kbBack('adm4_msgs'));
        }

        if (stt.action === 'adm_role') {
            stateMap[ctx.from.id] = null;
            const role = txt.toLowerCase();
            if (!['principal', 'secundario', 'suporte'].includes(role)) return ctx.reply('❌ Papel inválido.', forceReply());
            if (String(stt.id) === String(process.env.ADMIN_CHAT_ID || '') && role !== 'principal') {
                return ctx.reply('❌ Não é possível alterar papel do admin principal.', kbBack('adm4_admins'));
            }
            st.adminRoles[stt.id] = role;
            db.save();
            return ctx.reply('✅ Papel de `' + stt.id + '` atualizado para ' + role + '.', { parse_mode: 'Markdown', ...kbBack('adm4_admins') });
        }

        if (stt.action === 'bkp_int') {
            stateMap[ctx.from.id] = null;
            const h = parseInt(txt, 10);
            if (isNaN(h) || h < 1) return ctx.reply('❌ Inválido.', forceReply());
            st.settings.backupIntervalHours = h;
            db.save();
            return ctx.reply('✅ Intervalo de backup: ' + h + 'h.', kbBack('adm4_backup'));
        }

        if (stt.action === 'bkp_chat') {
            stateMap[ctx.from.id] = null;
            st.settings.backupAdminChatId = txt;
            db.save();
            return ctx.reply('✅ Chat de backup salvo.', kbBack('adm4_backup'));
        }

        if (stt.action === 'sec_set') {
            stateMap[ctx.from.id] = null;
            st.settings.webhookSecret = txt;
            db.save();
            return ctx.reply('✅ Webhook Secret salvo.', kbBack('adm4_sec'));
        }

        if (stt.action === 'depcom_set') {
            stateMap[ctx.from.id] = null;
            const v = parseFloat(txt.replace(',', '.'));
            if (isNaN(v) || v < 0 || v > 100) return ctx.reply('❌ Percentual inválido.', forceReply());
            st.settings.depositCommissionPercent = v;
            db.save();
            return ctx.reply('✅ Comissão por recarga: ' + v + '%.', kbBack('adm4_depcom'));
        }

        return next();
    });
}

module.exports = {
    registerAdminPanel4,
    ensureP4State,
    verifyAllDestinations,
    markNewsletterDestinationsManualVerified,
    attributeIncomingCode,
    trackDeepLinkPurchase,
    createSubscriptionForPurchase,
    expireSubscriptions,
    checkLowStock,
    sendCarouselReal,
    startAutoBackup,
    manualDestVerify
};
