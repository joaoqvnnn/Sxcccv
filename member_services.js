const PDFDocument = require('pdfkit');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const db = require('./db');
const { ensureP4State } = require('./admin_panel_4');

function money(v) { return db.fmtMoney(v); }

// Máscara: 573180771569 -> 573***69
function maskNumber(num) {
    const clean = String(num || '').replace(/\D/g, '');
    if (clean.length <= 5) return clean;
    return clean.slice(0, 3) + '***' + clean.slice(-2);
}

function maskEmail(email) {
    const [user, domain] = String(email || '').split('@');
    if (!domain) return email || '';
    return user.slice(0, 2) + '***@' + domain;
}

function hashPassword(pass) {
    return crypto.createHash('sha256').update(String(pass) + 'doguinha_salt').digest('hex');
}

function formatDateBR(ts) {
    if (!ts) return '-';
    try { return new Date(ts).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }); }
    catch (e) { return '-'; }
}

// ---- PDF PERSONALIZÁVEL ----
function generatePurchasesPDF(user, extra = {}) {
    return new Promise((resolve, reject) => {
        try {
            const st = ensureP4State(db.getState());
            const pdfCfg = st.settings.pdfConfig || {};
            const storeName = (pdfCfg.storeName || st.settings.storeName || 'DOGUINHA STORE').toUpperCase();
            const color = pdfCfg.color || '#000000';
            const accentColor = pdfCfg.accentColor || '#25D366';

            const buys = (st.purchases || []).filter(p => String(p.userId) === String(user.id));
            const doc = new PDFDocument({ margin: 40, size: 'A4' });
            const chunks = [];
            doc.on('data', c => chunks.push(c));
            doc.on('end', () => resolve(Buffer.concat(chunks)));

            doc.fillColor(color).font('Helvetica-Bold').fontSize(22).text(storeName, { align: 'center' });
            doc.moveDown(0.2);
            doc.fillColor(accentColor).font('Helvetica-Bold').fontSize(14).text('Histórico / Credenciais', { align: 'center' });
            doc.moveDown(0.2);
            doc.fillColor('#444').font('Helvetica').fontSize(10).text('Emitido em ' + formatDateBR(Date.now()), { align: 'center' });
            doc.moveDown(0.8);

            doc.strokeColor(accentColor).lineWidth(2).moveTo(40, doc.y).lineTo(555, doc.y).stroke();
            doc.moveDown(0.8);

            doc.fillColor('#000').font('Helvetica-Bold').fontSize(12).text('Dados do Cliente');
            doc.moveDown(0.3);
            doc.font('Helvetica').fontSize(11);
            doc.text('Nome: ' + (user.name || '-'));
            doc.text('WhatsApp: ' + (user.number || '-'));
            doc.text('E-mail: ' + (user.email || extra.email || '-'));
            doc.text('Saldo: R$ ' + money(user.balance));
            doc.text('Bônus: R$ ' + money(user.bonus));
            doc.moveDown(0.8);

            doc.strokeColor('#ccc').lineWidth(1).moveTo(40, doc.y).lineTo(555, doc.y).stroke();
            doc.moveDown(0.8);

            if (extra.purchase) {
                const b = extra.purchase;
                doc.font('Helvetica-Bold').fontSize(13).text('Credenciais de Acesso');
                doc.moveDown(0.4);
                doc.font('Helvetica-Bold').fontSize(12).text('Produto: ' + (b.productName || '-'));
                doc.font('Helvetica').fontSize(11);
                doc.text('E-mail de acesso: ' + (b.email || '-'));
                doc.text('Senha de acesso: ' + (b.password || '-'));
                doc.text('Data: ' + formatDateBR(b.createdAt));
                if (b.expiresAt) doc.text('Vencimento: ' + formatDateBR(b.expiresAt));
                if (b.activationLink) doc.text('Ativação: ' + b.activationLink);
            } else {
                if (!buys.length) {
                    doc.font('Helvetica').fontSize(12).text('Nenhuma compra registrada.');
                } else {
                    buys.forEach((b, i) => {
                        if (doc.y > 740) doc.addPage();
                        doc.font('Helvetica-Bold').fontSize(12).text((i + 1) + '. ' + (b.productName || '-'));
                        doc.font('Helvetica').fontSize(10);
                        doc.text('Data: ' + formatDateBR(b.createdAt));
                        doc.text('Valor: R$ ' + money(b.price));
                        doc.text('Status: ' + (b.status || 'Entregue'));
                        if (b.expiresAt) doc.text('Vencimento: ' + formatDateBR(b.expiresAt));
                        doc.text('E-mail: ' + (b.email || '-'));
                        doc.text('Senha: ' + (b.password || '-'));
                        doc.moveDown(0.6);
                    });
                }
            }

            doc.moveDown(1);
            doc.fillColor('#666').font('Helvetica-Oblique').fontSize(9)
                .text('Documento individual e protegido. Não compartilhe suas credenciais.', { align: 'center' });

            doc.end();
        } catch (e) { reject(e); }
    });
}

// ---- E-MAIL SMTP ----
function getTransport() {
    const st = ensureP4State(db.getState());
    const s = st.settings;
    const host = s.smtpHost || process.env.SMTP_HOST;
    const port = Number(s.smtpPort || process.env.SMTP_PORT || 587);
    const user = s.smtpUser || process.env.SMTP_USER;
    const pass = s.smtpPass || process.env.SMTP_PASS;
    if (!host || !user || !pass) return null;
    return nodemailer.createTransport({ host, port, secure: port === 465, auth: { user, pass } });
}

async function sendEmailWithCode(toEmail, code, storeName) {
    const st = ensureP4State(db.getState());
    const transport = getTransport();
    if (!transport) {
        console.warn('[EMAIL] SMTP não configurado. Código:', code);
        return { simulated: true, code };
    }
    const from = st.settings.smtpFrom || process.env.SMTP_FROM || transport.options.auth.user;
    const html = `
        <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:20px;border:1px solid #ddd;border-radius:8px">
            <h2 style="color:#25D366">${storeName || 'DOGUINHA STORE'}</h2>
            <p>Você solicitou a validação do seu e-mail.</p>
            <p>Seu código de 6 dígitos é:</p>
            <div style="font-size:32px;font-weight:bold;letter-spacing:6px;text-align:center;padding:16px;background:#f5f5f5;border-radius:8px">${code}</div>
            <p style="color:#666;font-size:12px">O código expira em 5 minutos. Não compartilhe com ninguém.</p>
        </div>
    `;
    await transport.sendMail({ from, to: toEmail, subject: `Código de verificação - ${storeName || 'DOGUINHA STORE'}`, html });
    return { simulated: false };
}

async function sendCredentialsEmail(toEmail, user, purchase) {
    const st = ensureP4State(db.getState());
    const storeName = st.settings.storeName || 'DOGUINHA STORE';
    const transport = getTransport();
    const pdfBuf = await generatePurchasesPDF(user, { purchase, email: toEmail });

    if (!transport) {
        console.warn('[EMAIL] SMTP não configurado. Credenciais:', purchase.email, purchase.password);
        return { simulated: true };
    }

    const from = st.settings.smtpFrom || process.env.SMTP_FROM || transport.options.auth.user;
    const html = `
        <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:20px;border:1px solid #ddd;border-radius:8px">
            <h2 style="color:#25D366">${storeName}</h2>
            <p>✅ <b>E-mail confirmado!</b> Suas credenciais foram liberadas.</p>
            <p><b>Produto:</b> ${purchase.productName}</p>
            <p><b>E-mail de acesso:</b> ${purchase.email}</p>
            <p><b>Senha de acesso:</b> ${purchase.password}</p>
            <p style="color:#666;font-size:12px">Em anexo o PDF com os detalhes completos.</p>
        </div>
    `;

    await transport.sendMail({
        from, to: toEmail, subject: `Credenciais - ${purchase.productName}`, html,
        attachments: [{ filename: `credenciais_${user.number}.pdf`, content: pdfBuf, contentType: 'application/pdf' }]
    });
    return { simulated: false };
}

// ---- EXPIRAÇÃO: 3 DIAS ANTES + NO DIA ----
function startExpirationMonitor(waBridge) {
    setInterval(async () => {
        try {
            const st = ensureP4State(db.getState());
            const now = Date.now();
            const THREE = 3 * 24 * 60 * 60 * 1000;
            const botNum = String(st.settings.botWhatsAppNumber || '').replace(/\D/g, '');
            const deepLink = botNum ? `https://wa.me/${botNum}?text=${encodeURIComponent('/pix')}` : '';

            for (const p of st.purchases || []) {
                if (!p.expiresAt) continue;
                const jid = `${p.userId}@s.whatsapp.net`;

                if (!p.warned3d && p.expiresAt - now <= THREE && p.expiresAt > now) {
                    p.warned3d = true;
                    db.save();
                    const txt = (st.messages.expireWarn3Days ||
                        '⏰ *AVISO DE VENCIMENTO*\n\nSeu produto *{product}* vence em 3 dias ({date}).\n\nRenove para continuar!')
                        .replace(/{product}/g, p.productName)
                        .replace(/{date}/g, formatDateBR(p.expiresAt));
                    try {
                        if (deepLink) await waBridge.sendInteractive(jid, { body: txt, buttons: [{ type: 'url', url: deepLink, text: '💸 Adicionar Saldo' }] });
                        else await waBridge.sendText(jid, txt);
                    } catch (e) {}
                }

                if (!p.expiredNotified && p.expiresAt <= now) {
                    p.expiredNotified = true;
                    p.status = 'expirado';
                    db.save();
                    const txt = (st.messages.expireDayText ||
                        '❌ *SEU ACESSO EXPIROU!*\n\nO produto *{product}* expirou em {date}.\n\nToque abaixo para recarregar.')
                        .replace(/{product}/g, p.productName)
                        .replace(/{date}/g, formatDateBR(p.expiresAt));
                    try {
                        if (deepLink) await waBridge.sendInteractive(jid, { body: txt, buttons: [{ type: 'url', url: deepLink, text: '💸 Adicionar Saldo' }] });
                        else await waBridge.sendText(jid, txt);
                    } catch (e) {}
                }
            }
        } catch (e) { console.error('[EXPIRATION]', e.message); }
    }, 10 * 60 * 1000);
}

module.exports = {
    maskNumber, maskEmail, hashPassword, formatDateBR,
    generatePurchasesPDF, sendEmailWithCode, sendCredentialsEmail, startExpirationMonitor
};
