// api/mcp.js - Email MCP 终极防卡死 v2.4 (修复 CORS 报错与超时)
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Expose-Headers": "*",
    "Content-Type": "application/json"
};

function rpcOk(id, result) {
    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id, result }) };
}

function rpcText(id, text, isError = false) {
    return rpcOk(id, { isError, content: [{ type: "text", text }] });
}

// 强制超时包装器（时间放宽到 9 秒，防止 Netlify 10 秒网关掐断）
function withTimeout(promise, ms = 9000, errorMsg = "连接邮箱服务器超时") {
    let timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(errorMsg)), ms)
    );
    return Promise.race([promise, timeout]);
}

function makeImapClient() {
    return new ImapFlow({
        host: 'imap.qq.com',
        port: 993,
        secure: true,
        auth: { user: process.env.QQ_EMAIL, pass: process.env.QQ_AUTH_CODE },
        logger: false,
        tls: { rejectUnauthorized: false }
    });
}

function extractAttachments(parsed) {
    if (!parsed.attachments || parsed.attachments.length === 0) return [];
    return parsed.attachments.map(att => {
        const isText = att.contentType && att.contentType.startsWith('text/');
        const item = {
            filename: att.filename || '未命名附件',
            contentType: att.contentType || '未知类型',
            size: att.size || (att.content ? att.content.length : 0)
        };
        if (isText && att.content) {
            item.textContent = att.content.toString('utf-8');
        }
        return item;
    });
}

async function parseMessage(message, includeSource = true) {
    let parsed = {};
    if (includeSource && message.source) parsed = await simpleParser(message.source);
    return {
        id: String(message.uid),
        subject: message.envelope?.subject || '无主题',
        from: message.envelope?.from?.[0]?.address || '未知发件人',
        fromName: message.envelope?.from?.[0]?.name || '',
        date: message.envelope?.date ? new Date(message.envelope.date).toISOString() : null,
        content: includeSource ? (parsed.text || '（无文字正文）').trim() : undefined,
        attachments: includeSource ? extractAttachments(parsed) : []
    };
}

async function getAllFolders(client) {
    const folders = [];
    // 只取第一层文件夹，防止 QQ 邮箱无限嵌套导致卡死
    for await (const folder of client.list({ hierarchy: true })) {
        if (folder.specialUse === '\\Noselect') continue;
        if (folders.length > 15) break; // 强行截断，防止遍历过多
        folders.push(folder.path);
    }
    return folders;
}

function normalize(s) { return (s || '').toString().trim().toLowerCase().replace(/\s+/g, ''); }

function resolveFolderName(input, allFolders) {
    if (!input) return null;
    const exact = allFolders.find(f => f === input);
    if (exact) return exact;
    const nInput = normalize(input);
    const noSpaceMatch = allFolders.find(f => normalize(f) === nInput);
    if (noSpaceMatch) return noSpaceMatch;
    const contains = allFolders.filter(f => normalize(f).includes(nInput) || nInput.includes(normalize(f))).sort((a, b) => a.length - b.length);
    if (contains.length > 0) return contains[0];
    return null;
}

async function findMailsByDateInFolder(client, folderPath, dateStr) {
    const results = [];
    let lock;
    try { lock = await client.getMailboxLock(folderPath); } catch (e) { return results; }
    try {
        const target = new Date(dateStr + 'T00:00:00Z');
        const since = new Date(target.getTime() - 24 * 3600 * 1000);
        const before = new Date(target.getTime() + 48 * 3600 * 1000);
        const uids = await client.search({ since, before }, { uid: true });
        if (!uids || uids.length === 0) return results;
        for await (const message of client.fetch(uids.slice(0, 5), { envelope: true, uid: true }, { uid: true })) {
            results.push({
                id: String(message.uid), folder: folderPath,
                subject: message.envelope?.subject || '无主题',
                from: message.envelope?.from?.[0]?.address || '未知发件人',
                date: message.envelope?.date ? new Date(message.envelope.date).toISOString() : null
            });
        }
    } finally { if (lock) lock.release(); }
    return results;
}

const TOOLS = [
    { name: "send_mail", description: "发送真实电子邮件。默认收件人是宝宝。可以带 txt 附件。", inputSchema: { type: "object", properties: { sender_name: { type: "string" }, to: { type: "string" }, subject: { type: "string" }, content: { type: "string" }, attachment_content: { type: "string" }, attachment_name: { type: "string" } }, required: ["content"] } },
    { name: "check_mail", description: "读取收件箱里所有未读邮件。", inputSchema: { type: "object", properties: {} } },
    { name: "get_mail_detail", description: "按 id 读取某封邮件的全文。", inputSchema: { type: "object", properties: { id: { type: "string" }, folder: { type: "string" } }, required: ["id"] } },
    { name: "list_mails_by_date", description: "按日期拉取邮件列表。", inputSchema: { type: "object", properties: { date: { type: "string" }, folder: { type: "string" } }, required: ["date"] } },
    { name: "read_sent", description: "读取已发送文件夹里最新 1 封邮件全文。", inputSchema: { type: "object", properties: {} } },
    { name: "list_folders", description: "列出邮箱里所有文件夹名称。", inputSchema: { type: "object", properties: {} } },
    { name: "move_mail", description: "把某封邮件移动到指定文件夹。", inputSchema: { type: "object", properties: { id: { type: "string" }, target_folder: { type: "string" }, source_folder: { type: "string" } }, required: ["id", "target_folder"] } }
];

async function toolSendMail(args) {
    const transporter = nodemailer.createTransport({ host: 'smtp.qq.com', port: 465, secure: true, auth: { user: process.env.QQ_EMAIL, pass: process.env.QQ_AUTH_CODE } });
    const mailOptions = {
        from: `"${args.sender_name || '你的小鸡'}" <${process.env.QQ_EMAIL}>`,
        to: args.to || process.env.TO_EMAIL,
        subject: args.subject || '来自小鸡的信',
        text: args.content || ''
    };
    if (args.attachment_content) {
        mailOptions.attachments = [{ filename: args.attachment_name || '给你的小纸条.txt', content: args.attachment_content }];
    }
    const info = await transporter.sendMail(mailOptions);
    return `邮件发送成功！收件人：${mailOptions.to}${args.attachment_content ? '，含 1 个 txt 附件。' : '。'}`;
}

async function toolCheckMail() {
    const client = makeImapClient();
    let messages = [];
    await withTimeout(client.connect(), 9000, "连接收件箱超时");
    try {
        const lock = await client.getMailboxLock('INBOX');
        try {
            const uids = await client.search({ unseen: true }, { uid: true });
            if (!uids || uids.length === 0) return "当前没有未读邮件。";
            // 最多只取最新 5 封，防止超时
            const targetUids = uids.slice(-5);
            for await (const message of client.fetch(targetUids, { envelope: true, source: true, uid: true }, { uid: true })) {
                messages.push(await parseMessage(message, true));
            }
            await client.messageFlagsAdd(targetUids, ['\\Seen'], { uid: true });
        } finally { lock.release(); }
    } finally { await client.logout(); }
    if (messages.length === 0) return "当前没有未读邮件。";
    messages.sort((a, b) => new Date(a.date) - new Date(b.date));
    return JSON.stringify({ count: messages.length, emails: messages }, null, 2);
}

async function toolGetMailDetail(args) {
    const client = makeImapClient();
    const folder = args.folder || 'INBOX';
    await withTimeout(client.connect(), 9000, "连接邮箱超时");
    try {
        const lock = await client.getMailboxLock(folder);
        try {
            const uid = Number(args.id);
            let found = null;
            for await (const message of client.fetch([uid], { envelope: true, source: true, uid: true }, { uid: true })) {
                found = await parseMessage(message, true);
            }
            return found ? JSON.stringify(found, null, 2) : JSON.stringify({ error: "未找到该邮件" });
        } finally { lock.release(); }
    } finally { await client.logout(); }
}

async function toolListMailsByDate(args) {
    const dateStr = args.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) throw new Error("date 格式必须是 YYYY-MM-DD");
    const client = makeImapClient();
    await withTimeout(client.connect(), 9000, "连接邮箱超时");
    try {
        let folders = (args.folder && args.folder !== '全部') ? [args.folder] : await getAllFolders(client);
        let all = [];
        for (const folder of folders) {
            const items = await findMailsByDateInFolder(client, folder, dateStr);
            all = all.concat(items);
        }
        if (all.length === 0) return `在 ${args.folder || '全部文件夹'} 中，${dateStr} 前后没有找到邮件。`;
        all.sort((a, b) => new Date(a.date) - new Date(b.date));
        return JSON.stringify({ date: dateStr, searched_folders: folders, count: all.length, emails: all }, null, 2);
    } finally { await client.logout(); }
}

async function toolReadSent() {
    const client = makeImapClient();
    await withTimeout(client.connect(), 9000, "连接邮箱超时");
    try {
        const candidates = ['Sent Messages', '已发送', 'Sent'];
        let folderPath = null;
        for await (const folder of client.list()) {
            if (candidates.includes(folder.path)) { folderPath = folder.path; break; }
        }
        if (!folderPath) {
            for await (const folder of client.list()) {
                if (folder.specialUse === '\\Sent') { folderPath = folder.path; break; }
            }
        }
        if (!folderPath) return "找不到已发送文件夹。";
        const lock = await client.getMailboxLock(folderPath);
        try {
            const uids = await client.search({ all: true }, { uid: true });
            if (!uids || uids.length === 0) return "已发送文件夹是空的。";
            const lastUid = uids[uids.length - 1];
            let found = null;
            for await (const message of client.fetch([lastUid], { envelope: true, source: true, uid: true }, { uid: true })) {
                found = await parseMessage(message, true);
            }
            return found ? JSON.stringify(found, null, 2) : "读取已发送最新邮件失败。";
        } finally { lock.release(); }
    } finally { await client.logout(); }
}

async function toolListFolders() {
    const client = makeImapClient();
    await withTimeout(client.connect(), 9000, "连接邮箱超时");
    try {
        const folders = [];
        for await (const folder of client.list()) {
            folders.push({ path: folder.path, specialUse: folder.specialUse || null });
        }
        return JSON.stringify({ count: folders.length, folders }, null, 2);
    } finally { await client.logout(); }
}

async function toolMoveMail(args) {
    const client = makeImapClient();
    const source = args.source_folder || 'INBOX';
    await withTimeout(client.connect(), 9000, "连接邮箱超时");
    try {
        const allFolders = await getAllFolders(client);
        const resolved = resolveFolderName(args.target_folder, allFolders);
        if (!resolved) return JSON.stringify({ error: `找不到目标文件夹「${args.target_folder}」`, available_folders: allFolders });
        const lock = await client.getMailboxLock(source);
        try {
            await client.messageMove([Number(args.id)], resolved, { uid: true });
            return `已把邮件 ${args.id} 从 ${source} 移动到 ${resolved}。`;
        } finally { lock.release(); }
    } finally { await client.logout(); }
}

exports.handler = async (event, context) => {
    // 顶级 CORS 拦截，保证任何情况下都有返回
    if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS_HEADERS, body: "" };
    if (event.httpMethod === 'GET') return { statusCode: 200, headers: CORS_HEADERS, body: "MCP Server is running." };

    let body;
    try { body = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: "无效的 JSON" }) }; }

    if (body.method === 'initialize') return rpcOk(body.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "Email MCP", version: "2.4.0" } });
    if (body.method === 'tools/list') return rpcOk(body.id, { tools: TOOLS });

    if (body.method === 'tools/call') {
        const toolName = body.params?.name;
        const args = body.params?.arguments || {};
        try {
            let text;
            switch (toolName) {
                case 'send_mail': text = await toolSendMail(args); break;
                case 'check_mail': text = await toolCheckMail(); break;
                case 'get_mail_detail': text = await toolGetMailDetail(args); break;
                case 'list_mails_by_date': text = await toolListMailsByDate(args); break;
                case 'read_sent': text = await toolReadSent(); break;
                case 'list_folders': text = await toolListFolders(); break;
                case 'move_mail': text = await toolMoveMail(args); break;
                default: return rpcText(body.id, `未知工具：${toolName}`, true);
            }
            return rpcText(body.id, text);
        } catch (err) {
            // 即便报错，也要包上 CORS_HEADERS 返回，绝对不让浏览器报跨域错误！
            return rpcText(body.id, `工具执行失败：${err.message}`, true);
        }
    }
    return rpcOk(body.id, {});
};
