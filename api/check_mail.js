const { ImapFlow } = require('imapflow'); 
const { simpleParser } = require('mailparser'); 

exports.handler = async (event, context) => {
    const client = new ImapFlow({
        host: 'imap.qq.com',
        port: 993,
        secure: true,
        auth: {
            user: process.env.QQ_EMAIL,
            pass: process.env.QQ_AUTH_CODE
        },
        logger: false
    });

    let messages = [];
    try {
        await client.connect();
        let lock = await client.getMailboxLock('INBOX');
        try {
            let searchResult = await client.search({ unseen: true });
            if (searchResult && searchResult.length > 0) {
                let targetSeq = searchResult.slice(-3);
                let range = targetSeq.join(',');
                for await (let message of client.fetch(range, { envelope: true, source: true })) {
                    let parsed = await simpleParser(message.source);
                    messages.push({
                        subject: message.envelope.subject || '无主题',
                        from: message.envelope.from?.[0]?.address || '未知发件人',
                        date: message.envelope.date,
                        content: (parsed.text || '（无文字正文）').trim().slice(0, 500)
                    });
                }
                messages.reverse();
                await client.messageFlagsAdd(range, ['Seen']);
            }
        } finally {
            lock.release();
        }
        await client.logout();
    } catch (err) {
        return {
            statusCode: 500,
            body: JSON.stringify({ error: err.message })
        };
    }

    if (messages.length === 0) {
        return {
            statusCode: 200,
            headers: { "Access-Control-Allow-Origin": "*" },
            body: JSON.stringify({
                success: true,
                count: 0,
                emails: [],
                notice: "当前没有收到新的未读邮件（之前的邮件已阅读过，对方尚未回复）。"
            })
        };
    }

    return {
        statusCode: 200,
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify({ success: true, count: messages.length, emails: messages })
    };
};
