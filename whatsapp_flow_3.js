const PDFDocument = require('pdfkit');

let deps = null;

function initFlow3(injected) {
    deps = injected;
}

function money(v) {
    return deps?.db?.fmtMoney ? deps.db.fmtMoney(v) : Number(v || 0).toFixed(2).replace('.', ',');
}

function getSt() { return deps.db.getState(); }

function formatDateBR(ts) {
    if (!ts) return '-';
    try {
        return new Date(ts).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    } catch (e) {
        return '-';
    }
}

async function safeInteractive(jid, opts, extraFallback = '') {
    try {
        await deps.waBridge.sendInteractive(jid, opts);
        return true;
    } catch (e) {
        let txt = opts.body || '';
        if (Array.isArray(opts.buttons) && opts.buttons.length) {
            txt += '\n\n';
            opts.buttons.forEach(b => {
                if (b.type === 'url' && b.url) txt += '👉 ' + b.text + ': ' + b.url + '\n';
                else txt += '👉 ' + b.text + '\n';
            });
        }
        if (extraFallback) txt += '\n\n' + extraFallback;
        try { await deps.waBridge.sendText(jid, txt); } catch (e2) {}
        return false;
    }
}

// =========================================================
// 1) MINHA CONTA
// =========================================================
async function sendAccount(jid, user) {
    const st = getSt();
    const tpl = st.messages.account ||
        '📋 *SUA CONTA*\n━━━━━━━━━━━━━━\n👤 Nome: {name}\n🆔 Telegram ID: {tgid}\n📱 Número: {number}\n\n📢 Indicador: {ref}\n🏷 Cargo: {role}\n💰 Saldo: R$ {balance}\n💎 Bônus: R$ {bonus}';

    const body = tpl
        .replace(/{name}/g, user.name || 'Cliente')
        .replace(/{tgid}/g, user.telegramId || '-')
        .replace(/{number}/g, user.number || '-')
        .replace(/{ref}/g, user.referrer || '-')
        .replace(/{role}/g, user.role || 'Cliente')
        .replace(/{balance}/g, money(user.balance))
        .replace(/{bonus}/g, money(user.bonus))
        .replace(/{store}/g, st.settings.storeName || 'DOGUINHA STORE');

    const buttons = [
        { id: 'account_buys', text: '🛍️ Minhas Compras', type: 'reply' },
        { id: 'account_bonus', text: '💎 Resgatar Bônus', type: 'reply' },
        { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
    ];

    await safeInteractive(jid, { body, buttons }, 'Comandos: /compras | /bonus 5 | menu');
}

// =========================================================
// 2) MINHAS COMPRAS — PDF (SEM MENSAGEM EXTRA)
// =========================================================
function generatePurchasesPDF(user) {
    return new Promise((resolve, reject) => {
        try {
            const st = getSt();
            const buys = (st.purchases || []).filter(p => String(p.userId) === String(user.id));
            const storeName = (st.settings.storeName || 'DOGUINHA STORE').toUpperCase();

            const doc = new PDFDocument({ margin: 40, size: 'A4' });
            const chunks = [];
            doc.on('data', c => chunks.push(c));
            doc.on('end', () => resolve(Buffer.concat(chunks)));

            // Cabeçalho
            doc.font('Helvetica-Bold').fontSize(22).text(storeName, { align: 'center' });
            doc.moveDown(0.2);
            doc.font('Helvetica-Bold').fontSize(14).text('Histórico de Compras', { align: 'center' });
            doc.moveDown(0.2);
            doc.font('Helvetica').fontSize(10).text('Relatório gerado em ' + formatDateBR(Date.now()), { align: 'center' });
            doc.moveDown(1);

            // Linha divisória
            doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
            doc.moveDown(0.8);

            // Dados do cliente
            doc.font('Helvetica-Bold').fontSize(12).text('Dados do Cliente');
            doc.moveDown(0.3);
            doc.font('Helvetica').fontSize(11);
            doc.text('Nome: ' + (user.name || '-'));
            doc.text('Número: ' + (user.number || '-'));
            doc.text('ID interno: ' + (user.id || '-'));
            doc.text('Saldo atual: R$ ' + money(user.balance));
            doc.text('Bônus atual: R$ ' + money(user.bonus));
            doc.text('Indicador: ' + (user.referrer || '-'));
            doc.moveDown(0.8);

            doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
            doc.moveDown(0.8);

            if (!buys.length) {
                doc.font('Helvetica').fontSize(12).text('Nenhuma compra registrada até o momento.');
            } else {
                doc.font('Helvetica-Bold').fontSize(13).text('Produtos Adquiridos (' + buys.length + ')');
                doc.moveDown(0.6);

                buys.forEach((b, i) => {
                    if (doc.y > 740) doc.addPage();

                    doc.font('Helvetica-Bold').fontSize(12).text((i + 1) + '. ' + (b.productName || '-'));
                    doc.font('Helvetica').fontSize(10);
                    doc.text('Data da compra: ' + formatDateBR(b.createdAt));
                    doc.text('Valor: R$ ' + money(b.price));
                    doc.text('Status: ' + (b.status || 'Entregue'));
                    if (b.expiresAt) doc.text('Vencimento: ' + formatDateBR(b.expiresAt));
                    doc.text('E-mail: ' + (b.email || '-'));
                    doc.text('Senha: ' + (b.password || '-'));
                    if (b.activationLink) doc.text('Ativação: ' + b.activationLink);
                    doc.text('Pedido: ' + (b.id || '-'));
                    doc.moveDown(0.7);
                });
            }

            doc.moveDown(1);
            doc.font('Helvetica-Oblique').fontSize(9).text(
                'Este documento é individual e protegido. Não compartilhe suas credenciais.',
                { align: 'center', width: 480 }
            );

            doc.end();
        } catch (e) {
            reject(e);
        }
    });
}

async function sendPurchasesPDF(jid, user) {
    try {
        const buf = await generatePurchasesPDF(user);
        // Apenas envia o PDF, sem mensagem extra depois
        await deps.waBridge.sendDocument(
            jid,
            buf,
            'compras_' + (user.number || 'cliente') + '.pdf',
            'application/pdf',
            '🛍️ *Histórico de Compras*\n\nSegue em anexo o PDF com todas as suas compras e credenciais.'
        );
    } catch (e) {
        console.error('[FLOW3] Erro PDF:', e.message);
        await deps.waBridge.sendText(jid, '❌ Não foi possível gerar o PDF agora. Tente novamente em instantes.');
    }
}

// =========================================================
// 3) RESGATAR BÔNUS
// =========================================================
async function askBonusValue(jid, user) {
    const st = getSt();
    const timeoutSec = Number(st.settings.bonusTimeoutSeconds || 80);

    deps.waFlow1.setState(user.number, { action: 'await_bonus_value', expiresAt: Date.now() + timeoutSec * 1000 });

    const body =
        '💎 *RESGATAR BÔNUS*\n\n' +
        '⏳ Você possui R$ ' + money(user.bonus) + ' em bônus.\n\n' +
        'Informe a quantidade que deseja converter em saldo.\n\n' +
        'Você tem ' + timeoutSec + ' segundos para responder.';

    await safeInteractive(jid, {
        body,
        buttons: [{ id: 'bonus_cancel', text: '❌ Cancelar', type: 'reply' }]
    }, 'Envie o valor em reais, ex: 5 (ou /cancelar)');
}

async function cancelBonus(jid, user) {
    deps.waFlow1.clearState(user.number);
    await deps.waBridge.sendText(jid, '❌ *RESGATE CANCELADO*\n\nSeus bônus continuam disponíveis: R$ ' + money(user.bonus));
}

async function convertBonusValue(jid, user, value) {
    const st = getSt();
    const state = deps.waFlow1.getState(user.number);

    if (state && state.expiresAt && Date.now() > state.expiresAt) {
        deps.waFlow1.clearState(user.number);
        const tpl = st.messages.bonusExpired || '⏰ *SOLICITAÇÃO EXPIRADA!*\n\nO tempo para informar o valor terminou.\nSua solicitação foi cancelada.\n\n💎 Seus bônus continuam disponíveis: R$ {bonus}';
        return deps.waBridge.sendText(jid, tpl.replace(/{bonus}/g, money(user.bonus)));
    }

    if (isNaN(value) || value <= 0) {
        return deps.waBridge.sendText(jid, st.messages.invalidValue || '❌ Valor inválido.');
    }

    if (value > Number(user.bonus)) {
        const tpl = st.messages.bonusInsufficient || '⚠️ *SALDO INSUFICIENTE!*\n━━━━━━━━━━━━━━━━━━\n💎 Seu bônus atual: R$ {bonus}\n\nO valor que deseja converter é maior que o seu bônus.\nDigite um valor inferior ou igual a R$ {bonus}.';
        return deps.waBridge.sendText(jid, tpl.replace(/{bonus}/g, money(user.bonus)));
    }

    const freshUser = deps.db.getOrCreateUser(user.id);
    const before = Number(freshUser.balance);
    freshUser.bonus = Number((Number(freshUser.bonus) - value).toFixed(2));
    freshUser.balance = Number((before + value).toFixed(2));

    const st2 = getSt();
    st2.transactions = st2.transactions || [];
    st2.transactions.unshift({
        id: 'tx_bonus_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
        userId: freshUser.id,
        type: 'bonus_convert',
        amount: Number(value),
        description: 'Conversão de bônus em saldo',
        createdAt: Date.now()
    });

    try { deps.db.save(); } catch (e) {}
    try { deps.db.logAudit('system', 'BONUS_CONVERT', freshUser.id + ' R$ ' + value); } catch (e) {}

    deps.waFlow1.clearState(user.number);

    await deps.waBridge.sendText(jid,
        '🎉 *BÔNUS CONVERTIDO COM SUCESSO!*\n\n' +
        '💰 Valor convertido: R$ ' + money(value) + '\n' +
        '👛 Saldo anterior: R$ ' + money(before) + '\n' +
        '💳 Saldo atual: R$ ' + money(freshUser.balance) + '\n\n' +
        '✅ O valor já está disponível para utilização!'
    );
}

// =========================================================
// 4) ÁREA DE ASSOCIADOS (URL DIRETA CONFIGURÁVEL)
// =========================================================
function buildReferralLink(user) {
    const st = getSt();
    const botUser = (st.settings.telegramLink || '').split('/').pop() || 'SEU_BOT';
    return 'https://t.me/' + botUser + '?start=ref_' + user.id;
}

async function sendAssociateArea(jid, user) {
    const st = getSt();
    const refLink = buildReferralLink(user);
    const copyUrl = st.settings.referralCopyUrl || refLink;

    const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
    const totalComm = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);

    const tpl = st.messages.associate ||
        '🤝 *ÁREA DE ASSOCIADOS*\n\n🔗 Seu link exclusivo:\n{link}\n\n💰 Comissões disponíveis: R$ {commission}\n\nCompartilhe seu link e acumule comissões através das compras realizadas pelos seus indicados!';

    const body = tpl.replace(/{link}/g, refLink).replace(/{commission}/g, money(totalComm));

    // Botão Copiar Link abre direto o site configurado (cta_url)
    const buttons = [
        { type: 'url', url: copyUrl, text: '🔗 Copiar Link de Indicação' },
        { id: 'assoc_convert', text: '💰 Converter Comissão em Saldo', type: 'reply' },
        { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
    ];

    try {
        await deps.waBridge.sendInteractive(jid, { body, buttons });
    } catch (e) {
        await deps.waBridge.sendText(jid, body + '\n\nLink: ' + copyUrl + '\nPara converter comissões envie: /converter');
    }
}

async function sendReferralLink(jid, user) {
    const refLink = buildReferralLink(user);
    await deps.waBridge.sendText(jid, '🔗 *Seu link de indicação:*\n\n' + refLink);
}

async function askConvertCommission(jid, user) {
    const st = getSt();
    const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
    const total = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);

    if (total <= 0) return deps.waBridge.sendText(jid, '💵 Você não possui comissões disponíveis para conversão.');

    const tpl = st.messages.convertConfirm ||
        '💰 *CONVERSÃO DE COMISSÕES*\n\nDeseja converter suas comissões disponíveis em saldo na sua carteira?\n\n💵 Valor disponível: R$ {commission}\n\n⚠️ Ao confirmar, o valor será transferido automaticamente para sua carteira.';

    const body = tpl.replace(/{commission}/g, money(total));

    await safeInteractive(jid, {
        body,
        buttons: [
            { id: 'assoc_convert_yes', text: '✅ Confirmar conversão', type: 'reply' },
            { id: 'assoc_convert_no', text: '❌ Cancelar', type: 'reply' }
        ]
    }, 'Para confirmar envie: /confirmar_conv | Para cancelar: /cancelar_conv');
}

async function executeConvertCommission(jid, user) {
    const st = getSt();
    const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
    const total = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);

    if (total <= 0) return deps.waBridge.sendText(jid, '💵 Você não possui comissões disponíveis para conversão.');

    const now = Date.now();
    commissions.forEach(c => { c.converted = true; c.convertedAt = now; });

    const freshUser = deps.db.getOrCreateUser(user.id);
    const before = Number(freshUser.balance);
    freshUser.balance = Number((before + total).toFixed(2));

    st.transactions = st.transactions || [];
    st.transactions.unshift({
        id: 'tx_conv_' + now + '_' + Math.random().toString(36).slice(2, 5),
        userId: freshUser.id,
        type: 'commission_convert',
        amount: Number(total),
        description: 'Conversão de comissões em saldo',
        createdAt: now
    });

    try { deps.db.save(); } catch (e) {}
    try { deps.db.logAudit('system', 'CONVERT_COMMISSION', freshUser.id + ' R$ ' + total); } catch (e) {}

    const tpl = st.messages.convertSuccess ||
        '🎉 *SALDO CONVERTIDO COM SUCESSO!*\n\nSua comissão foi transferida para sua carteira!\n\n💰 Valor convertido: R$ {amount}\n👛 Saldo anterior: R$ {before}\n💳 Saldo atual: R$ {after}\n\n✅ O valor já está disponível para utilização!';

    const body = tpl
        .replace(/{amount}/g, money(total))
        .replace(/{before}/g, money(before))
        .replace(/{after}/g, money(freshUser.balance))
        .replace(/{commission}/g, money(0));

    await deps.waBridge.sendText(jid, body);
}

async function cancelConvertCommission(jid, user) {
    const st = getSt();
    const commissions = (st.commissions || []).filter(c => String(c.userId) === String(user.id) && !c.converted);
    const total = commissions.reduce((a, b) => a + Number(b.amount || 0), 0);

    const tpl = st.messages.convertCancel ||
        '❌ *CONVERSÃO CANCELADA!*\n\nSua solicitação foi cancelada com sucesso.\n\n💰 Nenhuma comissão foi resgatada ou convertida em saldo.\n💵 Comissões continuam disponíveis: R$ {commission}';

    await deps.waBridge.sendText(jid, tpl.replace(/{commission}/g, money(total)));
}

// =========================================================
// 5) SUPORTE
// =========================================================
async function sendSupport(jid, user) {
    const st = getSt();
    const link = st.settings.supportLink || 'https://t.me/suporte';
    const body = st.messages.supportText ||
        '🆘 *CENTRAL DE ATENDIMENTO*\n\nPrecisa de ajuda? Nossa equipe está disponível para atender você.\n\nClique no botão abaixo para falar diretamente com o suporte.';

    await safeInteractive(jid, {
        body,
        buttons: [
            { id: 'open_support', text: '💬 Falar com Suporte', type: 'url', url: link },
            { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
        ]
    }, 'Atendimento: ' + link);
}

// =========================================================
// 6) ROTEADOR DE BOTÕES
// =========================================================
async function handleAccountButton(btnId, jid, user, msg) {
    if (!btnId || typeof btnId !== 'string') return false;

    if (['main_account', 'btn_account'].includes(btnId)) { await sendAccount(jid, user); return true; }
    if (btnId === 'account_buys') { await sendPurchasesPDF(jid, user); return true; }
    if (btnId === 'account_bonus') { await askBonusValue(jid, user); return true; }
    if (btnId === 'bonus_cancel') { await cancelBonus(jid, user); return true; }
    if (['main_associate', 'btn_associate'].includes(btnId)) { await sendAssociateArea(jid, user); return true; }
    if (btnId.startsWith('copy_ref_')) { await sendReferralLink(jid, user); return true; }
    if (btnId === 'assoc_convert') { await askConvertCommission(jid, user); return true; }
    if (btnId === 'assoc_convert_yes') { await executeConvertCommission(jid, user); return true; }
    if (btnId === 'assoc_convert_no') { await cancelConvertCommission(jid, user); return true; }
    if (['main_support', 'btn_support'].includes(btnId)) { await sendSupport(jid, user); return true; }

    return false;
}

// =========================================================
// 7) COMANDOS DE TEXTO (FALLBACK)
// =========================================================
async function handleAccountText(text, jid, user, msg) {
    const lower = (text || '').trim().toLowerCase();
    if (!lower) return false;

    if (['/conta', '/minha_conta', '/minhaconta'].includes(lower)) { await sendAccount(jid, user); return true; }
    if (['/compras', '/minhas_compras', '/pdf'].includes(lower)) { await sendPurchasesPDF(jid, user); return true; }
    if (lower === '/bonus') { await askBonusValue(jid, user); return true; }

    const mBonus = lower.match(/^\/bonus\s+([\d.,]+)$/);
    if (mBonus) { await convertBonusValue(jid, user, parseFloat(mBonus[1].replace(',', '.'))); return true; }

    if (['/assoc', '/associados', '/area', '/afiliado', '/indicar'].includes(lower)) { await sendAssociateArea(jid, user); return true; }
    if (['/ref', '/link'].includes(lower)) { await sendReferralLink(jid, user); return true; }
    if (['/converter', '/converter_comissao'].includes(lower)) { await askConvertCommission(jid, user); return true; }
    if (['/confirmar_conv', '/confirmarconversao'].includes(lower)) { await executeConvertCommission(jid, user); return true; }
    if (['/cancelar_conv', '/cancelarconversao'].includes(lower)) { await cancelConvertCommission(jid, user); return true; }
    if (['/suporte', '/help', '/ajuda'].includes(lower)) { await sendSupport(jid, user); return true; }

    return false;
}

// =========================================================
// 8) HANDLER PRINCIPAL DA PARTE 3
// =========================================================
async function handleFlow3Message(msg, user, btnId) {
    const jid = msg.key.remoteJid;
    if (!jid) return false;

    if (btnId) {
        const handledBtn = await handleAccountButton(btnId, jid, user, msg);
        if (handledBtn) return true;
    }

    const content = deps.normalizeMessageContent(msg.message);
    const text = (content?.conversation || content?.extendedTextMessage?.text || '').trim();
    if (!text) return false;

    const cst = deps.waFlow1.getState(user.number);
    if (cst && cst.action === 'await_bonus_value') {
        if (cst.expiresAt && Date.now() > cst.expiresAt) {
            deps.waFlow1.clearState(user.number);
            const st = getSt();
            const tpl = st.messages.bonusExpired || '⏰ *SOLICITAÇÃO EXPIRADA!*\n\n💎 Seus bônus continuam disponíveis: R$ {bonus}';
            await deps.waBridge.sendText(jid, tpl.replace(/{bonus}/g, money(user.bonus)));
            return true;
        }

        if (['/cancelar', 'cancelar', '❌ cancelar'].includes(text.toLowerCase())) {
            await cancelBonus(jid, user);
            return true;
        }

        const numeric = text.replace(/[^\d.,]/g, '').replace(',', '.');
        const val = parseFloat(numeric);
        if (isNaN(val) || val <= 0) {
            await deps.waBridge.sendText(jid, '❌ Valor inválido. Envie apenas números (ex: 5 ou 5,50).');
            return true;
        }
        await convertBonusValue(jid, user, val);
        return true;
    }

    return await handleAccountText(text, jid, user, msg);
}

module.exports = {
    initFlow3,
    handleFlow3Message,
    handleAccountButton,
    handleAccountText,
    sendAccount,
    sendPurchasesPDF,
    askBonusValue,
    convertBonusValue,
    cancelBonus,
    sendAssociateArea,
    sendReferralLink,
    askConvertCommission,
    executeConvertCommission,
    cancelConvertCommission,
    sendSupport
};
