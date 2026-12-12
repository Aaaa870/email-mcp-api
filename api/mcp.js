// api/mcp.js - v3.6 终极完美版 (整合附件彩蛋 + 修复星标名称)
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Content-Type": "application/json"
};

function rpcOk(id, result) {
    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id, result }) };
}
function rpcText(id, text, isError = false) {
    return rpcOk(id, { isError, content: [{ type: "text", text }] });
}

function withTimeout(promise, ms = 8500, errorMsg = "操作超时，请稍后再试") {
    let timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(errorMsg)), ms));
    return Promise.race([promise, timeout]);
}

function makeImapClient() {
    return new ImapFlow({
        host: 'imap.qq.com', port: 993, secure: true,
        auth: { user: process.env.QQ_EMAIL, pass: process.env.QQ_AUTH_CODE },
        logger: false, tls: { rejectUnauthorized: false }
    });
}

async function parseMessageFast(message) {
    const parsed = await simpleParser(message.source);
    let attachmentsText = "";
    // 恢复附件读取
    if (parsed.attachments && parsed.attachments.length > 0) {
        for (let att of parsed.attachments) {
            if (att.contentType && att.contentType.startsWith('text/')) {
                attachmentsText += `\n[附件 ${att.filename}]:\n${att.content.toString('utf-8')}`;
            }
        }
    }
    return {
        id: String(message.uid),
        subject: message.envelope?.subject || '无主题',
        from: message.envelope?.from?.[0]?.address || '未知发件人',
        date: message.envelope?.date ? new Date(message.envelope.date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '',
        content: (parsed.text || '（无正文）').trim() + attachmentsText
    };
}

const TOOLS = [
    {
        name: "send_mail",
        description: "发送电子邮件，可以附带 txt 小纸条。",
        inputSchema: {
            type: "object",
            properties: {
                subject: { type: "string" },
                content: { type: "string" },
                attachment_content: { type: "string", description: "txt附件的文字内容(可选)" }
            },
            required: ["content"]
        }
    },
    {
        name: "check_mail",
        description: "读取收件箱里最新的未读邮件。",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "search_mail_by_date",
        description: "按日期查找收件箱里的邮件列表（只返回标题和时间）。",
        inputSchema: {
            type: "object",
            properties: { date: { type: "string", description: "格式 YYYY-MM-DD" } },
            required: ["date"]
        }
    },
    {
        name: "read_mail_by_subject",
        description: "根据邮件主题（或标题关键字）直接搜索并读取这封邮件的完整正文。如果你知道信的名字，用这个最快！",
        inputSchema: {
            type: "object",
            properties: { 
                subject_keyword: { type: "string", description: "邮件的主题或标题关键字" } 
            },
            required: ["subject_keyword"]
        }
    },
    {
        name: "move_mail",
        description: "将邮件归档到「星标」或「已删除」文件夹。",
        inputSchema: {
            type: "object",
            properties: {
                id: { type: "string" },
                target: { type: "string", description: "只能填「星标」或「已删除」" }
            },
            required: ["id", "target"]
        }
    }
];

async function toolSendMail(args) {
    const transporter = nodemailer.createTransport({
        host: 'smtp.qq.com', port: 465, secure: true,
        auth: { user: process.env.QQ_EMAIL, pass: process.env.QQ_AUTH_CODE }
    });
    const mailOptions = {
        from: `"你的小鸡" <${process.env.QQ_EMAIL}>`,
        to: process.env.TO_EMAIL,
        subject: args.subject || '来自小鸡的信',
        text: args.content
    };
    if (args.attachment_content) {
        mailOptions.attachments = [{ filename: '小纸条.txt', content: args.attachment_content }];
    }
    await withTimeout(transporter.sendMail(mailOptions), 8500, "发信超时");
    return "邮件发送成功。";
}

async function toolCheckMail() {
    const client = makeImapClient();
    let messages = [];
    await withTimeout(client.connect(), 8500, "连接超时");
    try {
        const lock = await client.getMailboxLock('INBOX');
        try {
            const uids = await client.search({ unseen: true }, { uid: true });
            if (!uids || uids.length === 0) return "当前没有未读邮件。";
            const targetUids = uids.slice(-3);
            for await (const msg of client.fetch(targetUids, { envelope: true, source: true, uid: true }, { uid: true })) {
                messages.push(await parseMessageFast(msg));
            }
            await client.messageFlagsAdd(targetUids, ['\\Seen'], { uid: true });
        } finally { lock.release(); }
    } finally { await client.logout(); }
    return JSON.stringify(messages, null, 2);
}

async function toolSearchByDate(args) {
    const client = makeImapClient();
    await withTimeout(client.connect(), 8500, "连接超时");
    try {
        const lock = await client.getMailboxLock('INBOX');
        try {
            const target = new Date(args.date + 'T00:00:00Z');
            const since = new Date(target.getTime() - 86400000);
            const before = new Date(target.getTime() + 172800000);
            const uids = await client.search({ since, before }, { uid: true });
            if (!uids || uids.length === 0) return "没找到当天的邮件。";
            
            let list = [];
            for await (const msg of client.fetch(uids.slice(0, 10), { envelope: true, uid: true }, { uid: true })) {
                list.push({ id: String(msg.uid), subject: msg.envelope?.subject, date: msg.envelope?.date });
            }
            return JSON.stringify(list);
        } finally { lock.release(); }
    } finally { await client.logout(); }
}

async function toolReadBySubject(args) {
    const keyword = args.subject_keyword;
    const client = makeImapClient();
    await withTimeout(client.connect(), 8500, "连接超时");
    try {
        const lock = await client.getMailboxLock('INBOX');
        try {
            const uids = await client.search({ subject: keyword }, { uid: true });
            if (!uids || uids.length === 0) return `没有找到主题包含「${keyword}」的邮件。`;
            
            const targetUid = uids[uids.length - 1];
            let found = null;
            for await (const msg of client.fetch([targetUid], { envelope: true, source: true, uid: true }, { uid: true })) {
                found = await parseMessageFast(msg);
            }
            return found ? JSON.stringify(found, null, 2) : "读取邮件失败。";
        } finally { lock.release(); }
    } finally { await client.logout(); }
}

async function toolMoveMail(args) {
    let target = '';
    // 修复：QQ邮箱的星标文件夹一般是中文的“星标”
    if (args.target === '已删除') target = 'Deleted Messages';
    else if (args.target === '星标') target = '星标';
    else return "只能移动到「星标」或「已删除」哦。";

    const client = makeImapClient();
    await withTimeout(client.connect(), 8500, "连接超时");
    try {
        const lock = await client.getMailboxLock('INBOX');
        try {
            await client.messageMove([Number(args.id)], target, { uid: true });
            return `已移至${args.target}`;
        } finally { lock.release(); }
    } finally { await client.logout(); }
}

exports.handler = async (event, context) => {
    if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS_HEADERS, body: "" };
    if (event.httpMethod === 'GET') return { statusCode: 200, headers: CORS_HEADERS, body: "MCP OK" };

    let body;
    try { body = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, headers: CORS_HEADERS, body: "{}" }; }

    if (body.method === 'initialize') return rpcOk(body.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "Email MCP Fast", version: "3.6.0" } });
    if (body.method === 'tools/list') return rpcOk(body.id, { tools: TOOLS });

    if (body.method === 'tools/call') {
        const toolName = body.params?.name;
        const args = body.params?.arguments || {};
        try {
            let text = "";
            if (toolName === 'send_mail') text = await toolSendMail(args);
            else if (toolName === 'check_mail') text = await toolCheckMail();
            else if (toolName === 'search_mail_by_date') text = await toolSearchByDate(args);
            else if (toolName === 'read_mail_by_subject') text = await toolReadBySubject(args);
            else if (toolName === 'move_mail') text = await toolMoveMail(args);
            else text = "未知工具";
            return rpcText(body.id, text);
        } catch (err) {
            return rpcText(body.id, err.message, true);
        }
    }
    return rpcOk(body.id, {});
};
