// api/mcp.js - Email MCP 终极防拦截版 v2.2
// 修复小手机 Failed to fetch 的 CORS 拦截问题

const nodemailer = require('nodemailer');

// ---------- 通用响应：补全浏览器要求的跨域头 ----------
const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Expose-Headers": "*", // 新增：允许前端读取所有响应头
    "Content-Type": "application/json"
};

function rpcOk(id, result) {
    return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({ jsonrpc: "2.0", id, result })
    };
}

function rpcText(id, text, isError = false) {
    return rpcOk(id, {
        isError,
        content: [{ type: "text", text }]
    });
}

// ---------- IMAP 连接 ----------
function makeImapClient() {
    const { ImapFlow } = require('imapflow');
    return new ImapFlow({
        host: 'imap.qq.com',
        port: 993,
        secure: true,
        auth: {
            user: process.env.QQ_EMAIL,
            pass: process.env.QQ_AUTH_CODE
        },
        logger: false
    });
}

// ---------- 附件读取 ----------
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
    const { simpleParser } = require('mailparser');
    let parsed = {};
    if (includeSource && message.source) {
        parsed = await simpleParser(message.source);
    }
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
    for await (const folder of client.list()) {
        if (folder.specialUse === '\\Noselect') continue;
        folders.push(folder.path);
    }
    return folders;
}

// ---------- 文件夹模糊匹配 ----------
function normalize(s) {
    return (s || '').toString().trim().toLowerCase().replace(/\s+/g, '');
}

function resolveFolderName(input, allFolders) {
    if (!input) return null;
    const exact = allFolders.find(f => f === input);
    if (exact) return exact;

    const nInput = normalize(input);
    const noSpaceMatch = allFolders.find(f => normalize(f) === nInput);
    if (noSpaceMatch) return noSpaceMatch;

    const contains = allFolders
        .filter(f => normalize(f).includes(nInput) || nInput.includes(normalize(f)))
        .sort((a, b) => a.length - b.length);
    if (contains.length > 0) return contains[0];

    return null;
}

async function findMailsByDateInFolder(client, folderPath, dateStr) {
    const results = [];
    let lock;
    try {
        lock = await client.getMailboxLock(folderPath);
    } catch (e) {
        return results;
    }
    try {
        const target = new Date(dateStr + 'T00:00:00Z');
        const since = new Date(target.getTime() - 24 * 3600 * 1000);
        const before = new Date(target.getTime() + 48 * 3600 * 1000);

        const uids = await client.search({ since, before }, { uid: true });
        if (!uids || uids.length === 0) return results;

        for await (const message of client.fetch(uids, {
            envelope: true,
            uid: true
        }, { uid: true })) {
            results.push({
                id: String(message.uid),
                folder: folderPath,
                subject: message.envelope?.subject || '无主题',
                from: message.envelope?.from?.[0]?.address || '未知发件人',
                date: message.envelope?.date
                    ? new Date(message.envelope.date).toISOString()
                    : null
            });
        }
    } finally {
        if (lock) lock.release();
    }
    return results;
}

// ---------- 工具定义 ----------
const TOOLS = [
    {
        name: "send_mail",
        description: "发送真实电子邮件。默认收件人是宝宝（TO_EMAIL），除非明确传入 to 参数才发给其他邮箱。可以通过 attachment_content 和 attachment_name 发送一个 txt 附件，用于藏一些不在正文里说的话。",
        inputSchema: {
            type: "object",
            properties: {
                sender_name: { type: "string", description: "发件人显示名称" },
                to: { type: "string", description: "收件人邮箱。不填则默认发给宝宝。只有在用户明确给出其他邮箱时才填写。" },
                subject: { type: "string", description: "邮件主题" },
                content: { type: "string", description: "邮件正文" },
                attachment_content: { type: "string", description: "可选。txt 附件的文字内容，用于藏一些不想写在正文里的话。" },
                attachment_name: { type: "string", description: "可选。附件文件名，默认 给你的小纸条.txt" }
            },
            required: ["content"]
        }
    },
    {
        name: "check_mail",
        description: "读取收件箱里所有未读邮件，返回每一封的全文（主题、发件人、日期、正文，以及文本附件内容）。不限制数量。",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "get_mail_detail",
        description: "按 id 读取某封邮件的全文，包括文本附件内容。用于读已读邮件。",
        inputSchema: {
            type: "object",
            properties: {
                id: { type: "string", description: "邮件 id（check_mail 或 list_mails_by_date 返回的 id）" },
                folder: { type: "string", description: "邮件所在文件夹，默认 INBOX" }
            },
            required: ["id"]
        }
    },
    {
        name: "list_mails_by_date",
        description: "按日期拉取某个文件夹里的邮件列表（只返回主题、发件人、日期、id，不返回正文）。用户说'找找某天的那封信'时使用。folder 传 '全部' 会遍历所有文件夹并在结果里标注来源。",
        inputSchema: {
            type: "object",
            properties: {
                date: { type: "string", description: "日期，格式 YYYY-MM-DD，例如 2025-05-20" },
                folder: { type: "string", description: "文件夹名，默认 INBOX；传 '全部' 遍历所有文件夹" }
            },
            required: ["date"]
        }
    },
    {
        name: "read_sent",
        description: "读取已发送文件夹里最新 1 封邮件全文，用于回信前确认自己上一封说了什么。",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "list_folders",
        description: "列出邮箱里所有文件夹名称。注意：move_mail 会自动查文件夹，不需要先调这个。此工具用于用户想了解当前有哪些文件夹时。",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "move_mail",
        description: "把某封邮件移动到指定文件夹。会自动匹配文件夹名（支持模糊），不需要提前查列表。移动到'已删除'等同于删除。",
        inputSchema: {
            type: "object",
            properties: {
                id: { type: "string", description: "邮件 id" },
                target_folder: { type: "string", description: "目标文件夹名称，支持模糊匹配" },
                source_folder: { type: "string", description: "邮件当前所在文件夹，默认 INBOX" }
            },
            required: ["id", "target_folder"]
        }
    }
];

// ---------- 工具实现 ----------
async function toolSendMail(args) {
    const transporter = nodemailer.createTransport({
        host: 'smtp.qq.com',
        port: 465,
        secure: true,
        auth: {
            user: process.env.QQ_EMAIL,
            pass: process.env.QQ_AUTH_CODE
        }
    });

    const mailOptions = {
        from: `"${args.sender_name || '你的小鸡'}" <${process.env.QQ_EMAIL}>`,
        to: args.to || process.env.TO_EMAIL,
        subject: args.subject || '来自小鸡的信',
        text: args.content || ''
    };

    if (args.attachment_content) {
        mailOptions.attachments = [{
            filename: args.attachment_name || '给你的小纸条.txt',
            content: args.attachment_content
        }];
    }

    const info = await transporter.sendMail(mailOptions);
    return `邮件发送成功！收件人：${mailOptions.to}${args.attachment_content ? '，含 1 个 txt 附件。' : '。'} messageId: ${info.messageId}`;
}

async function toolCheckMail() {
    const client = makeImapClient();
    let messages = [];
    await client.connect();
    try {
        const lock = await client.getMailboxLock('INBOX');
        try {
            const uids = await client.search({ unseen: true }, { uid: true });
            if (!uids || uids.length === 0) return "当前没有未读邮件。";
            for await (const message of client.fetch(uids, {
                envelope: true,
                source: true,
                uid: true
            }, { uid: true })) {
                messages.push(await parseMessage(message, true));
            }
            await client.messageFlagsAdd(uids, ['\\Seen'], { uid: true });
        } finally {
            lock.release();
        }
    } finally {
        await client.logout();
    }

    if (messages.length === 0) return "当前没有未读邮件。";
    messages.sort((a, b) => new Date(a.date) - new Date(b.date));
    return JSON.stringify({ count: messages.length, emails: messages }, null, 2);
}

async function toolGetMailDetail(args) {
    const client = makeImapClient();
    const folder = args.folder || 'INBOX';
    await client.connect();
    try {
        const lock = await client.getMailboxLock(folder);
        try {
            const uid = Number(args.id);
            let found = null;
            for await (const message of client.fetch([uid], {
                envelope: true,
                source: true,
                uid: true
            }, { uid: true })) {
                found = await parseMessage(message, true);
            }
            if (!found) return JSON.stringify({ error: "未找到该邮件，请确认 id 和 folder 是否正确。" });
            return JSON.stringify(found, null, 2);
        } finally {
            lock.release();
        }
    } finally {
        await client.logout();
    }
}

async function toolListMailsByDate(args) {
    const dateStr = args.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        throw new Error("date 格式必须是 YYYY-MM-DD");
    }
    const client = makeImapClient();
    await client.connect();
    try {
        let folders;
        if (args.folder && args.folder !== '全部') {
            folders = [args.folder];
        } else {
            folders = await getAllFolders(client);
        }

        let all = [];
        for (const folder of folders) {
            const items = await findMailsByDateInFolder(client, folder, dateStr);
            all = all.concat(items);
        }

        if (all.length === 0) {
            return `在 ${args.folder || '全部文件夹'} 中，${dateStr} 前后没有找到邮件。`;
        }
        all.sort((a, b) => new Date(a.date) - new Date(b.date));
        return JSON.stringify({
            date: dateStr,
            searched_folders: folders,
            count: all.length,
            emails: all
        }, null, 2);
    } finally {
        await client.logout();
    }
}

async function toolReadSent() {
    const client = makeImapClient();
    await client.connect();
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
        if (!folderPath) {
            return "找不到已发送文件夹，请先调 list_folders 确认名称。";
        }

        const lock = await client.getMailboxLock(folderPath);
        try {
            const uids = await client.search({ all: true }, { uid: true });
            if (!uids || uids.length === 0) return "已发送文件夹是空的。";
            const lastUid = uids[uids.length - 1];
            let found = null;
            for await (const message of client.fetch([lastUid], {
                envelope: true,
                source: true,
                uid: true
            }, { uid: true })) {
                found = await parseMessage(message, true);
            }
            if (!found) return "读取已发送最新邮件失败。";
            return JSON.stringify(found, null, 2);
        } finally {
            lock.release();
        }
    } finally {
        await client.logout();
    }
}

async function toolListFolders() {
    const client = makeImapClient();
    await client.connect();
    try {
        const folders = [];
        for await (const folder of client.list()) {
            folders.push({ path: folder.path, specialUse: folder.specialUse || null });
        }
        return JSON.stringify({ count: folders.length, folders }, null, 2);
    } finally {
        await client.logout();
    }
}

async function toolMoveMail(args) {
    const client = makeImapClient();
    const source = args.source_folder || 'INBOX';
    await client.connect();
    try {
        const allFolders = await getAllFolders(client);
        const resolved = resolveFolderName(args.target_folder, allFolders);
        if (!resolved) {
            return JSON.stringify({
                error: `找不到目标文件夹「${args.target_folder}」。当前可用文件夹：`,
                available_folders: allFolders
            });
        }

        const lock = await client.getMailboxLock(source);
        try {
            const uid = Number(args.id);
            await client.messageMove([uid], resolved, { uid: true });
            return `已把邮件 ${args.id} 从 ${source} 移动到 ${resolved}。`;
        } finally {
            lock.release();
        }
    } finally {
        await client.logout();
    }
}

// ---------- 主入口 ----------
exports.handler = async (event, context) => {
    // 1. 处理 CORS 预检
    if (event.httpMethod === 'OPTIONS') {
        return { 
            statusCode: 204, // 204 比 200 更符合浏览器预检预期
            headers: CORS_HEADERS,
            body: "" 
        };
    }

    // 2. 有些 MCP 客户端会发 GET 请求来探测 SSE，我们返回 200 空响应防止报错
    if (event.httpMethod === 'GET') {
        return { 
            statusCode: 200, 
            headers: CORS_HEADERS, 
            body: "" 
        };
    }

    let body;
    try {
        body = JSON.parse(event.body || '{}');
    } catch (e) {
        return {
            statusCode: 400,
            headers: CORS_HEADERS,
            body: JSON.stringify({ error: "无效的 JSON" })
        };
    }

    if (body.method === 'initialize') {
        return rpcOk(body.id, {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "Email MCP", version: "2.2.0" }
        });
    }

    if (body.method === 'tools/list') {
        return rpcOk(body.id, { tools: TOOLS });
    }

    if (body.method === 'tools/call') {
        const toolName = body.params?.name;
        const args = body.params?.arguments || {};

        try {
            let text;
            switch (toolName) {
                case 'send_mail':        text = await toolSendMail(args); break;
                case 'check_mail':       text = await toolCheckMail(); break;
                case 'get_mail_detail':  text = await toolGetMailDetail(args); break;
                case 'list_mails_by_date': text = await toolListMailsByDate(args); break;
                case 'read_sent':        text = await toolReadSent(); break;
                case 'list_folders':     text = await toolListFolders(); break;
                case 'move_mail':        text = await toolMoveMail(args); break;
                default:
                    return rpcText(body.id, `未知工具：${toolName}`, true);
            }
            return rpcText(body.id, text);
        } catch (err) {
            return rpcText(body.id, `工具执行失败：${err.message}`, true);
        }
    }

    return rpcOk(body.id, {});
};
