const fs = require('fs');

let deps = null;

function initFlow1(injected) {
    deps = injected;
}

const STATE_FILE = process.env.WA_STATE_FILE || 'wa_flow_state.json';

function loadStates() {
    try {
        if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch (e) {}
    return { locks: {}, verified: {}, states: {} };
}

function saveStates(data) {
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2)); } catch (e) {}
}

let flowStore = loadStates();

function getLock(n) { return flowStore.locks[n]; }
function setLock(n, d) { flowStore.locks[n] = d; saveStates(flowStore); }
function clearLock(n) { delete flowStore.locks[n]; saveStates(flowStore); }

function isVerified(n) { return !!flowStore.verified[n]; }
function markVerified(n, jid) { flowStore.verified[n] = { jid, verifiedAt: Date.now() }; saveStates(flowStore); }
function unmarkVerified(n) { delete flowStore.verified[n]; saveStates(flowStore); }

function getState(n) { return flowStore.states[n]; }
function setState(n, d) { flowStore.states[n] = { ...d, updatedAt: Date.now() }; saveStates(flowStore); }
function clearState(n) { delete flowStore.states[n]; saveStates(flowStore); }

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

function money(v) {
    return deps?.db?.fmtMoney ? deps.db.fmtMoney(v) : Number(v || 0).toFixed(2).replace('.', ',');
}

function cleanNumber(raw) {
    return String(raw || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function sendText(jid, text) { return deps.waBridge.sendText(jid, text); }
function sendInteractive(jid, opts) { return deps.waBridge.sendInteractive(jid, opts); }

// Envia a chave PIX sozinha, sem botões e sem texto extra
async function sendPixCodePlain(jid, payment) {
    const code = payment?.qrCode || '';
    if (!code) return;
    await sendText(jid, '🔑 *Código PIX Copia e Cola:*\n\n`' + code + '`');
}

async function checkEntryStatus(number) {
    const st = deps.ensureP4State(deps.db.getState());

    if (Array.isArray(st.destinations) && st.destinations.some(d => d.required !== false)) {
        const r = await deps.verifyAllDestinations(deps.getSock(), number);
        return r;
    }

    const groupJid = st.settings.groupJid;
    const channelJid = st.settings.channelJid;
    if (!groupJid && !channelJid) return { ok: true, details: [] };

    const inGroup = groupJid ? await deps.isNumberInGroup(groupJid, number, true) : true;
    let inChannel = true;
    if (channelJid && channelJid.endsWith('@g.us')) {
        inChannel = await deps.isNumberInGroup(channelJid, number, true);
    } else if (channelJid && channelJid.endsWith('@newsletter')) {
        inChannel = true;
    }
    return { ok: inGroup && inChannel, inGroup, inChannel, details: [] };
}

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

    const lockBody = (st.messages.lock || '🔒 *ACESSO RESTRITO*').replace(/{store}/g, st.settings.storeName);

    const sent = await sendInteractive(jid, {
        body: lockBody,
        footer: st.messages.lockFooter || '',
        buttons
    });

    setLock(user.number, { jid, key: sent?.key || null, timestamp: Date.now() });
    unmarkVerified(user.number);
}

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

async function sendMainWelcome(jid, user) {
    const st = deps.ensureP4State(deps.db.getState());

    const text = (st.messages.welcome || '🎉 *BEM-VINDO(A) À {store}!*')
        .replace(/{store}/g, st.settings.storeName)
        .replace(/{number}/g, user.number)
        .replace(/{balance}/g, money(user.balance));

    let buttons = (st.buttons.main || []).map(b => ({
        id: b.value || b.id,
        text: b.text,
        type: b.type === 'url' ? 'url' : 'reply',
        url: b.value
    }));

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

async function sendPixMenu(jid, user) {
    const st = deps.pixService.ensurePixState(deps.db.getState());

    const buttons = (st.settings.pixPresetValues || []).map(v => ({
        id: 'pix_val_' + v,
        text: '💠 PIX R$ ' + money(v),
        type: 'reply'
    }));

    buttons.push({ id: 'pix_custom', text: '💠 Digite outro valor', type: 'reply' });
    buttons.push({ id: 'main_menu', text: '🏠 Menu Principal', type: 'reply' });

    const body = (st.messages.pixMenu || '💸 *MENU DE OPÇÕES DE PIX* 💸').replace(/{store}/g, st.settings.storeName);

    await sendInteractive(jid, { body, buttons });
}

async function askCustomPixValue(jid, user) {
    const st = deps.pixService.ensurePixState(deps.db.getState());
    const timeout = Number(st.settings.bonusTimeoutSeconds || 80) * 1000;

    setState(user.number, { action: 'await_pix_value', expiresAt: Date.now() + timeout });

    const body = (st.messages.pixCustomAsk || '💰 *ADICIONAR SALDO*\n\nQual valor deseja recarregar?')
        .replace(/{min}/g, money(st.settings.pixMin))
        .replace(/{max}/g, money(st.settings.pixMax));

    await sendInteractive(jid, {
        body,
        buttons: [{ id: 'pix_cancel_custom', text: '❌ Cancelar', type: 'reply' }]
    });
}

async function cancelCustomPix(jid, user) {
    clearState(user.number);
    const st = deps.ensureP4State(deps.db.getState());
    const msg = st.messages.pixCancel ||
        '❌ *RECARGA CANCELADA!*\n\nSua solicitação de adição de saldo foi cancelada com sucesso.\n\nNenhuma cobrança foi gerada e nenhum valor foi descontado.';
    await sendText(jid, msg);
}

// ---- FLUXO PIX CORRIGIDO ----
async function startPixFlow(jid, user, amount) {
    const st = deps.pixService.ensurePixState(deps.db.getState());
    const min = Number(st.settings.pixMin || 5);
    const max = Number(st.settings.pixMax || 500);

    if (isNaN(amount) || amount <= 0) {
        return sendText(jid, st.messages.invalidValue || '❌ Valor inválido.');
    }
    if (amount < min) {
        const msg = (st.messages.pixLimitMin || '⚠️ *VALOR ABAIXO DO LIMITE!*\n\nO valor mínimo permitido é R$ {min}.')
            .replace(/{min}/g, money(min));
        return sendText(jid, msg);
    }
    if (amount > max) {
        const msg = (st.messages.pixLimitMax || '⚠️ *VALOR ACIMA DO LIMITE!*\n\nDesculpe, o valor máximo permitido para recarga é de R$ {max}.')
            .replace(/{max}/g, money(max));
        return sendText(jid, msg);
    }

    // 1) Mensagem de processamento (aparece)
    const loadingText = st.messages.pixGenerating || '⏳ *Gerando pagamento, aguarde...*';
    const loading = await sendText(jid, loadingText);

    // 2) Cria cobrança real
    let res;
    try {
        res = await deps.pixService.createPixCharge(user, amount);
    } catch (e) {
        return sendText(jid, '❌ Erro ao gerar pagamento: ' + e.message);
    }

    // 3) Se pendente → edita mensagem e envia o código PIX anterior sozinho, sem botões
    if (res.pendingExists) {
        const p = res.payment;
        const pendingText = (st.messages.pixPending || '⚠️ *PAGAMENTO PENDENTE!*\n\nDesculpe, você já possui um pagamento em aberto.')
            .replace(/{txid}/g, p.id)
            .replace(/{amount}/g, money(p.amount));

        try {
            await deps.getSock().sendMessage(jid, { text: pendingText, edit: loading.key });
        } catch (e) { await sendText(jid, pendingText); }

        await sendPixCodePlain(jid, p);
        return;
    }

    const p = res.payment;

    // 4) Edita a mensagem "Gerando pagamento" para os detalhes reais
    const details = (st.messages.pixDetails || '💰 *ADICIONAR SALDO COM PIX AUTOMÁTICO* 💠')
        .replace(/{txid}/g, p.id)
        .replace(/{amount}/g, money(p.amount))
        .replace(/{expiry}/g, deps.pixService.formatExpiry(p.expiresAt))
        .replace(/{expire}/g, String(st.settings.pixExpireMinutes || 30));

    try {
        await deps.getSock().sendMessage(jid, { text: details, edit: loading.key });
    } catch (e) {
        await sendText(jid, details);
    }

    // 5) Envia UMA mensagem com QR Code + legenda dos detalhes
    try {
        const qrBuf = await deps.pixService.generateQrBuffer(p.qrCode);
        await deps.waBridge.sendImage(jid, qrBuf, details);
    } catch (e) {
        console.error('[PIX] Falha ao enviar QR:', e.message);
    }

    // 6) Envia o código PIX copia e cola sozinho, sem botões
    await sendPixCodePlain(jid, p);

    clearState(user.number);
}

// ---- BOTÕES DA PARTE 1 ----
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

    if (btnId === 'main_catalog' || btnId === 'btn_catalog' || btnId === 'main_premium' || btnId === 'btn_premium') {
        if (deps.handleCatalogButton) return await deps.handleCatalogButton(btnId, jid, user, msg);
        return false;
    }

    if (['main_account', 'btn_account', 'main_associate', 'btn_associate', 'main_support', 'btn_support'].includes(btnId)) {
        if (deps.handleAccountButton) return await deps.handleAccountButton(btnId, jid, user, msg);
        return false;
    }

    return false;
}

async function handleText1(text, jid, user, msg) {
    const lower = (text || '').trim().toLowerCase();
    const st = deps.pixService.ensurePixState(deps.db.getState());

    if (['oi', 'olá', 'ola', 'menu', '/menu', '/start', 'start'].includes(lower)) {
        await sendMainWelcome(jid, user);
        return true;
    }

    const pixMatch = lower.match(/^\/pix\s+([\d.,]+)$/i);
    if (pixMatch) {
        const amount = parseFloat(pixMatch[1].replace(',', '.'));
        await startPixFlow(jid, user, amount);
        return true;
    }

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

async function handleFlow1Message(msg, user, btnId) {
    const jid = msg.key.remoteJid;
    const st = deps.ensureP4State(deps.db.getState());

    if (user.banned) return true;

    if (st.settings.maintenance) {
        await sendText(jid, st.messages.maintenanceText || '🛠️ Estamos em manutenção.');
        return true;
    }

    const content = deps.normalizeMessageContent(msg.message);
    const text = (content?.conversation || content?.extendedTextMessage?.text || '').trim();
    const lower = text.toLowerCase();

    const hasState = !!getState(user.number);
    const isLegit = lower.startsWith('/pix') || hasState;
    const fl = deps.checkAntiflood(user.number, isLegit);
    if (fl.blocked) {
        const floodMsg = (st.messages.floodBlock || '🚫 *ACESSO TEMPORARIAMENTE BLOQUEADO*\n\n⏳ Tente novamente em: {time}')
            .replace(/{time}/g, fl.remaining);
        await sendText(jid, floodMsg);
        return true;
    }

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

    if (btnId) {
        const handled = await handleButton1(btnId, jid, user, msg);
        if (handled) return true;
        return false;
    }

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
    unmarkVerified,
    getState,
    setState,
    clearState
};
