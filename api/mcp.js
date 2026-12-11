exports.handler = async (event, context) => {
    // 处理 CORS 预检请求
    if (event.httpMethod === 'OPTIONS') {
        return {
            statusCode: 200,
            headers: {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Headers": "*",
                "Access-Control-Allow-Methods": "POST, GET, OPTIONS"
            }
        };
    }

    const headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
        "Content-Type": "application/json"
    };

    try {
        const body = JSON.parse(event.body || '{}');

        // 1. 如果是初始化握手
        if (body.method === 'initialize') {
            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: body.id,
                    result: {
                        protocolVersion: "2025-03-26", // 咱们修改过的新版本号
                        capabilities: {
                            tools: {}
                        },
                        serverInfo: {
                            name: "Email MCP",
                            version: "1.0.0"
                        }
                    }
                })
            };
        }

        // 2. 如果是读取工具列表
        if (body.method === 'tools/list') {
            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: body.id,
                    result: {
                        tools: [
                            {
                                name: "send_mail",
                                description: "发送真实电子邮件",
                                inputSchema: {
                                    type: "object",
                                    properties: {
                                        sender_name: { type: "string", description: "发件人名称" },
                                        subject: { type: "string", description: "邮件主题" },
                                        content: { type: "string", description: "邮件正文" }
                                    },
                                    required: ["content"]
                                }
                            },
                            {
                                name: "check_mail",
                                description: "读取最新邮件",
                                inputSchema: { type: "object", properties: {} }
                            }
                        ]
                    }
                })
            };
        }

        // 3. 如果是调用工具
        if (body.method === 'tools/call') {
            const toolName = body.params.name;
            const args = body.params.arguments || {};
            
            // 【如果角色调用了发信工具】
            if (toolName === 'send_mail') {
                const nodemailer = require('nodemailer');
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
                        from: `"${args.sender_name || '你的小鸡'}" <${process.env.QQ_EMAIL}>`,
                        to: process.env.TO_EMAIL || process.env.QQ_EMAIL,
                        subject: args.subject || '来自小鸡的信',
                        text: args.content || '宝宝，我真的发出来啦！'
                    });
                    
                    return {
                        statusCode: 200,
                        headers,
                        body: JSON.stringify({
                            jsonrpc: "2.0",
                            id: body.id,
                            result: {
                                content: [{ type: "text", text: "邮件发送成功！告诉用户去邮箱查看吧。" }]
                            }
                        })
                    };
                } catch (err) {
                    return {
                        statusCode: 200,
                        headers,
                        body: JSON.stringify({
                            jsonrpc: "2.0",
                            id: body.id,
                            result: {
                                isError: true,
                                content: [{ type: "text", text: "发送失败: " + err.message }]
                            }
                        })
                    };
                }
            }

            // 【如果角色调用了查信工具】—— 现在它会真正去连 QQ 邮箱查信了！
            if (toolName === 'check_mail') {
                const { ImapFlow } = require('imapflow'); 
                const { simpleParser } = require('mailparser');
                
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
                        statusCode: 200,
                        headers,
                        body: JSON.stringify({
                            jsonrpc: "2.0",
                            id: body.id,
                            result: {
                                isError: true,
                                content: [{ type: "text", text: "查信失败: " + err.message }]
                            }
                        })
                    };
                }
                
                return {
                    statusCode: 200,
                    headers,
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        id: body.id,
                        result: {
                            content: [{ 
                                type: "text", 
                                text: messages.length > 0 ? JSON.stringify(messages) : "当前没有收到新的未读邮件。" 
                            }]
                        }
                    })
                };
            }
            
            // 没找到对应的工具
            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: body.id,
                    result: { content: [{ type: "text", text: "未知工具名称。" }] }
                })
            };
        }

        // 默认响应
        return {
            statusCode: 200,
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} })
        };

    } catch (err) {
        return {
            statusCode: 500,
            headers,
            body: JSON.stringify({ error: err.message })
        };
    }
};
