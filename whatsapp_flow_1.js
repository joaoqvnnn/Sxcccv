const fs = require('fs');
const path = require('path');

// Dependências injetadas pelo index.js
let deps = null;

function initFlow1(injected) {
    deps = injected;
}

// ---- ESTADOS PERSISTENTES (sobrevivem a reinício) ----
const STATE_FILE = process.env.WA_STATE_FILE || 'wa_flow_state.json';

function loadStates() {
    try {
        if (fs.existsSync(STATE_FILE)) {
            return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        }
    } catch (e) {}
    return { locks: {}, verified: {}, states: {} };
}

function saveStates(data) {
    try {
        fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
    } catch (e) {}
}

let flowStore = loadStates();

function getLock(number) { return flowStore.locks[number]; }
function setLock(number, data) { flowStore.locks[number] = data; saveStates(flowStore); }
function clearLock(number) { delete flowStore.locks[number]; saveStates(flowStore); }

function isVerified(number) { return !!flowStore.verified[number]; }
function markVerified(number, jid) {
    flowStore.verified[number] = { jid, verifiedAt: Date.now() };
    saveStates(flowStore);
}
function unmarkVerified(number) {
    delete flowStore.verified[number];
    saveStates(flowStore);
}

function getState(number) { return flowStore.states[number]; }
function setState(number, data) {
    flowStore.states[number] = { ...data, updatedAt: Date.now() };
    saveStates(flowStore);
}
function clearState(number) {
    delete flowStore.states[number];
    saveStates(flowStore);
}

// Limpa estados expirados a cada minuto
setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const num of Object.keys(flowStore.states)) {
        const st = flowStore.states[num];
        if (st && st.expiresAt && now > st.expiresAt) {
            delete flowStore.states[num];
            changed = true;
        }
    }
    if (changed) saveStates(flowStore);
}, 60 * 1000);

// ---- UTILITÁRIOS ----
function money(v) {
    return Number(v || 0).toFixed(2).replace('.', ',');
}

function cleanNumber(raw) {
    return String(raw || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function sendText(jid, text) {
    return deps.waBridge.sendText(jid, text);
}

function sendInteractive(jid, opts) {
    return deps.waBridge.sendInteractive(jid, opts);
}

// Envia a chave/código PIX logo abaixo de forma automática (fallback de cópia)
async function sendPixKeyAutomatically(jid, payment) {
    const code = payment.qrCode || '';
    if (!code) return;

    const caption =
        '🔑 *CÓDIGO PIX COPIA E COLA*\n\n' +
        '`' + code + '`\n\n' +
        '👆 Toque e segure para copiar ou use o botão abaixo.';

    try {
        await sendInteractive(jid, {
            body: caption,
            buttons: [
                { id: 'copy_pix_' + payment.id, text: '📋 Copiar código PIX', type: 'reply' },
                { id: 'main_pix', text: '💸 Menu PIX', type: 'reply' },
                { id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' }
            ]
        });
    } catch (e) {
        try { await sendText(jid, caption); } catch (e2) {}
    }
}

// ---- VERIFICAÇÃO DE ENTRADA ----
async function checkEntryStatus(number) {
    const st = deps.ensureP4State(deps.db.getState());

    // Prioridade: destinos múltiplos do Painel 4
    if (Array.isArray(st.destinations) && st.destinations.some(d => d.required !== false)) {
        const r = await deps.verifyAllDestinations(deps.getSock(), number);
        return r;
    }

    // Fallback: groupJid / channelJid do Painel 1
    const groupJid = st.settings.groupJid;
    const channelJid = st.settings.channelJid;
    if (!groupJid && !channelJid) return { ok: true, details: [] };

    const inGroup = groupJid ? await deps.isNumberInGroup(groupJid, number, true) : true;
    let inChannel = true;
    if (channelJid && channelJid.endsWith('@g.us')) {
        inChannel = await deps.isNumberInGroup(channelJid, number, true);
    } else if (channelJid && channelJid.endsWith('@newsletter')) {
        inChannel = true; // limitação do WhatsApp/Baileys
    }
    return { ok: inGroup && inChannel, inGroup, inChannel, details: [] };
}

// ---- MENSAGEM DE BLOQUEIO ----
async function sendLockMessage(jid, user) {
    const st = deps.ensureP4State(deps.db.getState());
    const dests = (st.destinations || []).filter(d => d.required !== false);
    let buttons = [];

    if (dests.length) {
        dests.slice(0, 3).forEach(d => {
            buttons.push({ id: 'dest_' + d.id, text: d.name, type: 'url', url: d.link });
        });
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

    const lockBody = (st.messages.lock || '🔒 *ACESSO RESTRITO*')
        .replace(/{store}/g, st.settings.storeName);

    const sent = await sendInteractive(jid, {
        body: lockBody,
        footer: st.messages.lockFooter || '',
        buttons
    });

    setLock(user.number, {
        jid,
        key: sent?.key || null,
        timestamp: Date.now()
    });
    unmarkVerified(user.number);
}

// ---- EDIÇÃO DO BLOQUEIO + BOAS-VINDAS ----
async function sendUnlockedAndWelcome(jid, user) {
    const st = deps.ensureP4State(deps.db.getState());
    const lock = getLock(user.number);

    if (lock?.key) {
        try {
            await deps.getSock().sendMessage(jid, {
                text: st.messages.unlocked || '✅ *ACESSO REALIZADO COM SUCESSO!*',
                edit: lock.key
            });
        } catch (e) {}
        clearLock(user.number);
    }

    markVerified(user.number, jid);
    await sendMainWelcome(jid, user);
}

// ---- MENU PRINCIPAL ----
async function sendMainWelcome(jid, user) {
    const st = deps.ensureP4State(deps.db.getState());

    const text = (st.messages.welcome || '🎉 *BEM-VINDO(A) À {store}!*')
        .replace(/{store}/g, st.settings.storeName)
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, money(user.balance));

    // Botões dinâmicos configurados no Painel 1
    const configButtons = st.buttons.main || [];
    let buttons = configButtons.map(b => ({
        id: b.value || b.id,
        text: b.text,
        type: b.type === 'url' ? 'url' : 'reply',
        url: b.value
    }));

    // Garante botões padrão da spec se não houver configurado
    if (!buttons.length) {
        buttons = [
            { id: 'main_pix', text: '💸 Adicionar Saldo', type: 'reply' },
            { id: 'main_catalog', text: '💎 Assinaturas Premium', type: 'reply' },
            { id: 'main_account', text: '👤 Minha Conta', type: 'reply' },
            { id: 'main_associate', text: '💼 Área de Associado', type: 'reply' },
            { id: 'main_support', text: '🆘 Contato do Suporte', type: 'reply' }
        ];
    }

    await sendInteractive(jid, { body: text, buttons });
}

// ---- MENU DE PIX ----
async function sendPixMenu(jid, user) {
    const st = deps.pixService.ensurePixState(deps.db.getState());

    const buttons = (st.settings.pixPresetValues || []).map(v => ({
        id: 'pix_val_' + v,
        text: '💠 PIX R$ ' + money(v),
        type: 'reply'
    }));

    buttons.push({ id: 'pix_custom', text: '💠 Digite outro valor', type: 'reply' });
    buttons.push({ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' });

    const body = (st.messages.pixMenu || '💸 *MENU DE OPÇÕES DE PIX* 💸')
        .replace(/{store}/g, st.settings.storeName);

    await sendInteractive(jid, { body, buttons });
}

// ---- PERGUNTA VALOR PERSONALIZADO ----
async function askCustomPixValue(jid, user) {
    const st = deps.pixService.ensurePixState(deps.db.getState());
    const timeout = Number(st.settings.bonusTimeoutSeconds || 80) * 1000;

    setState(user.number, {
        action: 'await_pix_value',
        expiresAt: Date.now() + timeout
    });

    const body = (st.messages.pixCustomAsk || '💰 *ADICIONAR SALDO*\n\nQual valor deseja recarregar?')
        .replace(/{min}/g, money(st.settings.pixMin))
        .replace(/{max}/g, money(st.settings.pixMax));

    await sendInteractive(jid, {
        body,
        buttons: [{ id: 'pix_cancel_custom', text: '❌ Cancelar', type: 'reply' }]
    });
}

// ---- CANCELAMENTO DE RECARGA ----
async function cancelCustomPix(jid, user) {
    clearState(user.number);
    const st = deps.ensureP4State(deps.db.getState());
    const msg = st.messages.pixCancel || '❌ *RECARGA CANCELADA!*\n\nSua solicitação de adição de saldo foi cancelada com sucesso.\n\nNenhuma cobrança foi gerada e nenhum valor foi descontado.';
    await sendText(jid, msg);
}

// ---- INÍCIO DO FLUXO PIX (VALOR PRONTO OU /PIX) ----
async function startPixFlow(jid, user, amount) {
    const st = deps.pixService.ensurePixState(deps.db.getState());
    const min = Number(st.settings.pixMin || 5);
    const max = Number(st.settings.pixMax || 500);

    if (isNaN(amount) || amount <= 0) {
        await sendText(jid, st.messages.invalidValue || '❌ Valor inválido.');
        return;
    }
    if (amount < min) {
        const msg = (st.messages.pixLimitMin || '⚠️ *VALOR ABAIXO DO LIMITE!*\n\nO valor mínimo permitido é R$ {min}.')
            .replace(/{min}/g, money(min));
        await sendText(jid, msg);
        return;
    }
    if (amount > max) {
        const msg = (st.messages.pixLimitMax || '⚠️ *VALOR ACIMA DO LIMITE!*\n\nDesculpe, o valor máximo permitido para recarga é de R$ {max}.\n\nInforme um valor dentro dos limites permitidos.')
            .replace(/{max}/g, money(max));
        await sendText(jid, msg);
        return;
    }

    // Mensagem de processamento
    const loadingText = st.messages.pixGenerating || '⏳ *Gerando pagamento, aguarde...*';
    const loading = await sendText(jid, loadingText);

    // Cria cobrança
    let res;
    try {
        res = await deps.pixService.createPixCharge(user, amount);
    } catch (e) {
        await sendText(jid, '❌ Erro ao gerar pagamento: ' + e.message);
        return;
    }

    // Se já existe PIX pendente
    if (res.pendingExists) {
        const p = res.payment;
        const pendingText = (st.messages.pixPending || '⚠️ *PAGAMENTO PENDENTE!*\n\nDesculpe, você já possui um pagamento em aberto.')
            .replace(/{txid}/g, p.id)
            .replace(/{amount}/g, money(p.amount));

        try {
            await deps.getSock().sendMessage(jid, { text: pendingText, edit: loading.key });
        } catch (e) { await sendText(jid, pendingText); }

        // Fallback: manda o código PIX anterior logo abaixo automaticamente
        await sendPixKeyAutomatically(jid, p);
        return;
    }

    const p = res.payment;

    // Texto completo de detalhes (Spec 4.4)
    const details = (st.messages.pixDetails || '💰 *ADICIONAR SALDO COM PIX AUTOMÁTICO* 💠')
        .replace(/{txid}/g, p.id)
        .replace(/{amount}/g, money(p.amount))
        .replace(/{expiry}/g, deps.pixService.formatExpiry(p.expiresAt))
        .replace(/{expire}/g, String(st.settings.pixExpireMinutes || 30));

    // Edita a mensagem "Gerando pagamento..."
    try {
        await deps.getSock().sendMessage(jid, { text: details, edit: loading.key });
    } catch (e) {
        await sendText(jid, details);
    }

    // Envia o QR Code em imagem
    try {
        const qrBuf = await deps.pixService.generateQrBuffer(p.qrCode);
        await deps.waBridge.sendImage(jid, qrBuf, details);
    } catch (e) {
        console.error('[PIX] Falha ao enviar QR:', e.message);
    }

    // FALLBACK IMPORTANTE: envia a chave PIX copia e cola logo abaixo automaticamente
    await sendPixKeyAutomatically(jid, p);

    clearState(user.number);
}

// ---- TRATAMENTO DE BOTÕES DA PARTE 1 ----
async function handleButton1(btnId, jid, user, msg) {
    const st = deps.ensureP4State(deps.db.getState());

    if (btnId === 'verify_join') {
        deps.markNewsletterDestinationsManualVerified(user.number);
        const status = await checkEntryStatus(user.number);
        if (status.ok) await sendUnlockedAndWelcome(jid, user);
        else await sendLockMessage(jid, user);
        return true;
    }

    if (btnId === 'main_menu' || btnId === 'main_back') {
        await sendMainWelcome(jid, user);
        return true;
    }

    if (btnId === 'main_pix' || btnId === 'btn_add_balance') {
        await sendPixMenu(jid, user);
        return true;
    }

    if (btnId === 'pix_custom') {
        await askCustomPixValue(jid, user);
        return true;
    }

    if (btnId === 'pix_cancel_custom') {
        await cancelCustomPix(jid, user);
        return true;
    }

    if (btnId.startsWith('pix_val_')) {
        const val = parseFloat(btnId.replace('pix_val_', '').replace(',', '.'));
        await startPixFlow(jid, user, val);
        return true;
    }

    if (btnId.startsWith('copy_pix_')) {
        const payId = btnId.replace('copy_pix_', '');
        const payments = st.payments || [];
        const p = payments.find(x => String(x.id) === String(payId));
        if (p && p.qrCode) {
            // Sempre envia a chave logo abaixo (fallback de cópia silenciosa)
            await sendText(jid, '🔑 *Código PIX Copia e Cola:*\n\n`' + p.qrCode + '`');
        } else {
            await sendText(jid, '⚠️ Código PIX não encontrado.');
        }
        return true;
    }

    if (btnId === 'main_catalog' || btnId === 'btn_catalog' || btnId === 'main_premium' || btnId === 'btn_premium') {
        // Encaminha para a Parte 2 (Catálogo)
        if (deps.handleCatalogButton) {
            return await deps.handleCatalogButton(btnId, jid, user, msg);
        }
        return false;
    }

    if (btnId === 'main_account' || btnId === 'btn_account' || btnId === 'main_associate' || btnId === 'btn_associate' || btnId === 'main_support' || btnId === 'btn_support') {
        // Encaminha para a Parte 3 (Conta/Associados/Suporte)
        if (deps.handleAccountButton) {
            return await deps.handleAccountButton(btnId, jid, user, msg);
        }
        return false;
    }

    return false;
}

// ---- TRATAMENTO DE TEXTO DA PARTE 1 ----
async function handleText1(text, jid, user, msg) {
    const lower = text.toLowerCase().trim();
    const st = deps.pixService.ensurePixState(deps.db.getState());

    // Comandos de entrada
    if (['oi', 'olá', 'ola', 'menu', '/menu', '/start', 'start'].includes(lower)) {
        await sendMainWelcome(jid, user);
        return true;
    }

    // Comando /pix X
    const pixMatch = lower.match(/^\/pix\s+([\d.,]+)$/i);
    if (pixMatch) {
        const amount = parseFloat(pixMatch[1].replace(',', '.'));
        await startPixFlow(jid, user, amount);
        return true;
    }

    // Estado aguardando valor personalizado
    const cst = getState(user.number);
    if (cst && cst.action === 'await_pix_value') {
        if (cst.expiresAt && Date.now() > cst.expiresAt) {
            clearState(user.number);
            await sendText(jid, st.messages.expiredRequest || '⏰ SOLICITAÇÃO EXPIRADA!');
            return true;
        }
        const val = parseFloat(text.replace(/[^\d.,]/g, '').replace(',', '.'));
        if (isNaN(val) || val <= 0) {
            await sendText(jid, st.messages.invalidValue || '❌ Valor inválido. Digite apenas números.');
            return true;
        }
        clearState(user.number);
        await startPixFlow(jid, user, val);
        return true;
    }

    return false;
}

// ---- HANDLER PRINCIPAL DA PARTE 1 ----
async function handleFlow1Message(msg, user, btnId) {
    const jid = msg.key.remoteJid;
    const st = deps.ensureP4State(deps.db.getState());

    if (user.banned) return true;

    // Manutenção
    if (st.settings.maintenance) {
        await sendText(jid, st.messages.maintenanceText || '🛠️ Estamos em manutenção.');
        return true;
    }

    const content = deps.normalizeMessageContent(msg.message);
    const text = (content?.conversation || content?.extendedTextMessage?.text || '').trim();
    const lower = text.toLowerCase();

    // Antiflood
    const hasState = !!getState(user.number);
    const isLegit = lower.startsWith('/pix') || hasState;
    const fl = deps.checkAntiflood(user.number, isLegit);
    if (fl.blocked) {
        const floodMsg = (st.messages.floodBlock || '🚫 *ACESSO TEMPORARIAMENTE BLOQUEADO*\n\n⏳ Tente novamente em: {time}')
            .replace(/{time}/g, fl.remaining);
        await sendText(jid, floodMsg);
        return true;
    }

    // Verificação de entrada/bloqueio
    const needsCheck = !isVerified(user.number) || !!getLock(user.number);
    const isEntryCommand = ['oi', 'olá', 'ola', 'menu', '/menu', '/start', 'start'].includes(lower);
    const shouldCheck = needsCheck || btnId === 'verify_join' || isEntryCommand;

    if (shouldCheck) {
        const status = await checkEntryStatus(user.number);
        if (!status.ok) {
            const lock = getLock(user.number);
            if (btnId === 'verify_join' || !lock || Date.now() - lock.timestamp > 20000) {
                await sendLockMessage(jid, user);
            }
            return true;
        } else {
            if (!isVerified(user.number) || getLock(user.number)) {
                await sendUnlockedAndWelcome(jid, user);
                return true;
            }
        }
    }

    // Botão
    if (btnId) {
        const handled = await handleButton1(btnId, jid, user, msg);
        if (handled) return true;
        return false;
    }

    // Texto
    const handledText = await handleText1(text, jid, user, msg);
    if (handledText) return true;

    return false;
}

module.exports = {
    initFlow1,
    handleFlow1Message,
    sendLockMessage,
    sendUnlockedAndWelcome,
    sendMainWelcome,
    sendPixMenu,
    startPixFlow,
    sendPixKeyAutomatically,
    unmarkVerified,
    getState,
    setState,
    clearState
};
