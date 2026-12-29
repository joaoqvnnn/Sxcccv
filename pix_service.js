const axios = require('axios');
const crypto = require('crypto');
const QRCode = require('qrcode');
const db = require('./db');

function ensurePixState(st) {
    if (!Array.isArray(st.payments)) st.payments = [];
    if (!Array.isArray(st.transactions)) st.transactions = [];
    if (!Array.isArray(st.referrals)) st.referrals = [];
    if (!Array.isArray(st.commissions)) st.commissions = [];
    if (!Array.isArray(st.giftCodes)) st.giftCodes = [];
    if (!Array.isArray(st.deep_links)) st.deep_links = [];
    if (!Array.isArray(st.settings.pixPresetValues)) st.settings.pixPresetValues = [5, 8, 20];
    if (typeof st.settings.bonusPercent !== 'number') st.settings.bonusPercent = 0;
    if (typeof st.settings.pixReminderEnabled !== 'boolean') st.settings.pixReminderEnabled = false;
    if (typeof st.settings.pixReminderMinutes !== 'number') st.settings.pixReminderMinutes = 10;
    if (typeof st.settings.pixMin !== 'number') st.settings.pixMin = 5;
    if (typeof st.settings.pixMax !== 'number') st.settings.pixMax = 500;
    if (typeof st.settings.pixExpireMinutes !== 'number') st.settings.pixExpireMinutes = 30;
    return st;
}

function buildFakePixCode(amount, txid, storeName) {
    const amt = Number(amount).toFixed(2);
    const nome = String(storeName || 'DOGUINHA STORE').slice(0, 15);
    return `00020126580014BR.GOV.BCB.PIX0136${txid}520400005303986540${amt.length.toString().padStart(2, '0')}${amt}5802BR5915${nome}6009SAO PAULO62070503***6304ABCD`;
}

function formatExpiry(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}, às ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function createPixCharge(user, amount) {
    const st = ensurePixState(db.getState());
    const numAmount = Number(amount);
    if (isNaN(numAmount) || numAmount <= 0) throw new Error('Valor inválido.');

    // Se já existe PIX pendente não expirado para o usuário
    const now = Date.now();
    const existing = st.payments.find(p =>
        p.userId === user.id &&
        p.status === 'pending' &&
        Number(p.expiresAt) > now
    );
    if (existing) {
        return { pendingExists: true, payment: existing };
    }

    const txid = String(Math.floor(100000000000 + Math.random() * 899999999999));
    const expireMinutes = Number(st.settings.pixExpireMinutes || 30);
    const expiresAt = now + expireMinutes * 60 * 1000;
    const token = String(st.settings.pixToken || '').trim();

    let paymentObj = {
        id: txid,
        userId: user.id,
        number: user.number,
        amount: Number(numAmount.toFixed(2)),
        status: 'pending',
        qrCode: buildFakePixCode(numAmount, txid, st.settings.storeName),
        expiresAt,
        createdAt: now,
        approvedAt: null,
        real: false,
        reminderSent: false
    };

    if (token) {
        try {
            const body = {
                transaction_amount: Number(numAmount.toFixed(2)),
                description: `Recarga ${st.settings.storeName}`,
                payment_method_id: 'pix',
                payer: { email: st.settings.pixPayerEmail || 'cliente@email.com' },
                external_reference: txid,
                date_of_expiration: new Date(expiresAt).toISOString().replace('Z', '-03:00')
            };
            if (st.settings.mpWebhookUrl) body.notification_url = st.settings.mpWebhookUrl;

            const res = await axios.post('https://api.mercadopago.com/v1/payments', body, {
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    'X-Idempotency-Key': crypto.randomUUID()
                },
                timeout: 15000
            });
            const d = res.data;
            const td = d.point_of_interaction?.transaction_data || {};
            paymentObj = {
                id: String(d.id),
                userId: user.id,
                number: user.number,
                amount: Number(numAmount.toFixed(2)),
                status: 'pending',
                qrCode: td.qr_code || paymentObj.qrCode,
                ticketUrl: td.ticket_url || '',
                expiresAt: d.date_of_expiration ? new Date(d.date_of_expiration).getTime() : expiresAt,
                createdAt: now,
                approvedAt: null,
                real: true,
                reminderSent: false
            };
        } catch (e) {
            console.error('[PIX] Mercado Pago falhou, usando fallback simulado:', e.response?.data || e.message);
        }
    }

    st.payments.unshift(paymentObj);
    db.save();
    db.logAudit('system', 'CREATE_PIX', `${user.id} R$ ${paymentObj.amount} (${paymentObj.id})`);
    return { pendingExists: false, payment: paymentObj };
}

async function approvePayment(paymentId, sockSender, botNotifier = null) {
    const st = ensurePixState(db.getState());
    const p = st.payments.find(x => String(x.id) === String(paymentId));
    if (!p) return { ok: false, reason: 'not_found' };
    if (p.status === 'approved') return { ok: false, reason: 'already_approved' };

    p.status = 'approved';
    p.approvedAt = Date.now();

    const u = db.getOrCreateUser(p.userId);
    const bonusPct = Number(st.settings.bonusPercent || 0);
    const bonusVal = Number((p.amount * (bonusPct / 100)).toFixed(2));

    u.balance = Number((Number(u.balance) + Number(p.amount)).toFixed(2));
    if (bonusVal > 0) {
        u.bonus = Number((Number(u.bonus) + bonusVal).toFixed(2));
    }

    st.transactions.unshift({
        id: 'tx_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        userId: u.id,
        type: 'deposit',
        amount: p.amount,
        description: `Recarga PIX aprovada (${p.id})${bonusVal > 0 ? ` + bônus R$ ${bonusVal}` : ''}`,
        createdAt: Date.now()
    });

    db.save();
    db.logAudit('system', 'APPROVE_PIX', `${p.id} -> ${u.id} R$ ${p.amount}`);

    const msg = (st.messages.pixApproved || '✅ Pagamento aprovado! Saldo: R$ {balance}')
        .replace(/{amount}/g, db.fmtMoney(p.amount))
        .replace(/{balance}/g, db.fmtMoney(u.balance));

    if (sockSender) {
        try { await sockSender(p.number, msg); } catch (e) {}
    }
    if (botNotifier && process.env.ADMIN_CHAT_ID) {
        try {
            await botNotifier.sendMessage(process.env.ADMIN_CHAT_ID,
                `💸 *PIX APROVADO*\n👤 Usuário: ${u.number}\n💰 Valor: R$ ${db.fmtMoney(p.amount)}\n💳 Novo saldo: R$ ${db.fmtMoney(u.balance)}`,
                { parse_mode: 'Markdown' }
            );
        } catch (e) {}
    }
    return { ok: true, payment: p, user: u };
}

function startPixLoop(sockSender, botNotifier) {
    setInterval(async () => {
        const st = ensurePixState(db.getState());
        const now = Date.now();
        const token = String(st.settings.pixToken || '').trim();

        for (const p of st.payments) {
            if (p.status !== 'pending') continue;

            // Expirado
            if (Number(p.expiresAt) <= now) {
                p.status = 'expired';
                db.save();
                continue;
            }

            // Lembrete PIX
            if (st.settings.pixReminderEnabled && !p.reminderSent) {
                const remMs = Number(st.settings.pixReminderMinutes || 10) * 60 * 1000;
                if (now - Number(p.createdAt) >= remMs) {
                    p.reminderSent = true;
                    db.save();
                    if (sockSender) {
                        try {
                            await sockSender(p.number,
                                `🔔 *VOCÊ AINDA NÃO REALIZOU SEU PAGAMENTO!*\n\n💰 Valor: R$ ${db.fmtMoney(p.amount)}\n🆔 Pedido: ${p.id}\n\nCódigo PIX:\n\`${p.qrCode}\``
                            );
                        } catch (e) {}
                    }
                }
            }

            // Consulta real Mercado Pago
            if (p.real && token) {
                try {
                    const res = await axios.get(`https://api.mercadopago.com/v1/payments/${p.id}`, {
                        headers: { Authorization: `Bearer ${token}` },
                        timeout: 10000
                    });
                    if (res.data?.status === 'approved') {
                        await approvePayment(p.id, sockSender, botNotifier);
                    } else if (['cancelled', 'rejected', 'refunded'].includes(res.data?.status)) {
                        p.status = res.data.status;
                        db.save();
                    }
                } catch (e) {}
            }
        }
    }, 10000);
}

async function generateQrBuffer(pixCode) {
    return QRCode.toBuffer(pixCode, { width: 600, margin: 2 });
}

module.exports = {
    ensurePixState,
    createPixCharge,
    approvePayment,
    startPixLoop,
    generateQrBuffer,
    formatExpiry
};
