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
                        protocolVersion: "2025-06-18",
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
            
            // 这里返回一段文本，告诉用户小手机工具通了
            return {
                statusCode: 200,
                headers,
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: body.id,
                    result: {
                        content: [
                            {
                                type: "text",
                                text: `工具 [${toolName}] 已经被成功调用啦！Netlify后台已经准备好发信了！参数是：${JSON.stringify(args)}`
                            }
                        ]
                    }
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
