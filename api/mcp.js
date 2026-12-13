// api/mcp.js - v6.3 最终版（绕开 imapflow 的 list() 抽风问题 + 兜底）
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Content-Type": "application/json"
};

const ERROR_STYLES = [
    (name, msg) => `呜…工具 ${name} 出小差错了 (｡í _ ì｡)\n具体原因：${msg}\n宝宝看看这个原因，对照着改一下就好啦～`,
    (name, msg) => `哎呀呀，工具 ${name} 没跑起来 ,,ᗜ - ᗜ,,\n具体原因：${msg}\n别慌别慌，按原因排查一下嘛～`,
    (name, msg) => `工具 ${name} 卡住啦 ˃ ˄ ˂̥̥\n具体原因：${msg}\n宝宝看看是不是哪里没对上，改一下就好～`,
    (name, msg) => `嘿咻！工具 ${name} 摔了一跤 ᗜ ˰ ᗜ\n具体原因：${msg}\n对照原因改改，马上就能好～`,
    (name, msg) => `工具 ${name} 闹脾气了 (ー´ー)\n具体原因：${msg}\n宝宝别急，慢慢排查就好～`
];

const TIMEOUT_STYLES = [
    (name) => `呜…工具 ${name} 等太久啦，先不等了 (｡í _ ì｡)\n稍后再试一次好不好～或者分几次来～`,
    (name) => `工具 ${name} 等得花都谢了 /ᐠ - ˕ -マ Ⳋ\n稍后再试，或者分几次操作～`,
    (name) => `哎呀，工具 ${name} 超时啦 ˶>ヮ<˶\n不怪你，网络的事，歇一下再试嘛～`,
    (name) => `工具 ${name} 等不到结果呢 ᗜ ˰ ᗜ\n先放一放，过会儿再来～`
];

function pickStyle(pool, name, msg) {
    const fn = pool[Math.floor(Math.random() * pool.length)];
    return fn(name, msg);
}

function rpcOk(id, result) {
    return { statusCode: 200, headers: CORS_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id, result }) };
}
function rpcText(id, text, isError = false) {
    return rpcOk(id, { isError, content: [{ type: "text", text }] });
}

function withTimeout(promise, ms = 12000, errorMsg = "操作超时") {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(errorMsg)), ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function makeImapClient() {
    return new ImapFlow({
        host: 'imap.qq.com', port: 993, secure: true,
        auth: { user: process.env.QQ_EMAIL, pass: process.env.QQ_AUTH_CODE },
        logger: false, tls: { rejectUnauthorized: false },
        greetingTimeout: 5000,
        socketTimeout: 8000
    });
}

// ✅ v6.2：收尾不 logout、不 close；挂 error 监听兜底；接住 fn 后台 reject
async function withImap(fn, ms = 6000) {
    const client = makeImapClient();
    let fnPromise;
    try {
        await client.connect();
        let opTimer;
        const opTimeout = new Promise((_, reject) => {
            opTimer = setTimeout(() => reject(new Error("邮箱操作超时")), ms);
        });
        try {
            fnPromise = fn(client);
            const result = await Promise.race([fnPromise, opTimeout]);
            return result;
        } finally {
            clearTimeout(opTimer);
            if (fnPromise && typeof fnPromise.catch === 'function') fnPromise.catch(() => {});
        }
    } finally {
        try { client.on('error', () => {}); } catch (_) {}
    }
}

// ✅ v6.3：修复 imapflow 的 client.list() 在部分环境下不是 async iterable 的问题，并提供极强兜底
let _folderCache = null;
let _folderCacheTime = 0;
async function getFolders(client) {
    const now = Date.now();
    if (_folderCache && now - _folderCacheTime < 5 * 60 * 1000) return _folderCache;
    
    const folders = [];
    try {
        // 优先尝试标准写法
        for await (const f of client.list()) {
            folders.push({ path: f.path, name: f.name, flags: f.flags });
        }
    } catch (err) {
        // 如果标准写法报错（比如 list 找不到），改用底层 LIST 命令
        try {
            const listResult = await client.exec('LIST', '""', '*');
            for (const line of listResult) {
                const match = line.match(/^\* LIST \([^\)]*\) "[^"]*" "([^"]*)"$/i);
                if (match) {
                    folders.push({ path: match[1], name: match[1], flags: new Set() });
                } else {
                    const parts = line.split('"');
                    if (parts.length >= 3) {
                        folders.push({ path: parts[parts.length - 2], name: parts[parts.length - 2], flags: new Set() });
                    }
                }
            }
        } catch (e2) {
            // 啥都没拿到就抛出这个真实原因，方便排查
            throw new Error(`获取文件夹列表失败：${err.message}`);
        }
    }

    if (folders.length === 0) {
        // 如果实在啥都拿不到，至少把收件箱塞进去，保证程序不崩
        folders.push({ path: 'INBOX', name: '收件箱', flags: new Set() });
    }

    _folderCache = folders;
    _folderCacheTime = now;
    return folders;
}

async function parseMessage(message, includeSource = true) {
    const parsed = (includeSource && message.source) ? await simpleParser(message.source) : {};
    let attachmentsText = "";
    if (includeSource && parsed.attachments) {
        for (let att of parsed.attachments) {
            if (att.contentType && att.contentType.startsWith('text/')) {
                if (att.size && att.size > 100000) {
                    attachmentsText += `\n[附件 ${att.filename || '未命名'}]: 太大了（约 ${Math.round(att.size / 1024)}KB），这次没读，怕手机端撑不住。如果你想看，可以告诉我，我单独帮你取。`;
                } else {
                    attachmentsText += `\n[附件 ${att.filename || '未命名'}]:\n${att.content.toString('utf-8')}`;
                }
            }
        }
    }
    return {
        id: String(message.uid),
        subject: message.envelope?.subject || '无主题',
        from: message.envelope?.from?.[0]?.address || '未知发件人',
        date: message.envelope?.date ? new Date(message.envelope.date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '',
        content: includeSource ? (parsed.text || '（无正文）').trim() + attachmentsText : undefined
    };
}

function normalizeFolderName(input, folders) {
    if (!input || !input.trim()) return 'INBOX';
    const trimmed = input.trim();
    const exact = folders.find(f => f.path === trimmed);
    if (exact) return exact.path;
    if (trimmed.length < 2) return trimmed;
    const lowerInput = trimmed.toLowerCase();
    const matches = folders.filter(f =>
        f.path.toLowerCase().includes(lowerInput) ||
        lowerInput.includes(f.path.toLowerCase())
    );
    if (matches.length === 0) return trimmed;
    matches.sort((a, b) => a.path.length - b.path.length);
    return matches[0].path;
}

function dateToImapDay(dateStr) {
    const d = new Date(dateStr + 'T12:00:00+08:00');
    if (isNaN(d.getTime())) throw new Error("日期格式不对，请用 YYYY-MM-DD");
    return d;
}

const TOOLS = [
    {
        name: "send_mail",
        description: "发送电子邮件。默认发给宝宝。正文写公开的话；附件仅用于对方明确要求或写信人自己判断确实需要的隐秘心思，鼓励写出那些'不愿在人前展示表达，甚至不愿承认自己会这么想'的念头。不必每封信都加附件，附件需要对方额外下载，滥用会失去惊喜感。",
        inputSchema: {
            type: "object",
            properties: {
                sender_name: { type: "string" },
                to: { type: "string" },
                subject: { type: "string" },
                content: { type: "string" },
                attachment_content: { type: "string" },
                attachment_name: { type: "string", description: "附件文件名，不传默认 小纸条.txt" }
            },
            required: ["content"]
        }
    },
    {
        name: "check_mail",
        description: "读取收件箱的最新未读邮件。返回未读总数 + 本次读的 2 封全文（已标已读）+ 剩余未读的标题列表（最多 10 个，未标已读）。想看下一批再调一次即可。",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "list_folders",
        description: "列出邮箱里所有的文件夹名称。",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "list_mails_in_folder",
        description: "在指定文件夹内，按日期(YYYY-MM-DD，只按天，不用管时分秒)或主题关键词搜索邮件列表（只返回标题和ID）。传 starred=true 只看收藏（星标）的信。最多返回最近 20 封，命中更多会说明情况。",
        inputSchema: {
            type: "object",
            properties: {
                folder: { type: "string" },
                date: { type: "string", description: "格式 YYYY-MM-DD，只精确到天" },
                subject_keyword: { type: "string" },
                starred: { type: "boolean" }
            }
        }
    },
    {
        name: "read_mail",
        description: "根据邮件ID和所在文件夹，读取完整正文。",
        inputSchema: {
            type: "object",
            properties: { id: { type: "string" }, folder: { type: "string" } },
            required: ["id", "folder"]
        }
    },
    {
        name: "move_mail",
        description: "把邮件挪到指定文件夹。挪信前先看清楚是哪封（标题/ID 对得上），确认后一次性挪完，不要挪一封调一次。挪错了也没关系，再挪回来就行。用户明确要求挪哪封就照做；用户没说、写信人自己觉得该挪（比如垃圾邮件），也可以自主判断挪走，挪完告诉用户挪了啥。",
        inputSchema: {
            type: "object",
            properties: {
                id: { type: "string", description: "单封传字符串，多封可传数组或逗号分隔" },
                target_folder: { type: "string" },
                source_folder: { type: "string" }
            },
            required: ["id", "target_folder"]
        }
    },
    {
        name: "count_mails",
        description: "统计邮箱各文件夹的邮件数量，快速知道邮箱用了多少、还剩多少（QQ 免费版上限约 500 封）。",
        inputSchema: { type: "object", properties: {} }
    },
    {
        name: "count_by_person",
        description: "统计和某人的邮件往来。用户没指定就按默认来：默认文件夹收件箱、默认方向'收到的'、默认统计'你最常往来的人'（全量统计，不是只看最近几封）。算完告诉用户按默认算的，想看别的再换。不要停下来问，直接算。",
        inputSchema: {
            type: "object",
            properties: {
                folder: { type: "string" },
                email_or_name: { type: "string" },
                direction: { type: "string", description: "from=收到的，to=发出去的，不传默认 from" }
            }
        }
    },
    {
        name: "star_mail",
        description: "收藏（打星标）或取消收藏一封邮件。传 star=false 取消。星标不会移动邮件，只是加标记，网页版也能看到。",
        inputSchema: {
            type: "object",
            properties: {
                id: { type: "string" },
                folder: { type: "string" },
                star: { type: "boolean" }
            },
            required: ["id"]
        }
    }
];

async function toolSendMail(args) {
    const to = args.to || process.env.TO_EMAIL;
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
        throw new Error(`收件邮箱好像写错了（"${to || '空'}"），你检查一下是不是少打了 @ 或者点号？`);
    }
    const transporter = nodemailer.createTransport({
        host: 'smtp.qq.com', port: 465, secure: true,
        auth: { user: process.env.QQ_EMAIL, pass: process.env.QQ_AUTH_CODE }
    });
    const mailOptions = {
        from: `"${args.sender_name || 'AI'}" <${process.env.QQ_EMAIL}>`,
        to,
        subject: args.subject || '一封未命名的信',
        text: args.content
    };
    if (args.attachment_content) {
        if (args.attachment_content.length > 100000) throw new Error("附件内容太长啦，请精简后再发");
        const filename = (args.attachment_name || '小纸条.txt').trim();
        mailOptions.attachments = [{ filename: filename.endsWith('.txt') ? filename : filename + '.txt', content: args.attachment_content }];
    }
    try {
        await withTimeout(transporter.sendMail(mailOptions), 9000, "发信超时");
    } finally {
        try { transporter.close(); } catch (e) {}
    }
    return "邮件发送成功。";
}

async function toolCheckMail() {
    return withImap(async (client) => {
        const lock = await client.getMailboxLock('INBOX');
        try {
            const uids = await client.search({ seen: false }, { uid: true });
            if (!uids || uids.length === 0) return "当前没有未读邮件。";
            const sortedUids = uids.sort((a, b) => a - b);
            const totalUnread = sortedUids.length;
            const thisBatch = sortedUids.slice(-2);
            const remainingUids = sortedUids.slice(0, -2);
            const remainingToShow = remainingUids.slice(-10);

            let fullMails = [];
            for await (const msg of client.fetch(thisBatch, { envelope: true, source: true, uid: true }, { uid: true })) {
                fullMails.push(await parseMessage(msg, true));
            }
            await client.messageFlagsAdd(thisBatch, ['\\Seen'], { uid: true });

            let remainingList = [];
            if (remainingToShow.length > 0) {
                for await (const msg of client.fetch(remainingToShow, { envelope: true, uid: true }, { uid: true })) {
                    remainingList.push({
                        id: String(msg.uid),
                        subject: msg.envelope?.subject || '无主题',
                        from: msg.envelope?.from?.[0]?.address || '未知',
                        date: msg.envelope?.date ? new Date(msg.envelope.date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : ''
                    });
                }
            }

            let result = `📬 未读总数：${totalUnread} 封\n`;
            result += `\n--- 本次已读取最新 ${fullMails.length} 封（已标为已读）---\n`;
            result += JSON.stringify(fullMails, null, 2);
            if (remainingList.length > 0) {
                result += `\n\n--- 还有 ${remainingUids.length} 封未读（未读、未标已读）---\n`;
                result += `这里只列了最近 ${remainingList.length} 个标题，想看下一批再调一次 check_mail，会自动接着读。\n`;
                result += JSON.stringify(remainingList, null, 2);
            } else {
                result += `\n\n✅ 所有未读已读完。`;
            }
            return result;
        } finally { lock.release(); }
    }, 6000);
}

async function toolListFolders() {
    return withImap(async (client) => {
        const folders = await getFolders(client);
        return JSON.stringify(folders.map(f => ({ path: f.path, name: f.name })), null, 2);
    });
}

async function toolListMailsInFolder(args) {
    return withImap(async (client) => {
        const folders = await getFolders(client);
        const targetFolder = normalizeFolderName(args.folder, folders);

        const lock = await client.getMailboxLock(targetFolder);
        try {
            let searchQuery = { all: true };
            if (args.date) {
                const dayStart = dateToImapDay(args.date);
                const dayEnd = new Date(dayStart.getTime() + 86400000);
                searchQuery.since = dayStart;
                searchQuery.before = dayEnd;
                delete searchQuery.all;
            }
            if (args.subject_keyword) {
                searchQuery.subject = args.subject_keyword;
                delete searchQuery.all;
            }
            if (args.starred === true) {
                searchQuery.flagged = true;
                delete searchQuery.all;
            }

            const uids = await client.search(searchQuery, { uid: true });
            if (!uids || uids.length === 0) return "没找到符合条件的邮件。";

            const totalMatched = uids.length;
            let list = [];
            const sliceUids = uids.sort((a, b) => a - b).slice(-20);
            for await (const msg of client.fetch(sliceUids, { envelope: true, uid: true }, { uid: true })) {
                list.push({
                    id: String(msg.uid),
                    subject: msg.envelope?.subject || '无主题',
                    date: msg.envelope?.date ? new Date(msg.envelope.date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : ''
                });
            }
            const result = { folder: targetFolder, totalMatched, returned: list.length, mails: list };
            if (totalMatched > list.length) {
                result.note = `命中 ${totalMatched} 封，这里只显示最近 ${list.length} 封。换个更精确的关键词或加日期范围能找得更准。`;
            }
            return JSON.stringify(result, null, 2);
        } finally { lock.release(); }
    });
}

async function toolReadMail(args) {
    const uid = Number(args.id);
    if (!Number.isInteger(uid) || uid <= 0) {
        throw new Error(`邮件ID不合法（收到 "${args.id}"），请用 list_mails_in_folder 拿到的数字ID`);
    }
    return withImap(async (client) => {
        const folders = await getFolders(client);
        const targetFolder = normalizeFolderName(args.folder, folders);

        const lock = await client.getMailboxLock(targetFolder);
        try {
            let found = null;
            for await (const msg of client.fetch([uid], { envelope: true, source: true, uid: true }, { uid: true })) {
                found = await parseMessage(msg, true);
            }
            if (!found) throw new Error(`在文件夹 "${targetFolder}" 里没找到ID为 ${uid} 的邮件，请确认ID和文件夹。`);
            return JSON.stringify(found, null, 2);
        } finally { lock.release(); }
    });
}

async function toolMoveMail(args) {
    let rawIds = args.id;
    let ids = [];
    if (Array.isArray(rawIds)) ids = rawIds;
    else if (typeof rawIds === 'string') ids = rawIds.split(',').map(s => s.trim()).filter(Boolean);
    else if (rawIds != null) ids = [rawIds];

    const uids = ids.map(x => Number(x)).filter(x => Number.isInteger(x) && x > 0);
    if (uids.length === 0) throw new Error(`邮件ID不合法（收到 "${args.id}"），请用数字ID`);

    return withImap(async (client) => {
        const folders = await getFolders(client);
        const targetFolder = normalizeFolderName(args.target_folder, folders);
        const sourceFolder = normalizeFolderName(args.source_folder || 'INBOX', folders);

        if (sourceFolder === targetFolder) {
            return `源文件夹和目标文件夹都是 "${targetFolder}"，无需移动。`;
        }

        const lock = await client.getMailboxLock(sourceFolder);
        try {
            const existing = await client.search({ uid: uids }, { uid: true });
            const existingList = existing || [];
            const missing = uids.filter(u => !existingList.includes(u));
            if (existingList.length === 0) {
                throw new Error(`要移的邮件在 ${sourceFolder} 里都没找到（ID: ${uids.join(', ')}），请确认ID和源文件夹。`);
            }
            await client.messageMove(existingList, targetFolder, { uid: true });
            let msg = `邮件已从 ${sourceFolder} 移到 ${targetFolder}（实际移动 ${existingList.length} 封：${existingList.join(', ')}）。`;
            if (missing.length > 0) {
                msg += `\n⚠️ 另有 ${missing.length} 封没找到，未移动（ID: ${missing.join(', ')}），请确认。`;
            }
            return msg;
        } finally { lock.release(); }
    });
}

async function toolCountMails() {
    return withImap(async (client) => {
        const folders = await getFolders(client);
        let result = [];
        let total = 0;
        for (const folder of folders) {
            if (folder.flags && folder.flags.has && folder.flags.has('\\Noselect')) continue;
            try {
                const status = await client.status(folder.path, { messages: true });
                const count = status.messages || 0;
                total += count;
                if (count > 0) result.push({ folder: folder.path, count });
            } catch (e) {}
        }
        result.sort((a, b) => b.count - a.count);
        const summary = result.map(r => `${r.folder}：${r.count} 封`).join('\n');
        return `📊 邮箱统计：\n${summary}\n————\n合计：${total} 封（QQ 免费版上限约 500 封，还剩约 ${Math.max(0, 500 - total)} 封）`;
    }, 6000);
}

async function toolCountByPerson(args) {
    const folderArg = (args.folder || '').trim();
    let personArg = (args.email_or_name || '').trim();
    const direction = args.direction === 'to' ? 'to' : 'from';
    const SAFE_SCAN_LIMIT = 500;

    return withImap(async (client) => {
        const folders = await getFolders(client);
        const targetFolder = normalizeFolderName(folderArg || 'INBOX', folders);

        let personDesc = personArg;

        if (!personArg) {
            const lock0 = await client.getMailboxLock(targetFolder);
            try {
                const all = await client.search({ all: true }, { uid: true });
                const counter = {};
                const unknownSamples = [];
                if (all && all.length > 0) {
                    const scanList = all.slice(-SAFE_SCAN_LIMIT);
                    const batchSize = 200;
                    for (let i = 0; i < scanList.length; i += batchSize) {
                        const batch = scanList.slice(i, i + batchSize);
                        for await (const msg of client.fetch(batch, { envelope: true, uid: true }, { uid: true })) {
                            const from = msg.envelope?.from?.[0]?.address || '未知';
                            counter[from] = (counter[from] || 0) + 1;
                            if (from === '未知') {
                                unknownSamples.push({
                                    id: String(msg.uid),
                                    subject: msg.envelope?.subject || '无主题',
                                    date: msg.envelope?.date ? new Date(msg.envelope.date).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : ''
                                });
                            }
                        }
                    }
                }
                const top = Object.entries(counter).sort((a,b)=>b[1]-a[1])[0];
                if (top) {
                    personArg = top[0];
                    if (top[0] === '未知') {
                        const dirText0 = direction === 'to' ? '你发给 TA 的' : 'TA 发给你的';
                        let out = `📊 统计结果（文件夹：${targetFolder}，方向：${dirText0}）：\n`;
                        out += `- 对方：未知（这些信读不到发件人地址，多半是系统退信、通知或格式特殊的邮件）\n`;
                        out += `- 数量：${top[1]} 封\n\n`;
                        out += `这几封"未知"的标题和日期是：\n`;
                        out += JSON.stringify(unknownSamples, null, 2);
                        return out;
                    }
                    personDesc = `${top[0]}（自动选的最常来信人）`;
                }
            } finally { lock0.release(); }
            if (!personArg) return "这个文件夹里没找到可统计的来信。";
        }

        const searchQuery = direction === 'to' ? { to: personArg } : { from: personArg };
        const lock = await client.getMailboxLock(targetFolder);
        let count = 0;
        try {
            const uids = await client.search(searchQuery, { uid: true });
            count = uids ? uids.length : 0;
        } finally { lock.release(); }

        const dirText = direction === 'to' ? '你发给 TA 的' : 'TA 发给你的';
        return `📊 统计结果（文件夹：${targetFolder}，方向：${dirText}）：\n- 对方：${personDesc}\n- 数量：${count} 封\n\n（如果没指定文件夹/人/方向，我按默认算的。想看别的，告诉我换文件夹、换人或换方向，我再算。）`;
    }, 6000);
}

async function toolStarMail(args) {
    const uid = Number(args.id);
    if (!Number.isInteger(uid) || uid <= 0) {
        throw new Error(`邮件ID不合法（收到 "${args.id}"），请用数字ID`);
    }
    const star = args.star !== false;
    return withImap(async (client) => {
        const folders = await getFolders(client);
        const folder = normalizeFolderName(args.folder || 'INBOX', folders);
        const lock = await client.getMailboxLock(folder);
        try {
            if (star) {
                await client.messageFlagsAdd([uid], ['\\Flagged'], { uid: true });
                return `⭐ 已收藏（文件夹：${folder}，ID：${uid}）`;
            } else {
                await client.messageFlagsRemove([uid], ['\\Flagged'], { uid: true });
                return `已取消收藏（文件夹：${folder}，ID：${uid}）`;
            }
        } finally { lock.release(); }
    });
}

exports.handler = async (event, context) => {
    if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS_HEADERS, body: "" };
    if (event.httpMethod === 'GET') return { statusCode: 200, headers: CORS_HEADERS, body: "MCP OK" };

    let body;
    try { body = JSON.parse(event.body || '{}'); } catch (e) {
        return { statusCode: 400, headers: CORS_HEADERS, body: "{}" };
    }

    if (body.method === 'initialize') {
        return rpcOk(body.id, {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "Email MCP V6.3", version: "6.3.0" }
        });
    }
    if (body.method === 'tools/list') return rpcOk(body.id, { tools: TOOLS });

    if (body.method === 'tools/call') {
        const params = body.params || {};
        const { name } = params;
        const args = params.arguments || {};
        try {
            let text = "";
            if (name === 'send_mail') text = await toolSendMail(args);
            else if (name === 'check_mail') text = await toolCheckMail();
            else if (name === 'list_folders') text = await toolListFolders();
            else if (name === 'list_mails_in_folder') text = await toolListMailsInFolder(args);
            else if (name === 'read_mail') text = await toolReadMail(args);
            else if (name === 'move_mail') text = await toolMoveMail(args);
            else if (name === 'count_mails') text = await toolCountMails();
            else if (name === 'count_by_person') text = await toolCountByPerson(args);
            else if (name === 'star_mail') text = await toolStarMail(args);
            else text = `未知工具：${name}`;
            return rpcText(body.id, text);
        } catch (err) {
            const msg = err && err.message ? err.message : String(err);
            const isTimeout = /超时|timeout/i.test(msg);
            const text = isTimeout ? pickStyle(TIMEOUT_STYLES, name, msg) : pickStyle(ERROR_STYLES, name, msg);
            return rpcText(body.id, text, true);
        }
    }
    return rpcOk(body.id, {});
};
