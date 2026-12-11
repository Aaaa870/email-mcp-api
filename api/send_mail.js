const nodemailer = require('nodemailer');

exports.handler = async (event, context) => {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 200, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, GET, OPTIONS" } };
    }

    let body = {};
    try { body = JSON.parse(event.body || '{}'); } catch(e) {}
    
    const { subject, content, sender, senderName, sender_name, sendername } = body; 

    if (!subject || !content) {
        return { statusCode: 400, body: JSON.stringify({ error: '缺少 subject 或 content 参数' }) };
    }

    const displayName = sender || senderName || sender_name || sendername || 'AI Companion';

    const transporter = nodemailer.createTransport({
        host: 'smtp.qq.com',
        port: 465,
        secure: true,
        auth: {
            user: process.env.QQ_EMAIL,
            pass: process.env.QQ_AUTH_CODE
        }
    });

    try {
        const info = await transporter.sendMail({
            from: `"${displayName}" <${process.env.QQ_EMAIL}>`,
            to: process.env.TO_EMAIL || process.env.QQ_EMAIL,
            subject: subject,
            text: content
        });
        return {
            statusCode: 200,
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({ success: true, messageId: info.messageId })
        };
    } catch (err) {
        return {
            statusCode: 500,
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({ error: err.message })
        };
    }
};
