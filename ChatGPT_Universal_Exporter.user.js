// ==UserScript==
// @name         ChatGPT Universal Exporter (Markdown Support)
// @version      2.0.0
// @description  筛选和导出 ChatGPT 对话、生成文件与上传附件，支持离线阅读、旧备份修复、目录续传和 AgentV2。
// @author       huhu
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js
// @grant        none
// @license      MIT
// @source       https://greasyfork.org/scripts/538495-chatgpt-universal-exporter
// @namespace    https://github.com/huhusmang/ChatGPT-Exporter
// @homepageURL  https://greasyfork.org/zh-CN/scripts/556233-chatgpt-universal-exporter-markdown-support
// @downloadURL    none
// @updateURL    none
// ==/UserScript==

(function () {
    'use strict';

    // --- 配置与全局变量 ---
    const BASE_DELAY = 600;
    const JITTER = 400;
    const PAGE_LIMIT = 100;
    const PROJECT_SIDEBAR_PREVIEW = 5;
    const PROJECT_SIDEBAR_LIMIT = 50;
    let accessToken = null;
    let capturedWorkspaceIds = new Set(); // 使用Set存储网络拦截到的ID，确保唯一性

    // --- 核心：网络拦截与信息捕获 ---
    function readHeader(headers, name) {
        if (!headers) return null;
        if (typeof headers.get === 'function') return headers.get(name);
        const lowerName = name.toLowerCase();
        if (Array.isArray(headers)) {
            const pair = headers.find(([key]) => String(key).toLowerCase() === lowerName);
            return pair ? pair[1] : null;
        }
        const key = Object.keys(headers).find(k => k.toLowerCase() === lowerName);
        return key ? headers[key] : null;
    }

    (function interceptNetwork() {
        const rawFetch = window.fetch;
        window.fetch = function (resource, options) {
            try {
                const url = new URL(resource?.url || resource, location.href);
                if (url.origin !== location.origin || !url.pathname.startsWith('/backend-api/')) return rawFetch.apply(this, arguments);
                const isRequest = typeof Request !== 'undefined' && resource instanceof Request;
                const headers = options?.headers || (isRequest ? resource.headers : null);
                tryCaptureToken(readHeader(headers, 'Authorization'));
                const id = readHeader(headers, 'ChatGPT-Account-Id');
                if (id && !capturedWorkspaceIds.has(id)) {
                    capturedWorkspaceIds.add(id);
                }
            } catch (_) {}
            return rawFetch.apply(this, arguments);
        };
    })();

    function tryCaptureToken(value) {
        if (typeof value !== 'string' || !value.startsWith('Bearer ')) return;
        const token = value.slice(7);
        // 未登录时页面会发送占位符 "dummy"，不能当作真实 Token
        if (token && token.toLowerCase() !== 'dummy') {
            accessToken = token;
        }
    }

    const ACCESS_TOKEN_HINT = '无法获取 Access Token。请刷新页面或打开任意一个对话后再试。';

    async function ensureAccessToken({ forceRefresh = false } = {}) {
        if (accessToken && !forceRefresh) return accessToken;
        try {
            const session = await (await fetch('/api/auth/session?unstable_client=true')).json();
            if (session?.accessToken) {
                accessToken = session.accessToken;
                return accessToken;
            }
        } catch (_) {}
        return null;
    }
    // --- 辅助函数 ---
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const jitter = () => BASE_DELAY + Math.random() * JITTER;
    const sanitizeFilename = (name) => String(name).replace(/[\x00-\x1f]/g, '-').replace(/[\/\\?%*:|"<>]/g, '-').trim();
    const normalizeEpochSeconds = (value) => {
        if (!value) return 0;
        if (typeof value === 'number' && Number.isFinite(value)) {
            return value > 1e12 ? Math.floor(value / 1000) : value;
        }
        if (typeof value === 'string') {
            const parsed = Date.parse(value);
            if (!Number.isNaN(parsed)) {
                return Math.floor(parsed / 1000);
            }
        }
        return 0;
    };
    const parseDateInputToEpoch = (value, isEnd = false) => {
        if (!value) return null;
        const parts = value.split('-').map(Number);
        if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
        const [year, month, day] = parts;
        const date = isEnd
            ? new Date(year, month - 1, day, 23, 59, 59, 999)
            : new Date(year, month - 1, day, 0, 0, 0, 0);
        const epochMs = date.getTime();
        return Number.isNaN(epochMs) ? null : Math.floor(epochMs / 1000);
    };

    /**
     * [新增] 从Cookie中获取 oai-device-id
     * @returns {string|null} - 返回设备ID或null
     */
    function getOaiDeviceId() {
        const cookieString = document.cookie;
        const match = cookieString.match(/oai-did=([^;]+)/);
        return match ? match[1] : null;
    }

    const utf8 = new TextEncoder();
    const lengthOf = text => Array.from(text || '').length;
    const toBytes = value => typeof value === 'string' ? utf8.encode(value) : value;
    async function hash(value) {
        const bytes = await crypto.subtle.digest('SHA-256', toBytes(value));
        return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
    }

    function safePart(value, width = 64) {
        let name = Array.from(sanitizeFilename(value || '无标题')).slice(0, width).join('').replace(/[. ]+$/, '');
        if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = '_' + name;
        return name || '无标题';
    }

    function assertBody(body, expected) {
        const id = body?.conversation_id || body?.id;
        if (typeof id !== 'string' || !id || !/^[a-zA-Z0-9_-]{1,170}$/.test(id) || (expected && expected !== id) ||
            (body.title != null && typeof body.title !== 'string') || Array.isArray(body.mapping) ||
            !body.mapping || typeof body.mapping !== 'object' || !Object.keys(body.mapping).length) {
            throw new Error('缺少正文节点或对话 ID 不匹配');
        }
        return body;
    }

    // Links can contain balanced parentheses and escaped delimiters. Keep the original token as the key.
    function sandboxLinks(text) {
        const found = [];
        const start = /\]\((<?sandbox:)/ig;
        let match;
        while ((match = start.exec(text))) {
            const bracketed = match[1].startsWith('<');
            const from = match.index + 2 + Number(bracketed);
            let end = from, depth = 0;
            for (; end < text.length; end++) {
                const ch = text[end];
                if (ch === '\n' || ch === '\r') break;
                if (ch === '\\') { end++; continue; }
                if (bracketed) {
                    if (ch === '>' && text[end + 1] === ')') break;
                } else if (ch === '(') depth++;
                else if (ch === ')' && depth-- === 0) break;
            }
            if (bracketed ? text[end] !== '>' : text[end] !== ')') continue;
            const raw = text.slice(from, end);
            found.push({ from: match.index + 2, end: end + Number(bracketed), path: raw.replace(/\\([()])/g, '$1') });
            start.lastIndex = end + 1;
        }
        return found;
    }

    const EXPORTER_VERSION = '2.0.0';
    const EXPORT_BUTTON_LABEL = `导出对话 v${EXPORTER_VERSION}`;
    const MIME_EXTENSIONS = {
        'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
        'application/pdf': '.pdf', 'application/zip': '.zip', 'application/json': '.json',
        'text/plain': '.txt', 'text/csv': '.csv',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx'
    };

    function safeAttachmentName(value) {
        let name = String(value || 'attachment');
        try { name = decodeURIComponent(name); } catch (_) {}
        name = name.split(/[\\/]/).pop() || 'attachment';
        return name
            .replace(/[\u0000-\u001f\u007f]/g, '')
            .replace(/[\\/:*?"<>|]/g, '-')
            .replace(/^[. ]+|[. ]+$/g, '')
            .slice(0, 180) || 'attachment';
    }

    function addMimeExtension(filename, mimeType) {
        if (/\.[a-z0-9]{1,10}$/i.test(filename)) return filename;
        const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
        return filename + (MIME_EXTENSIONS[mime] || '');
    }

    function extractFileId(pointer) {
        if (typeof pointer !== 'string') return null;
        const match = pointer.match(/file[-_][a-z0-9]+/i);
        return match ? match[0] : null;
    }

    function getActiveConversationNodes(convData) {
        const mapping = convData?.mapping;
        if (!mapping || typeof mapping !== 'object') return [];

        const entries = Object.entries(mapping);
        if (entries.length === 0) return [];

        let currentNodeId = convData?.current_node;
        if (!currentNodeId || !mapping[currentNodeId]) {
            const leaves = entries
                .filter(([, node]) => !Array.isArray(node?.children) || node.children.length === 0)
                .sort(([, a], [, b]) => {
                    const aTime = Number(a?.message?.create_time) || 0;
                    const bTime = Number(b?.message?.create_time) || 0;
                    return bTime - aTime;
                });
            currentNodeId = leaves[0]?.[0] || entries[entries.length - 1][0];
            console.warn('Conversation current_node is unavailable; exporting the latest leaf path instead.');
        }

        const path = [];
        const visited = new Set();
        while (currentNodeId && !visited.has(currentNodeId)) {
            visited.add(currentNodeId);
            const node = mapping[currentNodeId];
            if (!node) break;
            path.push(node);
            currentNodeId = node.parent || null;
        }
        return path.reverse();
    }

    function collectVisibleAttachments(convData, legacy = false) {
        const references = new Map();
        const add = (reference) => {
            const key = reference.kind === 'sandbox'
                ? `sandbox:${reference.messageId}:${reference.sandboxPath}`
                : `file:${reference.fileId}`;
            if (!references.has(key)) references.set(key, reference);
        };

        getActiveConversationNodes(convData).forEach(node => {
            const message = node?.message;
            if (!message) return;
            const role = message.author?.role;
            if (role !== 'user' && role !== 'assistant' && role !== 'tool') return;
            if (message.metadata?.is_visually_hidden_from_conversation) return;

            if (role === 'user') {
                (message.metadata?.attachments || []).forEach(attachment => {
                    const fileId = attachment?.id || attachment?.file_id;
                    if (!fileId) return;
                    add({
                        kind: 'file', fileId, messageId: message.id,
                        ownerRole: role,
                        name: attachment.name || fileId,
                        mimeType: attachment.mime_type || '',
                        isImage: /^image\//i.test(attachment.mime_type || '')
                    });
                });
            }

            (message.content?.parts || []).forEach(part => {
                if (part && typeof part === 'object' && part.asset_pointer && /image|canvas|audio|video/i.test(part.content_type || '')) {
                    const isGeneratedToolImage = role === 'tool' && Boolean(part.metadata?.dalle || part.metadata?.generation);
                    if (role === 'tool' && !isGeneratedToolImage) return;
                    const fileId = extractFileId(part.asset_pointer);
                    if (fileId) {
                        add({
                            kind: 'file', fileId, messageId: message.id,
                            ownerRole: role,
                            name: isGeneratedToolImage ? 'generated_image' : (/image/i.test(part.content_type || '') ? 'image' : fileId),
                            mimeType: '', isImage: /image/i.test(part.content_type || '')
                        });
                    }
                }
                const text = typeof part === 'string' ? part : part?.text;
                if (role !== 'assistant' || typeof text !== 'string') return;
                const links = legacy
                    ? Array.from(text.matchAll(/\]\((sandbox:[^)]+)\)/gi), match => ({ path: match[1] }))
                    : sandboxLinks(text);
                for (const { path: sandboxPath } of links) {
                    add({
                        kind: 'sandbox', sandboxPath, messageId: message.id,
                        ownerRole: role,
                        name: sandboxPath.split('/').pop() || 'generated_file',
                        mimeType: '', isImage: /\.(?:png|jpe?g|gif|webp|svg)$/i.test(sandboxPath)
                    });
                }
            });
        });
        return Array.from(references.values());
    }

    function attachmentHeaders(accountId) {
        const headers = {
            'Authorization': `Bearer ${accessToken}`,
            'oai-device-id': getOaiDeviceId()
        };
        if (accountId) headers['ChatGPT-Account-Id'] = accountId;
        return headers;
    }

    async function fetchAttachmentBinary(reference, convData, accountId, session) {
        let metadataUrl;
        if (reference.kind === 'sandbox') {
            const conversationId = convData?.conversation_id || convData?.id;
            if (!conversationId || !reference.messageId) throw new Error('missing conversation/message id');
            const query = new URLSearchParams({
                message_id: reference.messageId,
                sandbox_path: reference.sandboxPath.replace(/^sandbox:/i, '')
            });
            metadataUrl = `/backend-api/conversation/${encodeURIComponent(conversationId)}/interpreter/download?${query}`;
        } else {
            metadataUrl = `/backend-api/files/download/${encodeURIComponent(reference.fileId)}?inline=false`;
        }

        const metadataResponse = await apiFetch(metadataUrl, {
            accountId, session, label: 'metadata HTTP', init: { credentials: 'include' }
        });
        const contentType = metadataResponse.headers.get('content-type') || '';
        if (contentType.includes('text/html') && !/\.html?$/i.test(reference.name)) throw new Error('文件接口返回网页，未保存为附件');
        if (!contentType.includes('json')) {
            const directName = addMimeExtension(reference.name, contentType);
            return { data: new Uint8Array(await metadataResponse.arrayBuffer()), filename: directName };
        }

        const metadata = await metadataResponse.json();
        const downloadUrl = metadata.download_url || metadata.url;
        if (!downloadUrl) throw new Error('download_url missing or expired');
        const parsedUrl = new URL(downloadUrl, location.origin);
        const sameOrigin = parsedUrl.origin === location.origin;
        if (parsedUrl.protocol !== 'https:') throw new Error('附件地址格式无效');
        session?.throwIfCancelled();
        const response = await fetchWithTimeout(parsedUrl.href, sameOrigin
            ? { credentials: 'include', headers: attachmentHeaders(accountId) }
            : {}, session);
        if (!response.ok) throw createHttpError(`binary HTTP ${response.status}`, response.status);
        const mimeType = response.headers.get('content-type') || reference.mimeType || '';
        if (mimeType.includes('text/html') && !/\.html?$/i.test(reference.name)) throw new Error('下载地址返回网页，未保存为附件');
        const filename = addMimeExtension(
            safeAttachmentName(metadata.file_name || metadata.filename || reference.name),
            mimeType
        );
        return { data: new Uint8Array(await response.arrayBuffer()), filename };
    }

    function encodeRelativePath(path) {
        return path.split('/').map(segment => encodeURIComponent(segment.toWellFormed()).replace(/[()]/g, value => '%' + value.charCodeAt(0).toString(16))).join('/');
    }

    // 图片、音视频、压缩包和 Office 文档本身已经压缩过，再 DEFLATE 只会白白耗费打包时间。
    const PRECOMPRESSED_FILE = /\.(?:png|jpe?g|gif|webp|avif|heic|mp3|m4a|aac|ogg|mp4|mov|webm|zip|gz|7z|rar|pdf|docx|xlsx|pptx)$/i;

    function replaceDownloadedSandboxLinks(text, sandboxPaths, messageId) {
        if (!text || !sandboxPaths) return text;
        for (const link of sandboxLinks(text).reverse()) {
            const path = sandboxPaths.get(messageId + '|' + link.path);
            if (path) text = text.slice(0, link.from) + path + text.slice(link.end);
        }
        return text;
    }

    function cleanMessageContent(text) {
        if (!text) return '';
        return text
            .replace(/\uE200cite(?:\uE202turn\d+(?:search|view)\d+)+\uE201/gi, '')
            .replace(/cite(?:turn\d+(?:search|view)\d+)+/gi, '')
            .trim();
    }

    function processContentReferences(text, contentReferences, referenceStartIndex = 1) {
        if (!text || !Array.isArray(contentReferences) || contentReferences.length === 0) {
            return { text, footnotes: [], nextReferenceIndex: referenceStartIndex };
        }

        const references = contentReferences.filter(ref => ref && typeof ref.matched_text === 'string' && ref.matched_text.length > 0);
        if (references.length === 0) {
            return { text, footnotes: [], nextReferenceIndex: referenceStartIndex };
        }

        const getReferenceInfo = (ref) => {
            const item = Array.isArray(ref.items) ? ref.items[0] : null;
            const url = item?.url || (Array.isArray(ref.safe_urls) ? ref.safe_urls[0] : '') || '';
            const title = item?.title || '';
            let label = item?.attribution || '';
            if (!label && typeof ref.alt === 'string') {
                const match = ref.alt.match(/\[([^\]]+)\]\([^)]+\)/);
                if (match) label = match[1];
            }
            if (!label) label = title || url;
            return { url, title, label };
        };

        const footnotes = [];
        const footnoteIndexByKey = new Map();
        const citationRefs = references
            .filter(ref => ref.type === 'grouped_webpages')
            .sort((a, b) => {
                const aIdx = Number.isFinite(a.start_idx) ? a.start_idx : Number.MAX_SAFE_INTEGER;
                const bIdx = Number.isFinite(b.start_idx) ? b.start_idx : Number.MAX_SAFE_INTEGER;
                return aIdx - bIdx;
            });

        citationRefs.forEach(ref => {
            const info = getReferenceInfo(ref);
            if (!info.url) return;
            const key = `${info.url}|${info.title}`;
            if (footnoteIndexByKey.has(key)) return;
            const index = referenceStartIndex + footnotes.length;
            footnoteIndexByKey.set(key, index);
            footnotes.push({ index, url: info.url, title: info.title, label: info.label });
        });

        const sortedByReplacement = references
            .slice()
            .sort((a, b) => {
                const aIdx = Number.isFinite(a.start_idx) ? a.start_idx : -1;
                const bIdx = Number.isFinite(b.start_idx) ? b.start_idx : -1;
                if (aIdx !== -1 || bIdx !== -1) {
                    return bIdx - aIdx;
                }
                return (b.matched_text?.length || 0) - (a.matched_text?.length || 0);
            });

        let output = text;
        sortedByReplacement.forEach(ref => {
            if (!ref?.matched_text || ref.type === 'sources_footnote') return;
            let replacement = '';
            if (ref.type === 'grouped_webpages') {
                const info = getReferenceInfo(ref);
                if (info.url) {
                    const key = `${info.url}|${info.title}`;
                    const index = footnoteIndexByKey.get(key);
                    replacement = index ? `([${info.label}][${index}])` : (ref.alt || '');
                } else {
                    replacement = ref.alt || '';
                }
            } else {
                replacement = ref.alt || '';
            }

            if (Number.isFinite(ref.start_idx) && Number.isFinite(ref.end_idx)) {
                if (output.slice(ref.start_idx, ref.end_idx) === ref.matched_text) {
                    output = output.slice(0, ref.start_idx) + replacement + output.slice(ref.end_idx);
                    return;
                }
            }
            output = output.split(ref.matched_text).join(replacement);
        });

        return {
            text: output,
            footnotes,
            nextReferenceIndex: referenceStartIndex + footnotes.length
        };
    }

    function extractConversationMessages(convData, attachmentResult = null) {
        const messages = [];
        const nodes = getActiveConversationNodes(convData);
        let nextReferenceIndex = 1;

        nodes.forEach(node => {
            const msg = node?.message;
            if (!msg) return;

            const author = msg.author?.role;
            const isHidden = msg.metadata?.is_visually_hidden_from_conversation ||
                msg.metadata?.is_contextual_answers_system_message;
            if ((author !== 'user' && author !== 'assistant') || isHidden) return;
            if (author === 'assistant' && msg.recipient && msg.recipient !== 'all') return;

            const content = msg.content;
            if ((content?.content_type !== 'text' && content?.content_type !== 'multimodal_text') || !Array.isArray(content.parts)) return;

            const rawText = content.parts
                .map(part => typeof part === 'string' ? part : (part?.text ?? ''))
                .filter(Boolean)
                .join('\n');
            const contentReferences = msg.metadata?.content_references || [];
            let processedText = rawText;
            let footnotes = [];
            if (Array.isArray(contentReferences) && contentReferences.length > 0) {
                const processed = processContentReferences(rawText, contentReferences, nextReferenceIndex);
                processedText = processed.text;
                footnotes = processed.footnotes;
                nextReferenceIndex = processed.nextReferenceIndex;
            }

            const cleaned = cleanMessageContent(
                replaceDownloadedSandboxLinks(processedText, attachmentResult?.sandboxPaths, msg.id)
            );
            const attachmentLines = (attachmentResult?.files || [])
                .filter(file => file.messageId === msg.id && file.kind !== 'sandbox')
                .map(file => {
                    const label = file.name.replace(/[\[\]]/g, '\\$&');
                    return file.isImage ? `![${label}](${file.path})` : `📎 [${label}](${file.path})`;
                });
            const attachmentOnly = author === 'user' && !cleaned &&
                (msg.metadata?.attachments?.length || content.parts.some(p => p?.asset_pointer));
            const renderedContent = [cleaned, ...attachmentLines].filter(Boolean).join('\n\n') ||
                (attachmentOnly ? '〔仅上传附件〕' : '');
            if (!renderedContent) return;

            messages.push({
                role: author,
                content: renderedContent,
                messageId: msg.id || node.id,
                parent: node.parent || null,
                attachmentOnly: Boolean(attachmentOnly),
                create_time: msg.create_time || null,
                footnotes
            });
        });

        return messages;
    }

    function toIsoTime(value) {
        const seconds = normalizeEpochSeconds(value);
        return seconds ? new Date(seconds * 1000).toISOString() : null;
    }

    // JSON.stringify 的转义是 YAML 双引号字符串的子集，可以直接当作 YAML 字符串值。
    function buildMarkdownFrontMatter(convData) {
        const id = convData?.conversation_id || convData?.id || null;
        const fields = [
            ['title', convData?.title || 'Untitled Conversation'],
            ['conversation_id', id],
            ['created', toIsoTime(convData?.create_time)],
            ['updated', toIsoTime(convData?.update_time)],
            ['url', id ? `https://chatgpt.com/c/${id}` : null],
            ['exported_by', `ChatGPT Exporter v${EXPORTER_VERSION}`]
        ].filter(([, value]) => value);
        return ['---', ...fields.map(([key, value]) => `${key}: ${JSON.stringify(String(value))}`), '---', ''];
    }

    function convertConversationToMarkdown(convData, attachmentResult = null) {
        const messages = extractConversationMessages(convData, attachmentResult);
        const mdLines = [...buildMarkdownFrontMatter(convData), '# ' + String(convData.title || '无标题').replace(/[\r\n]/g, ' '), ''];
        if (messages.length === 0) {
            mdLines.push('当前分支没有可见的用户或助手发言。', '');
        }
        messages.forEach(msg => {
            const roleLabel = msg.role === 'user' ? '## User' : '## Assistant';
            mdLines.push(roleLabel);
            mdLines.push(msg.content);
            if (Array.isArray(msg.footnotes) && msg.footnotes.length > 0) {
                mdLines.push('');
                msg.footnotes
                    .slice()
                    .sort((a, b) => a.index - b.index)
                    .forEach(note => {
                        if (!note.url) return;
                        const title = note.title ? ` "${note.title}"` : '';
                        mdLines.push(`[${note.index}]: ${note.url}${title}`);
                    });
            }
            mdLines.push('');
        });

        const additionalFiles = (attachmentResult?.files || [])
            .filter(file => file.kind !== 'sandbox' && file.ownerRole !== 'user' && file.ownerRole !== 'assistant');
        if (additionalFiles.length > 0) {
            mdLines.push('## 其他附件', '');
            additionalFiles.forEach(file => {
                const label = file.name.replace(/[\[\]]/g, '\\$&');
                mdLines.push(file.isImage ? `![${label}](${file.path})` : `- [${label}](${file.path})`);
            });
            mdLines.push('');
        }

        if (attachmentResult?.failures.length) {
            mdLines.push('## 未取得的附件', '');
            for (const failure of attachmentResult.failures) {
                mdLines.push(`- ${safeAttachmentName(failure.name)} · ${failure.error}`);
            }
        }
        const pending = attachmentResult ? attachmentResult.detected - attachmentResult.files.length - attachmentResult.failures.length : 0;
        if (pending) mdLines.push('', `另有 ${pending} 个附件尚未处理。`);
        return mdLines.join('\n').trim() + '\n';
    }

    function downloadFile(blob, filename) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        // 立即回收会让部分浏览器（Firefox、Safari）的大文件下载失败
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }

    // --- 悬浮导出按钮（紧凑悬浮球：可拖动、位置记忆、贴边半隐藏） ---
    const FAB_SIZE = 44;
    const FAB_DRAG_THRESHOLD = 6;
    const FAB_EDGE_SNAP = 36;
    const FAB_STORAGE_KEY = 'chatgpt-exporter-fab-v1';
    const FAB_ICON_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

    const fabState = { x: null, y: null, docked: null, collapsed: false };
    let fabDragInfo = null;
    let fabSuppressClick = false;
    let fabCollapseTimer = null;

    function fabDefaultPosition() {
        return { x: window.innerWidth - FAB_SIZE / 2 - 14, y: Math.round(window.innerHeight * 0.45) };
    }

    function fabClamp(pos) {
        const half = FAB_SIZE / 2;
        return {
            x: Math.min(Math.max(pos.x, half + 2), Math.max(half + 2, window.innerWidth - half - 2)),
            y: Math.min(Math.max(pos.y, half + 2), Math.max(half + 2, window.innerHeight - half - 2))
        };
    }

    function fabSnap(pos) {
        const half = FAB_SIZE / 2;
        const snapped = { ...pos };
        fabState.docked = null;
        if (pos.x <= half + FAB_EDGE_SNAP) {
            snapped.x = half + 2;
            fabState.docked = 'left';
        } else if (pos.x >= window.innerWidth - half - FAB_EDGE_SNAP) {
            snapped.x = window.innerWidth - half - 2;
            fabState.docked = 'right';
        }
        return snapped;
    }

    function loadFabState() {
        try {
            const saved = JSON.parse(localStorage.getItem(FAB_STORAGE_KEY));
            if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') return saved;
        } catch (_) {}
        return null;
    }

    function saveFabState() {
        try {
            localStorage.setItem(FAB_STORAGE_KEY, JSON.stringify({
                x: fabState.x,
                y: fabState.y,
                docked: fabState.docked,
                collapsed: fabState.collapsed
            }));
        } catch (_) {}
    }

    function fabStatusEl() {
        let el = document.getElementById('gre-fab-status');
        if (!el) {
            el = document.createElement('div');
            el.id = 'gre-fab-status';
            document.body.appendChild(el);
        }
        return el;
    }

    function fabPositionStatus(btn) {
        const pill = document.getElementById('gre-fab-status');
        if (!pill) return;
        const rect = btn.getBoundingClientRect();
        const left = fabState.x > window.innerWidth / 2
            ? rect.left - pill.offsetWidth - 10
            : rect.right + 10;
        pill.style.left = `${Math.max(6, Math.min(left, window.innerWidth - pill.offsetWidth - 6))}px`;
        pill.style.top = `${Math.round(rect.top + rect.height / 2 - pill.offsetHeight / 2)}px`;
    }

    function fabApply(btn, pos, persist = false) {
        fabState.x = pos.x;
        fabState.y = pos.y;
        btn.style.left = `${Math.round(pos.x - FAB_SIZE / 2)}px`;
        btn.style.top = `${Math.round(pos.y - FAB_SIZE / 2)}px`;
        fabPositionStatus(btn);
        if (persist) saveFabState();
    }

    function fabIsCollapsed(btn) {
        return btn.classList.contains('gre-collapsed-left') || btn.classList.contains('gre-collapsed-right');
    }

    function fabExpand(btn) {
        btn.classList.remove('gre-collapsed-left', 'gre-collapsed-right');
        fabState.collapsed = false;
    }

    function fabCollapse(btn) {
        fabExpand(btn);
        if (!fabState.docked) return;
        btn.classList.add(`gre-collapsed-${fabState.docked}`);
        fabState.collapsed = true;
        saveFabState();
    }

    function fabScheduleCollapse(btn) {
        clearTimeout(fabCollapseTimer);
        if (!fabState.docked) return;
        fabCollapseTimer = setTimeout(() => {
            if (!btn.classList.contains('gre-busy') && !btn.classList.contains('gre-progress') && !btn.matches(':hover')) {
                fabCollapse(btn);
            }
        }, 2500);
    }

    // 进度文本以 "(n/total)" 结尾。导出时 n 是正在处理的第几个，所以完成比例按 n - 1 计算；打包时 n 就是百分比。
    function parseProgress(text) {
        const match = /\s*\((\d+)\s*\/\s*(\d+)\)\s*$/.exec(text);
        if (!match || Number(match[2]) <= 0) return null;
        const current = Number(match[1]);
        const total = Number(match[2]);
        const packing = text.startsWith('正在打包');
        const finished = packing ? current : Math.max(0, current - 1);
        return { current, total, packing, label: text.slice(0, match.index), pct: Math.min(100, Math.round((finished / total) * 100)) };
    }

    // tone 为 'done' / 'error' 时显示结束状态，否则根据文本中的 (n/total) 显示进度环。
    function setFabStatus(btn, text, tone = null) {
        btn.classList.remove('gre-busy', 'gre-progress', 'gre-done', 'gre-error');
        const ring = btn.querySelector('.gre-fab-ring');
        const badge = btn.querySelector('.gre-fab-badge');
        // 进度和结果的文字由右下角任务面板显示，悬浮球只保留进度环和状态标记。
        document.getElementById('gre-fab-status')?.classList.remove('gre-visible');
        if (text === EXPORT_BUTTON_LABEL) {
            if (badge) badge.textContent = '';
            btn.title = `ChatGPT Exporter v${EXPORTER_VERSION} · 点击导出 · 拖动移动 · 右键重置位置`;
            fabScheduleCollapse(btn);
            return;
        }
        const progress = tone ? null : parseProgress(text);
        if (progress) {
            const { pct } = progress;
            btn.classList.add('gre-progress');
            if (ring) ring.style.setProperty('--gre-pct', String(pct));
            if (badge) badge.textContent = `${pct}%`;
        } else if (tone === 'done') {
            btn.classList.add('gre-done');
            if (badge) badge.textContent = '✓';
        } else if (tone === 'error') {
            btn.classList.add('gre-error');
            if (badge) badge.textContent = '!';
        } else {
            btn.classList.add('gre-busy');
            if (badge) badge.textContent = '';
        }
        btn.title = `${text} · ChatGPT Exporter v${EXPORTER_VERSION}`;
        fabExpand(btn);
    }

    function ensureFabStyle() {
        if (document.getElementById('gre-fab-style')) return;
        const style = document.createElement('style');
        style.id = 'gre-fab-style';
        style.textContent = `
#gpt-rescue-btn {
    position: fixed;
    width: ${FAB_SIZE}px;
    height: ${FAB_SIZE}px;
    padding: 0;
    border-radius: 999px;
    border: 1px solid rgba(0, 0, 0, .08);
    background: rgba(255, 255, 255, .88);
    color: #0d0d0d;
    -webkit-backdrop-filter: blur(10px);
    backdrop-filter: blur(10px);
    box-shadow: 0 2px 10px rgba(0, 0, 0, .16);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: grab;
    z-index: 99997;
    user-select: none;
    -webkit-user-select: none;
    touch-action: none;
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    transition: transform .25s ease, box-shadow .2s ease;
}
#gpt-rescue-btn:hover { box-shadow: 0 4px 16px rgba(0, 0, 0, .24); }
#gpt-rescue-btn.gre-dragging { transition: none; cursor: grabbing; }
#gpt-rescue-btn:focus-visible { outline: 2px solid #10a37f; outline-offset: 2px; }

html.dark #gpt-rescue-btn {
    background: rgba(52, 53, 65, .92);
    border-color: rgba(255, 255, 255, .14);
    color: #ececec;
}

.gre-fab-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    transition: opacity .2s;
}
.gre-fab-ring {
    position: absolute;
    inset: 2px;
    border-radius: 999px;
    opacity: 0;
    background: conic-gradient(#10a37f calc(var(--gre-pct, 0) * 1%), rgba(0, 0, 0, .12) 0);
    -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 3.5px), #000 calc(100% - 3px));
    mask: radial-gradient(farthest-side, transparent calc(100% - 3.5px), #000 calc(100% - 3px));
    transition: opacity .2s;
}
html.dark .gre-fab-ring {
    background: conic-gradient(#19c37d calc(var(--gre-pct, 0) * 1%), rgba(255, 255, 255, .16) 0);
}
.gre-fab-badge {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: -.2px;
    opacity: 0;
    transition: opacity .2s;
}
#gpt-rescue-btn.gre-progress .gre-fab-ring,
#gpt-rescue-btn.gre-progress .gre-fab-badge { opacity: 1; }
#gpt-rescue-btn.gre-progress .gre-fab-icon { opacity: 0; }
#gpt-rescue-btn.gre-busy .gre-fab-icon { opacity: 0; animation: gre-pulse 1.1s ease-in-out infinite; }
#gpt-rescue-btn.gre-done { color: #10a37f; }
#gpt-rescue-btn.gre-error { color: #ef4444; }
#gpt-rescue-btn.gre-done .gre-fab-icon,
#gpt-rescue-btn.gre-error .gre-fab-icon { opacity: 0; }
#gpt-rescue-btn.gre-done .gre-fab-badge,
#gpt-rescue-btn.gre-error .gre-fab-badge { opacity: 1; }

#gpt-rescue-btn.gre-collapsed-right { transform: translateX(58%); }
#gpt-rescue-btn.gre-collapsed-left { transform: translateX(-58%); }
#gpt-rescue-btn.gre-collapsed-right:hover,
#gpt-rescue-btn.gre-collapsed-left:hover,
#gpt-rescue-btn.gre-collapsed-right:focus-visible,
#gpt-rescue-btn.gre-collapsed-left:focus-visible,
#gpt-rescue-btn.gre-busy,
#gpt-rescue-btn.gre-progress,
#gpt-rescue-btn.gre-dragging { transform: none; }

@keyframes gre-pulse {
    0%, 100% { opacity: 0; }
    50% { opacity: 1; }
}

#gre-fab-status {
    position: fixed;
    z-index: 99997;
    max-width: 220px;
    padding: 5px 11px;
    border-radius: 999px;
    border: 1px solid rgba(0, 0, 0, .08);
    background: rgba(255, 255, 255, .92);
    color: #0d0d0d;
    -webkit-backdrop-filter: blur(10px);
    backdrop-filter: blur(10px);
    box-shadow: 0 2px 10px rgba(0, 0, 0, .14);
    font-size: 12px;
    font-weight: 500;
    line-height: 1.3;
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    opacity: 0;
    pointer-events: none;
    transition: opacity .2s;
}
#gre-fab-status.gre-visible { opacity: 1; }
html.dark #gre-fab-status {
    background: rgba(52, 53, 65, .94);
    border-color: rgba(255, 255, 255, .14);
    color: #ececec;
}
`;
        document.head.appendChild(style);
    }

    function createFabButton() {
        let btn = document.getElementById('gpt-rescue-btn');
        if (!btn) {
            btn = document.createElement('button');
            btn.id = 'gpt-rescue-btn';
            btn.type = 'button';
            document.body.appendChild(btn);
        }
        // 旧版为文字按钮：清掉遗留的内联样式与文案，重建悬浮球结构
        if (!btn.querySelector('.gre-fab-ring')) {
            btn.textContent = '';
            btn.removeAttribute('style');
            btn.setAttribute('aria-label', 'ChatGPT Exporter：导出对话');
            btn.innerHTML = `<span class="gre-fab-ring"></span><span class="gre-fab-icon">${FAB_ICON_SVG}</span><span class="gre-fab-badge"></span>`;
        }
        return btn;
    }

    function bindFabEvents(btn) {
        if (btn.dataset.fabBound === '1') return;
        btn.dataset.fabBound = '1';

        btn.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            fabDragInfo = {
                id: e.pointerId,
                startX: e.clientX,
                startY: e.clientY,
                originX: fabState.x,
                originY: fabState.y,
                moved: false
            };
            try { btn.setPointerCapture(e.pointerId); } catch (_) {}
        });

        btn.addEventListener('pointermove', (e) => {
            if (!fabDragInfo || e.pointerId !== fabDragInfo.id) return;
            const dx = e.clientX - fabDragInfo.startX;
            const dy = e.clientY - fabDragInfo.startY;
            if (!fabDragInfo.moved) {
                if (Math.hypot(dx, dy) < FAB_DRAG_THRESHOLD) return;
                fabDragInfo.moved = true;
                btn.classList.add('gre-dragging');
                fabExpand(btn);
                document.getElementById('gre-fab-status')?.classList.remove('gre-visible');
            }
            fabApply(btn, fabClamp({ x: fabDragInfo.originX + dx, y: fabDragInfo.originY + dy }));
        });

        const endDrag = (e) => {
            if (!fabDragInfo || (e && e.pointerId !== fabDragInfo.id)) return;
            const wasMoved = fabDragInfo.moved;
            fabDragInfo = null;
            btn.classList.remove('gre-dragging');
            if (!wasMoved) return;
            fabSuppressClick = true;
            setTimeout(() => { fabSuppressClick = false; }, 100);
            fabApply(btn, fabSnap(fabClamp({ x: fabState.x, y: fabState.y })), true);
            fabScheduleCollapse(btn);
        };
        btn.addEventListener('pointerup', endDrag);
        btn.addEventListener('pointercancel', endDrag);

        btn.addEventListener('pointerenter', () => {
            clearTimeout(fabCollapseTimer);
            if (fabIsCollapsed(btn)) fabExpand(btn);
        });
        btn.addEventListener('pointerleave', () => fabScheduleCollapse(btn));

        btn.addEventListener('click', (e) => {
            if (fabSuppressClick) {
                fabSuppressClick = false;
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            // 触屏无 hover：收起状态下第一次点按仅展开
            if (fabIsCollapsed(btn)) {
                fabExpand(btn);
                fabScheduleCollapse(btn);
                return;
            }
            if (activeExport) {
                highlightTaskPanel();
                return;
            }
            showExportDialog();
        });

        btn.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            fabExpand(btn);
            fabApply(btn, fabSnap(fabClamp(fabDefaultPosition())), true);
            const pill = fabStatusEl();
            pill.textContent = '已重置位置';
            pill.classList.add('gre-visible');
            fabPositionStatus(btn);
            setTimeout(() => {
                if (pill.textContent === '已重置位置') pill.classList.remove('gre-visible');
            }, 1500);
        });

        window.addEventListener('resize', () => {
            if (!document.body.contains(btn)) return;
            fabApply(btn, fabSnap(fabClamp({ x: fabState.x, y: fabState.y })), true);
        });
    }

    function getExportButton() {
        ensureFabStyle();
        const btn = createFabButton();
        bindFabEvents(btn);
        if (fabState.x == null) {
            const saved = loadFabState();
            fabApply(btn, fabSnap(fabClamp(saved ? { x: saved.x, y: saved.y } : fabDefaultPosition())));
            if (saved && saved.collapsed && fabState.docked) fabCollapse(btn);
        }
        if (!activeExport) setFabStatus(btn, EXPORT_BUTTON_LABEL);
        btn.dataset.exporterVersion = EXPORTER_VERSION;
        return btn;
    }

    // @build:userscript-only-start
    function initFab() {
        if (!document.body) {
            setTimeout(initFab, 200);
            return;
        }
        getExportButton();
    }
    // @build:userscript-only-end

    // --- 导出流程核心逻辑 ---

    let activeExport = null;

    function createCancelError() {
        const error = new Error('已取消导出');
        error.cancelled = true;
        error.stopsBatch = true;
        return error;
    }

    // 导出和列表加载共用：汇报进度、响应取消、在限流退避时倒计时。
    function createTaskSession(onProgress) {
        return {
            cancelled: false,
            controller: new AbortController(),
            progress(text) {
                onProgress?.(text);
            },
            throwIfCancelled() {
                if (this.cancelled) throw createCancelError();
            },
            async wait(ms, describe) {
                const until = Date.now() + ms;
                while (Date.now() < until) {
                    this.throwIfCancelled();
                    if (describe) this.progress(describe(Math.ceil((until - Date.now()) / 1000)));
                    await sleep(Math.min(1000, until - Date.now()));
                }
                this.throwIfCancelled();
            }
        };
    }

    function cancelActiveExport() {
        if (!activeExport || activeExport.cancelled) return;
        activeExport.cancelled = true;
        activeExport.controller.abort();
        activeExport.progress('正在停止…');
    }

    const EXPORT_HISTORY_KEY = 'chatgpt-exporter-history-v1';

    function exportHistoryStorageKey(accountId) {
        return `${EXPORT_HISTORY_KEY}:${accountId || 'default'}`;
    }

    // 早期版本直接存 { 对话 ID: 更新时间 }，读取时兼容这种格式。
    function loadExportHistory(accountId) {
        try {
            const saved = JSON.parse(localStorage.getItem(exportHistoryStorageKey(accountId)));
            if (saved && typeof saved.items === 'object' && saved.items) {
                return { items: saved.items, lastExportAt: Number(saved.lastExportAt) || null };
            }
            if (saved && typeof saved === 'object') return { items: saved, lastExportAt: null };
        } catch (_) {}
        return { items: {}, lastExportAt: null };
    }

    function saveExportHistory(account, records) {
        const history = loadExportHistory(account);
        for (const row of records) {
            if (!row.time || row.status !== 'complete') continue;
            const previous = history.items[row.id];
            if (previous?.time > row.time) continue;
            const formats = previous?.time === row.time ? previous.formats || [] : [];
            history.items[row.id] = { time: row.time, formats: [...new Set([...formats, ...row.formats])] };
        }
        history.lastExportAt = Date.now();
        localStorage.setItem(exportHistoryStorageKey(account), JSON.stringify(history));
    }

    function clearExportHistory(accountId) {
        try {
            localStorage.removeItem(exportHistoryStorageKey(accountId));
        } catch (_) {}
    }

    function historyFormats(options) {
        return options.formats.map(key => key === 'agent' && options.uniqueOnly ? 'agent-unique' : key);
    }
    function exportStatusOf(entry, history, formats) {
        const previous = history.items[entry.id];
        if (!previous) return 'new';
        if (!entry.update_time || !previous.formats || previous.time < normalizeEpochSeconds(entry.update_time)) return 'updated';
        return formats.every(key => previous.formats.includes(key)) ? 'exported' : 'updated';
    }

    function formatShortDateTime(ms) {
        const date = new Date(ms);
        const pad = value => String(value).padStart(2, '0');
        const sameYear = date.getFullYear() === new Date().getFullYear();
        const day = sameYear ? `${date.getMonth() + 1}/${date.getDate()}` : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
        return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    function describeExportHistory(history) {
        const count = Object.keys(history.items).length;
        if (count === 0) return '还没有导出记录，这次会导出全部对话';
        const last = history.lastExportAt ? ` · 上次导出 ${formatShortDateTime(history.lastExportAt)}` : '';
        return `已记录 ${count.toLocaleString()} 个对话${last}`;
    }

    function localDateStamp(date = new Date()) {
        const pad = value => String(value).padStart(2, '0');
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    }

    function buildZipFilename({ mode, workspaceId, selected, incremental }) {
        const kind = selected ? 'selected' : incremental ? 'incremental' : 'backup';
        const space = mode === 'team' ? 'team' : mode === 'project' ? 'project' : 'personal';
        const workspacePart = mode === 'team' && workspaceId ? `_${workspaceId}` : '';
        return `chatgpt_${space}_${kind}${workspacePart}_${localDateStamp()}.zip`;
    }

    let resultSeq = 0;

    function showExportResult({ tone = 'info', title, message }) {
        const panel = taskPanelEl();
        resultSeq += 1;
        panel.dataset.state = 'result';
        panel.dataset.tone = tone;
        panel.dataset.resultSeq = String(resultSeq);
        panel.querySelector('.gre-task-title').textContent = title;
        panel.querySelector('.gre-task-body').textContent = message;
        panel.querySelector('.gre-task-count').textContent = '';
        panel.querySelector('.gre-progress-bar').hidden = true;
        panel.querySelector('.gre-task-actions').hidden = true;
        panel.querySelector('.gre-task-close').hidden = false;
    }

    const recentKey = 'gre-unfinished-folder-v2';
    function recentTask() {
        try { return JSON.parse(localStorage.getItem(recentKey) || 'null'); } catch { return null; }
    }
    function rememberTask(task, remove = false) {
        try {
            if (remove || task.finished) {
                if (recentTask()?.folder === task.folder) localStorage.removeItem(recentKey);
                return;
            }
            const bodies = task.records.filter(row => row.json || row.reading || row.md).length;
            const missing = task.records.filter(row => row.failures.length || row.pending).length;
            localStorage.setItem(recentKey, JSON.stringify({ folder: task.folder, bodies, missing, total: task.entries.length }));
        } catch { /* The folder checkpoint stays authoritative when local storage is unavailable. */ }
    }

    const taskName = '任务进度.json';
    const manifestName = '备份清单.json';
    const activeRowName = '当前对话进度.json';
    const jsonText = value => JSON.stringify(value, null, 2);

    async function fileHandle(directory, name, create = false) {
        const parts = checkPath(name).split('/');
        const leaf = parts.pop();
        for (const part of parts) directory = await directory.getDirectoryHandle(part, { create });
        return directory.getFileHandle(leaf, { create });
    }

    async function directoryBytes(root, name) {
        const handle = await fileHandle(root, name);
        return new Uint8Array(await (await handle.getFile()).arrayBuffer());
    }

    async function writeDisk(root, name, data) {
        const handle = await fileHandle(root, name, true);
        const stream = await handle.createWritable();
        try {
            await stream.write(data);
            await stream.close();
        } catch (error) {
            await stream.abort().catch(() => {});
            throw error;
        }
    }

    function createOutput(root) {
        const zip = root ? null : new JSZip();
        const stored = new Map();
        return {
            root, zip, stored,
            async put(path, data) {
                checkPath(path);
                if (root) return writeDisk(root, path, data);
                zip.file(path, data, { compression: PRECOMPRESSED_FILE.test(path) ? 'STORE' : 'DEFLATE' });
            },
            async get(path) {
                return root ? directoryBytes(root, path) : zip.file(path).async('uint8array');
            },
            async saveBinary(name, category, digest, bytes) {
                if (stored.has(digest)) return stored.get(digest);
                const safe = safeAttachmentName(name);
                const ext = safe.match(/\.[a-z0-9]{1,12}$/i)?.[0] || '';
                const stem = safePart(ext ? safe.slice(0, -ext.length) : safe, 60);
                const path = directoryOf[category] + '/' + stem + '_' + digest.slice(0, 20) + ext;
                await this.put(path, bytes);
                stored.set(digest, path);
                return path;
            }
        };
    }

    const compactEntry = item => ({
        id: item.id, title: item.title, projectTitle: item.projectTitle, create_time: item.create_time,
        update_time: item.update_time, is_archived: item.is_archived, pinned: item.pinned || false
    });

    function taskOptions(options) {
        const { mode, formats, purpose, online, incremental, uniqueOnly } = options;
        return { mode, formats, purpose, online, incremental, uniqueOnly };
    }

    async function checkpoint(ctx, current = null) {
        if (!ctx.out.root) return;
        const task = ctx.task;
        if (current) {
            // A successful attachment changes just this row. Bind it to the last committed task revision.
            await ctx.out.put(activeRowName, JSON.stringify({ revision: task.revision,
                folder: task.folder, row: current.json ? stripMetrics(current) : current }));
            ctx.hasJournal = true;
            return;
        }
        const records = task.records.map(row => row.json ? stripMetrics(row) : row);
        const revision = crypto.randomUUID();
        await ctx.out.put(taskName, JSON.stringify({ ...task, revision, records }));
        task.revision = revision;
        rememberTask(task);
    }

    async function loadJournal(root, task) {
        if (!task.revision) return false;
        let data;
        try { data = await directoryBytes(root, activeRowName); }
        catch (error) {
            if (error.name !== 'NotFoundError') task.warnings.push('无法读取当前对话进度，已回到上一个保存点。');
            return false;
        }
        try {
            const saved = JSON.parse(new TextDecoder().decode(data));
            if (saved.folder !== task.folder || saved.revision !== task.revision) return false;
            const index = task.records.findIndex(row => row.id === saved.row.id);
            if (index < 0 || task.records[index].base !== saved.row.base || saved.row.status !== 'writing') {
                throw new Error('进度与任务不匹配');
            }
            task.records[index] = saved.row;
            return true;
        } catch {
            task.warnings.push('当前对话进度损坏，已回到上一个保存点。');
            return false;
        }
    }

    function fileSource(ctx, file, id) {
        return { id, name: file.name, sha256: file.sha256, read: () => ctx.out.get(file.path) };
    }

    async function restoreFiles(ctx) {
        const valid = new Set();
        for (const row of ctx.task.records) {
            ctx.session.throwIfCancelled();
            for (const file of row.files) {
                try {
                    if (!valid.has(file.path + file.sha256)) {
                        if (await hash(await ctx.out.get(file.path)) !== file.sha256) throw new Error('文件校验失败');
                        valid.add(file.path + file.sha256);
                    }
                    ctx.out.stored.set(file.sha256, file.path);
                    addDonor(ctx.donors, file.origin, fileSource(ctx, file, row.id));
                } catch { row.status = 'partial'; }
            }
            row.files = row.files.filter(f => valid.has(f.path + f.sha256));
            for (const field of ['json', 'md', 'reading', 'agent']) {
                if (!row[field]) continue;
                try {
                    const bytes = await ctx.out.get(row[field]);
                    if (await hash(bytes) !== row[field + 'Hash']) throw new Error('文件校验失败');
                    if (field === 'json') {
                        const body = assertBody(JSON.parse(new TextDecoder().decode(bytes)), row.id);
                        row.metrics = (await analyseBody(body)).metrics;
                    }
                } catch {
                    row.status = 'partial';
                    delete row[field];
                    delete row[field + 'Hash'];
                }
            }
            if (['complete', 'partial'].includes(row.status) && (!row.metrics ||
                (ctx.task.options.formats.includes('json') && !row.json) ||
                (ctx.task.options.formats.includes('md') && !row.md) ||
                (ctx.task.options.formats.some(k => ['agent','reader'].includes(k)) && !row.json && !row.reading))) {
                row.status = 'writing';
            }
            row.pending = Math.max(0, (row.expected || 0) - row.files.length - row.failures.length);
            if (row.pending || row.failures.length) {
                if (row.status === 'complete') row.status = 'partial';
            }
        }
    }

    async function sourceBinary(ctx, entry, ref, origin, body) {
        const saved = entry.saved?.get(referenceKey(ref));
        let localError;
        if (saved) {
            try {
                const data = await entry.archive.read(saved.member);
                const digest = await digestOfFile(data);
                if (saved.sha256 && saved.sha256 !== digest) throw new Error('旧包文件摘要错误');
                return { data, digest, filename: saved.name, via: 'archive' };
            } catch (error) { localError = error; }
        }
        if (origin) {
            const sources = [...(entry.donors?.get(origin) || []), ...(ctx.donors.get(origin) || [])];
            const donor = await readDonor(new Map([[origin, sources]]), origin, entry.id);
            if (donor) return { ...donor, via: 'shared' };
        }
        if (entry.offlineOnly || ctx.localPass) {
            const reason = entry.previousErrors?.get(referenceKey(ref));
            throw localError || new Error(reason || '原备份未收录此附件');
        }
        ctx.session.throwIfCancelled();
        try {
            const downloaded = await fetchAttachmentBinary(ref, body, ctx.account, ctx.session);
            ctx.networkMisses = 0;
            return { ...downloaded, via: 'online', digest: await digestOfFile(downloaded.data) };
        } finally {
            await sleep(150);
        }
    }

    function stopOnFailure(ctx, error) {
        if (isNetworkError(error)) ctx.networkMisses++;
        else ctx.networkMisses = 0;
        if (error.cancelled || ctx.session.cancelled) ctx.task.stopped = '已停止';
        else if (error.stopsBatch || ctx.networkMisses >= 3) {
            ctx.task.stopped = error.stopsBatch ? describeError(error) : '连续三次网络请求失败';
        }
    }

    async function collectFiles(ctx, entry, row, body, analysis) {
        const existing = new Map(row.files.map(f => [f.key, f]));
        const past = new Map(row.failures.map(f => [f.key, f]));
        row.failures = [];
        const items = analysis.refs.map((ref, i) => ({ ref, origin: analysis.attachmentKeys[i] }))
            .filter(({ ref }) => ctx.task.options.formats.includes(categoryOf(ref)));
        const requested = new Set(items.map(({ ref }) => referenceKey(ref)));
        row.files = row.files.filter(f => requested.has(f.key));
        row.expected = items.length;
        row.pending = row.expected - row.files.length;
        for (const [index, { ref, origin }] of items.entries()) {
            if (ctx.session.cancelled || ctx.task.stopped) break;
            const key = referenceKey(ref);
            if (existing.has(key)) continue;
            ctx.session.progress('正在保存附件 · ' + entry.title + ' (' + (index + 1) + '/' + items.length + ')');
            const category = categoryOf(ref);
            const meta = { key, origin, category, messageId: ref.messageId, name: safeAttachmentName(ref.name),
                ownerRole: ref.ownerRole, kind: ref.kind, isImage: ref.isImage };
            let source;
            try {
                source = await sourceBinary(ctx, entry, ref, origin, body);
            } catch (error) {
                row.failures.push(ctx.localPass && past.has(key) ? past.get(key) : { ...meta, error: describeError(error) });
                if (!entry.offlineOnly && !ctx.localPass) stopOnFailure(ctx, error);
                continue;
            }
            const name = safeAttachmentName(source.filename);
            const path = await ctx.out.saveBinary(name, category, source.digest, source.data);
            const file = { ...meta, name, originalName: ref.name, path, sha256: source.digest, size: source.data.length,
                via: source.via, from: source.from };
            row.files.push(file);
            row.pending = row.expected - row.files.length - row.failures.length;
            addDonor(ctx.donors, origin, fileSource(ctx, file, entry.id));
            await checkpoint(ctx, row);
        }
        row.pending = row.expected - row.files.length - row.failures.length;
    }

    function attachmentResult(row) {
        const sandboxPaths = new Map();
        const files = row.files.map(f => ({ ...f, path: '../' + encodeRelativePath(f.path) }));
        for (const file of files) if (file.kind === 'sandbox') {
            const rawPath = file.key.slice(('sandbox:' + file.messageId + ':').length);
            sandboxPaths.set(file.messageId + '|' + rawPath, file.path);
        }
        return { detected: row.expected, files, sandboxPaths, failures: row.failures };
    }

    async function saveText(out, row, field, path, text) {
        const data = utf8.encode(text);
        await out.put(path, data);
        row[field] = path;
        row[field + 'Hash'] = await hash(data);
    }

    async function exportRow(ctx, entry, row) {
        const { session, task, out } = ctx;
        const { formats } = task.options;
        let body;
        if (row.json && out.root) {
            body = assertBody(JSON.parse(new TextDecoder().decode(await out.get(row.json))), entry.id);
        } else {
            const online = !entry.readBody && !entry.offlineOnly;
            body = online && out.root && formats.includes('json')
                ? await getConversation(entry.id, ctx.account, session) : await readEntry(entry, ctx.account, session);
            if (online) ctx.networkMisses = 0;
        }
        row.status = 'writing';
        row.error = '';
        row.title = body.title?.trim() ? body.title : entry.title || '无标题';
        row.time = normalizeEpochSeconds(body.update_time || entry.update_time);
        row.create_time = body.create_time || entry.create_time;
        row.is_archived = body.is_archived ?? entry.is_archived;
        row.base ||= safePart(row.title, 52) + '_' + (await hash(entry.id)).slice(0, 16);
        if (formats.includes('json') && !row.json) {
            await saveText(out, row, 'json', '原始数据/' + row.base + '.json', JSON.stringify(body));
            await checkpoint(ctx);
        }
        const analysis = await analyseBody(body);
        const { metrics, messages } = analysis;
        row.metrics = metrics;
        row.excluded = analysis.refs.filter(ref => !formats.includes(categoryOf(ref))).map(ref => ({
            key: referenceKey(ref), category: categoryOf(ref), name: safeAttachmentName(ref.name), messageId: ref.messageId
        }));
        if (out.root && !row.json) {
            row.expected = analysis.refs.length - row.excluded.length;
            row.pending = Math.max(0, row.expected - row.files.length - row.failures.length);
            if (formats.includes('reader') || formats.includes('agent')) {
                await saveText(out, row, 'reading', '阅读数据/' + row.base + '.json', JSON.stringify(messages));
            }
            if (formats.includes('md') && row.pending) {
                await saveText(out, row, 'md', '对话正文/' + row.base + '.md',
                    convertConversationToMarkdown(body, attachmentResult(row)));
            }
            if (row.expected) await checkpoint(ctx);
        }
        await collectFiles(ctx, entry, row, body, analysis);
        if (formats.includes('md')) {
            await saveText(out, row, 'md', '对话正文/' + row.base + '.md',
                convertConversationToMarkdown(body, attachmentResult(row)));
        }
        if (!out.root && (formats.includes('reader') || formats.includes('agent'))) ctx.messages.set(row.id, messages);
        row.status = row.pending || row.failures.length ? 'partial' : 'complete';
    }

    async function rowMessages(ctx, row) {
        if (ctx.messages.has(row.id)) return ctx.messages.get(row.id);
        const data = JSON.parse(new TextDecoder().decode(await ctx.out.get(row.reading || row.json)));
        return row.reading ? data : extractConversationMessages(data);
    }

    function agentProjection(row, messages, branch, uniqueOnly) {
        return {
            schema: 'agentv2-chatgpt-v1', platform: 'chatgpt', conversation_id: row.id, title: row.title,
            create_time: row.create_time, update_time: row.time, project: row.projectTitle || null,
            scope: uniqueOnly ? 'active-unique' : 'active', status: row.status,
            source: row.json ? { path: row.json, sha256: row.jsonHash } : null,
            shared_with: branch.parentIds, shared_by: branch.childIds, automation: row.metrics.automation,
            messages: messages.map((msg, i) => ({
                id: msg.messageId, parent_id: msg.parent, role: msg.role, create_time: msg.create_time,
                shared_from: branch.shared[i], include_for_distillation: !(uniqueOnly && branch.shared[i]),
                content: msg.content, footnotes: msg.footnotes
            })),
            files: row.files, missing: row.failures, excluded: row.excluded || [], pending: row.pending
        };
    }

    const stripMetrics = ({ metrics, ...row }) => row;
    async function finishOutput(ctx) {
        const { task, out } = ctx;
        const { formats, uniqueOnly } = task.options;
        const complete = task.records.filter(row => row.metrics && ['complete', 'partial'].includes(row.status));
        const branches = branchStats(complete);
        const library = [];
        for (const row of complete) {
            const branch = branches.get(row.id);
            row.sharedTurns = branch.sharedTurns;
            row.newChars = branch.newChars;
            row.newTurns = branch.newTurns;
            row.turns = row.metrics.turns;
            row.userChars = row.metrics.userChars;
            row.bodyBytes = row.metrics.bytes;
            row.attachmentBytes = row.files.reduce((n, f) => n + f.size, 0);
            if (!formats.includes('agent') && !formats.includes('reader')) continue;
            const messages = await rowMessages(ctx, row);
            if (formats.includes('agent')) {
                const projection = agentProjection(row, messages, branch, uniqueOnly);
                await saveText(out, row, 'agent', 'AgentV2/' + row.base + '.json', JSON.stringify(projection));
            }
            if (formats.includes('reader')) library.push({ ...stripMetrics(row), messages, shared: branch.shared });
        }
        const done = new Set(complete.map(row => row.id));
        const unprocessed = task.entries.filter(item => !done.has(item.id));
        const records = task.records.map(stripMetrics);
        const missing = records.reduce((n, row) => n + row.failures.length + (row.pending || 0), 0);
        const restored = records.reduce((n, row) => n + row.files.filter(f => f.via === 'shared').length, 0);
        const good = complete.filter(row => row.status === 'complete').length;
        const summary = ['完整 ' + good, '部分完成 ' + (complete.length - good), '待处理 ' + unprocessed.length,
            '缺件 ' + missing, '跨对话恢复 ' + restored, '增量跳过 ' + (task.skipped || 0)].join(' · ');
        const uniqueFiles = new Map();
        let copies = 0, duplicateBytes = 0;
        const counts = { archive: 0, shared: 0, online: 0 };
        for (const row of records) for (const f of row.files) {
            if (Object.hasOwn(counts, f.via)) counts[f.via]++;
            if (uniqueFiles.has(f.sha256)) { copies++; duplicateBytes += f.size; }
            else uniqueFiles.set(f.sha256, f.size);
        }
        const timing = `本轮处理用时 ${Math.ceil((Date.now() - ctx.started) / 1000)} 秒，复用正文 ${ctx.reused} 个，在线获取正文 ${ctx.fetched} 个。`;
        const filesNote = `已保存 ${uniqueFiles.size} 个不同文件，合并 ${copies} 份重复内容，节省 ${(duplicateBytes / 1048576).toFixed(1)} MiB。`;
        const manifest = { schema: 'chatgpt-backup-v2', exporter_version: EXPORTER_VERSION, generated_at: new Date().toISOString(),
            formats, summary, stopped: task.stopped, files_by_source: counts, unique_files: uniqueFiles.size,
            duplicate_references: copies, deduplicated_bytes: duplicateBytes, reused_bodies: ctx.reused,
            fetched_bodies: ctx.fetched, warnings: task.warnings, records, unprocessed,
            elapsed_seconds: Math.round((Date.now() - ctx.started) / 1000) };
        const issues = records.flatMap(row => [row.error && row.title + ' · ' + row.error,
            ...row.failures.map(f => row.title + ' / ' + f.name + ' · ' + f.error),
            row.pending && row.title + ' · 还有 ' + row.pending + ' 个附件待处理'].filter(Boolean));
        const report = ['# 对话导出结果', summary, '所选内容 · ' + formats.map(k => formatNames[k]).join('、'),
            filesNote, timing, task.stopped, ...task.warnings, ...issues,
            ...unprocessed.map(item => '待处理 · ' + (item.title || item.id))].filter(Boolean).join('\n\n');
        await out.put(manifestName, jsonText(manifest));
        await out.put('导出结果.md', report);
        if (formats.includes('reader')) await out.put('打开我.html', buildReader(library, summary, report));
        task.finished = !unprocessed.length && !missing && !task.stopped && !issues.length;
        await checkpoint(ctx);
        if (ctx.hasJournal) {
            // The main revision has already committed. Old side records are never applied to newer revisions.
            try { await out.root.removeEntry(activeRowName); } catch { /* safe to ignore stale journal */ }
        }
        return { summary, good, unprocessed, restored, missing };
    }

    async function chooseOutput(options) {
        if (options.output !== 'folder') return null;
        const parent = await window.showDirectoryPicker({ mode: 'readwrite' });
        const name = 'ChatGPT-' + localDateStamp() + '-' + crypto.randomUUID().slice(0, 8);
        return parent.getDirectoryHandle(name, { create: true });
    }

    function confirmDownload(account, records) {
        const panel = taskPanelEl();
        const actions = panel.querySelector('.gre-task-actions');
        actions.hidden = false;
        actions.querySelector('.gre-task-stop').hidden = true;
        const button = document.createElement('button');
        button.className = 'gre-btn gre-btn-primary gre-confirm';
        button.textContent = '已保存，记入增量历史';
        button.onclick = () => {
            try {
                saveExportHistory(account, records);
                button.remove();
                actions.hidden = true;
                panel.querySelector('.gre-task-title').textContent = '已确认保存';
            } catch { showNotice('保存记录失败，下一次将重新核对对话'); }
        };
        actions.append(button);
    }

    async function processEntries(ctx, entries) {
        const { task, session } = ctx;
        const rows = new Map(task.records.map(item => [item.id, item]));
        for (const [i, entry] of entries.entries()) {
            if (session.cancelled || task.stopped) { task.stopped ||= '已停止'; break; }
            let row = rows.get(entry.id);
            if (row?.status === 'complete') continue;
            if (!row) {
                row = { ...compactEntry(entry), files: [], failures: [], formats: historyFormats(task.options) };
                task.records.push(row);
                rows.set(entry.id, row);
            }
            session.progress((entry.title || '对话') + ' (' + (i + 1) + '/' + entries.length + ')');
            const network = !entry.offlineOnly && !entry.readBody && !row.json;
            try {
                await exportRow(ctx, entry, row);
                if (network) ctx.fetched++; else ctx.reused++;
                // Once the required copy is safely stored, don't retain the scanned body for the whole run.
                delete entry.search;
                if ((row.json && ctx.out.root) || !row.failures.length) delete entry.readBody;
            } catch (error) {
                row.status = 'failed';
                row.error = describeError(error);
                stopOnFailure(ctx, error);
                if (['QuotaExceededError', 'NotAllowedError', 'NoModificationAllowedError'].includes(error.name)) {
                    task.stopped = '写入受阻，' + row.error;
                }
            }
            if (session.cancelled) task.stopped ||= '已停止';
            await checkpoint(ctx);
            if (network && i < entries.length - 1 && !task.stopped) await sleep(jitter());
        }
        // A later branch may have supplied a missing file. Resolve these locally, without a second network pass.
        if (task.stopped || session.cancelled) return;
        ctx.localPass = true;
        for (const entry of entries) {
            const row = rows.get(entry.id);
            if (!row?.failures.some(f => f.origin && ctx.donors.has(f.origin))) continue;
            if (!entry.readBody && !(ctx.out.root && row.json)) continue;
            if (session.cancelled) break;
            try {
                await exportRow(ctx, entry, row);
                await checkpoint(ctx);
            } catch (error) {
                row.status = 'failed';
                row.error = describeError(error);
                stopOnFailure(ctx, error);
                await checkpoint(ctx);
                if (task.stopped) break;
            }
        }
    }

    async function runExport(options, entries, root, resume = null, finishOnly = false) {
        if (activeExport) return showNotice('已有任务正在运行');
        const btn = getExportButton();
        const session = createTaskSession(text => {
            setFabStatus(btn, text);
            showTaskProgress(text);
        });
        activeExport = session;
        const account = options.account;
        const started = Date.now();
        const task = resume || { schema: 'exporter-task-v2', folder: root?.name, options: taskOptions(options),
            records: [], warnings: options.warnings || [], source: options.source, skipped: options.skipped || 0 };
        let success = false;
        try {
            if (!root && typeof JSZip === 'undefined') throw new Error('ZIP 组件未加载，请刷新页面或选择目录保存');
            const out = createOutput(root);
            const ctx = { session, out, account, task, messages: new Map(), donors: new Map(), started,
                networkMisses: 0, reused: 0, fetched: 0, hasJournal: !!options.hasJournal };
            task.stopped = '';
            task.finished = false;
            session.progress('正在准备导出…');
            if (options.online && !finishOnly && !await ensureAccessToken()) throw new Error(ACCESS_TOKEN_HINT);
            if (!entries) {
                const listing = await collectConversationEntries({ mode: options.mode, accountId: account, session });
                entries = listing.entries;
                task.warnings = listing.problems.map(item => describeError(item.error));
                if (options.incremental) {
                    const history = loadExportHistory(account);
                    entries = entries.filter(e => exportStatusOf(e, history, historyFormats(options)) !== 'exported');
                    task.skipped = listing.entries.length - entries.length;
                }
            }
            if (!entries.length) {
                showExportResult({ title: task.skipped ? '已确认保存的对话均无变化' : '没有可导出的对话',
                    message: task.warnings.join('\n') || '请调整选择范围。' });
                return;
            }
            if (resume) {
                session.progress('正在核对已有文件…');
                await restoreFiles(ctx);
            } else {
                task.accountHash = await hash(String(account || 'default'));
                task.entries = entries.map(compactEntry);
                await checkpoint(ctx);
            }
            if (!finishOnly) await processEntries(ctx, entries);
            if (finishOnly) {
                for (const row of task.records) {
                    if (row.json || row.status !== 'writing' || !row.metrics) continue;
                    if (task.options.formats.includes('json') || (task.options.formats.includes('md') && !row.md) ||
                        (task.options.formats.some(k => ['agent','reader'].includes(k)) && !row.reading)) continue;
                    row.status = 'partial';
                }
                // Rebuild the index and any interrupted Markdown from verified local JSON only.
                for (const row of task.records) {
                    if (!row.json || row.status === 'complete') continue;
                    const body = assertBody(JSON.parse(new TextDecoder().decode(await out.get(row.json))), row.id);
                    const analysis = await analyseBody(body);
                    row.metrics = analysis.metrics;
                    row.expected = analysis.refs.filter(ref => task.options.formats.includes(categoryOf(ref))).length;
                    row.pending = Math.max(0, row.expected - row.files.length - row.failures.length);
                    row.status = row.pending || row.failures.length ? 'partial' : 'complete';
                    if (task.options.formats.includes('md')) await saveText(out, row, 'md',
                        '对话正文/' + row.base + '.md', convertConversationToMarkdown(body, attachmentResult(row)));
                }
                task.stopped = '仅整理已保存的内容';
            }
            session.finalizing = true;
            session.progress('正在整理正文和文件目录…');
            const result = await finishOutput(ctx);
            const historyAllowed = !task.source && !finishOnly && result.good > 0;
            let message = result.summary;
            if (task.stopped) message += '\n' + task.stopped;
            if (task.warnings.length) message += '\n有读取警告，详见导出结果.md';
            if (root) {
                if (historyAllowed) {
                    try { saveExportHistory(account, task.records); }
                    catch { message += '\n浏览器未能保存增量历史'; }
                }
                message += '\n已写入 ' + root.name;
            } else {
                let last = -1;
                const blob = await out.zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }, meta => {
                    const percent = Math.floor(meta.percent);
                    if (percent !== last) session.progress('正在打包 ZIP (' + percent + '/100)');
                    last = percent;
                });
                downloadFile(blob, buildZipFilename({ mode: options.mode, workspaceId: null, selected: options.selected, incremental: options.incremental }));
                message += historyAllowed ? '\n请在浏览器下载完成后确认保存。' : '\n已发起 ZIP 下载。';
            }
            message += '\n本轮用时 ' + Math.ceil((Date.now() - started) / 1000) + ' 秒';
            success = task.finished && !task.warnings.length;
            showExportResult({ tone: success ? 'ok' : 'warn', title: success ? (root ? '已保存' : '压缩包已生成') : '部分完成 · 请查看结果', message });
            if (!root && historyAllowed) confirmDownload(account,
                task.records.map(({ id, time, status, formats }) => ({ id, time, status, formats })));
        } catch (error) {
            showExportResult({ tone: 'error', title: session.cancelled ? '已停止' : '导出中断',
                message: describeError(error) + (root && task.entries ? '\n可从「继续目录任务」重新打开 ' + root.name : '') });
        } finally {
            activeExport = null;
            setFabStatus(btn, success ? '完成' : '已停止', success ? 'done' : 'error');
            setTimeout(() => { if (!activeExport) setFabStatus(btn, EXPORT_BUTTON_LABEL); }, 3000);
        }
    }

    async function resumeDirectory(account, requestFile) {
        const root = await window.showDirectoryPicker({ mode: 'readwrite' });
        const task = JSON.parse(new TextDecoder().decode(await directoryBytes(root, taskName)));
        if (task.schema !== 'exporter-task-v2' || task.folder !== root.name || !root.name.startsWith('ChatGPT-') ||
            !Array.isArray(task.entries) || !task.entries.every(e => typeof e.id === 'string' && /^[\w-]{1,170}$/.test(e.id)) ||
            !Array.isArray(task.warnings) || !Array.isArray(task.options?.formats) || !task.options.formats.length ||
            !Array.isArray(task.records) || new Set(task.entries.map(e => e.id)).size !== task.entries.length ||
            new Set(task.records.map(e => e.id)).size !== task.records.length || !task.options.formats.every(key => Object.hasOwn(formatNames, key))) {
            throw new Error('请选择本工具生成的 ChatGPT 任务子目录');
        }
        const journal = await loadJournal(root, task);
        for (const row of task.records) {
            if (!task.entries.some(e => e.id === row.id) || !Array.isArray(row.files) || !Array.isArray(row.failures)) {
                throw new Error('任务进度记录不完整');
            }
            if (row.base && checkPath(row.base).includes('/')) throw new Error('任务中的文件名无效');
            for (const [field, expected] of Object.entries({
                json: '原始数据/' + row.base + '.json', md: '对话正文/' + row.base + '.md',
                reading: '阅读数据/' + row.base + '.json', agent: 'AgentV2/' + row.base + '.json'
            })) {
                if (row[field] && row[field] !== expected) throw new Error('任务文件与目录不匹配');
            }
            for (const file of row.files) {
                if (!/^(上传文件|生成文件\/(文档|图片))\/[^/]+$/.test(checkPath(file.path)) ||
                    !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('任务中的附件引用无效');
            }
            row.formats = historyFormats(task.options);
        }
        const complete = task.records.filter(r => r.status === 'complete').length;
        const bodies = task.records.filter(row => row.json || row.md || row.reading).length;
        const incomplete = task.records.filter(row => row.pending || row.failures.length).length;
        const modal = openModal({ labelledBy: 'gre-resume-title', onRequestClose: () => modal.close() });
        modal.dialog.innerHTML = `<div class="gre-head"><h2 id="gre-resume-title">继续目录任务</h2></div>
            <div class="gre-body"><p>${escapeHtml(root.name)}</p><p>共 ${task.entries.length} 个对话，上次完整 ${complete} 个。<br>已保存正文 ${bodies} 个 · 有缺件 ${incomplete} 个。</p>
            <p class="gre-count">${task.source ? '继续修复需重新选择原 ZIP。' : ''}${task.options.online ? '继续时会从原工作区补取缺失内容。' : '只读取本地材料。'}</p>
            <div role="alert" class="gre-error"></div></div><div class="gre-foot">
            <button class="gre-link" data-resume="discard">放弃任务</button>
            <button class="gre-btn" data-resume="save">整理已有内容</button>
            <button class="gre-btn gre-btn-primary" data-resume="go">继续导出</button></div>`;
        modal.dialog.querySelector('[data-resume=go]').focus();
        for (const button of modal.dialog.querySelectorAll('[data-resume]')) button.onclick = async () => {
            const action = button.dataset.resume;
            const buttons = modal.dialog.querySelectorAll('[data-resume]');
            for (const b of buttons) b.disabled = true;
            const original = button.textContent;
            try {
                if (action === 'discard') {
                    if (!confirm('移除任务进度？已写入的正文和附件会保留。')) return;
                    if (journal) await root.removeEntry(activeRowName);
                    await root.removeEntry(taskName);
                    rememberTask(task, true);
                    modal.close();
                    return;
                }
                const file = task.source && action === 'go' ? await requestFile() : null;
                if (action === 'go' && task.options.online && task.accountHash !== await hash(String(account || 'default'))) {
                    throw new Error('请切换到原来的账号和工作区');
                }
                let old = new Map();
                if (task.source && action === 'go') {
                    if (!file || file.size !== task.source.size || file.name !== task.source.name || await sourceIdentity(file) !== task.source.fingerprint) {
                        throw new Error('所选 ZIP 与原任务不匹配');
                    }
                    const backup = await listBackup(file, createTaskSession(text => { button.textContent = text; }));
                    old = new Map(backup.entries.map(item => [item.id, item]));
                }
                if (!modal.dialog.isConnected) return;
                const entries = task.entries.map(e => ({ ...e, ...old.get(e.id), offlineOnly: !task.options.online }));
                modal.close();
                await runExport({ ...task.options, account, hasJournal: journal }, entries, root, task, action === 'save');
            } catch (error) { modal.dialog.querySelector('.gre-error').textContent = describeError(error); }
            finally {
                button.textContent = original;
                for (const b of buttons) b.disabled = false;
            }
        };
    }

    async function sourceIdentity(file) {
        return hash(new Uint8Array(await file.slice(Math.max(0, file.size - 1024 * 1024)).arrayBuffer()));
    }

    // This function is serialized into the standalone HTML. It uses only local data and DOM text nodes.
    function readerRuntime() {
        const $ = id => document.getElementById(id);
        const { library, report } = JSON.parse($('library').textContent);
        let current = library[0];
        let query = '';
        const el = (tag, value, parent, cls) => {
            const node = document.createElement(tag);
            if (value != null) node.textContent = value;
            if (cls) node.className = cls;
            parent.append(node);
            return node;
        };
        const date = epoch => epoch ? new Date(epoch * 1000).toLocaleDateString() : '日期未知';
        const fileLink = (parent, path, name, download) => {
            if (!path || /(^\/|[\\:])/.test(path) || path.split('/').includes('..')) return;
            const link = el('a', name, parent);
            link.href = path.split('/').map(encodeURIComponent).join('/');
            if (download) link.download = name;
            return link;
        };
        function show() {
            const main = $('main');
            main.replaceChildren();
            main.scrollTop = 0;
            if (!current) { el('h2', '导出结果', main); el('pre', report, main); return; }
            const row = current;
            el('small', [date(row.time), row.projectTitle, row.sharedTurns ? '共享 ' + row.sharedTurns + ' 轮' : '',
                row.status === 'partial' ? '有缺件' : ''].filter(Boolean).join('  ·  '), main);
            el('h1', row.title, main);
            const actions = el('div', null, main, 'links');
            if (row.md) fileLink(actions, row.md, 'Markdown');
            if (row.json) fileLink(actions, row.json, '原始 JSON');
            if (row.agent) fileLink(actions, row.agent, 'AgentV2');
            const all = row.files.length + row.failures.length + (row.pending || 0);
            if (all) {
                const button = el('button', '附件 ' + all, actions);
                button.onclick = () => $('assets').scrollIntoView();
            }
            for (const [i, msg] of row.messages.entries()) {
                if ($('mine').checked && msg.role !== 'user') continue;
                if ($('fresh').checked && row.shared[i]) continue;
                const box = el('section', null, main, msg.role === 'user' ? 'user' : 'assistant');
                box.id = 'm-' + i;
                el('strong', (msg.role === 'user' ? '我' : 'ChatGPT') + (row.shared[i] ? '  ·  共享历史' : ''), box);
                const content = el('pre', null, box);
                const raw = msg.content;
                const at = query ? raw.toLowerCase().indexOf(query) : -1;
                if (at < 0) content.textContent = raw;
                else {
                    content.append(raw.slice(0, at));
                    el('mark', raw.slice(at, at + query.length), content);
                    content.append(raw.slice(at + query.length));
                }
                for (const f of row.files.filter(f => f.messageId === msg.messageId)) fileLink(box, f.path, f.name, true);
                for (const f of row.failures.filter(f => f.messageId === msg.messageId)) el('p', '缺件 · ' + f.name + ' · ' + f.error, box, 'warn');
                for (const note of msg.footnotes || []) el('small', '[' + note.index + '] ' + note.url, box);
            }
            if (!main.querySelector('section')) el('p', '当前筛选下没有可见消息。', main);
            if (all) {
                el('h2', '附件与缺失记录', main).id = 'assets';
                for (const f of row.files) {
                    const line = el('p', null, main);
                    fileLink(line, f.path, f.name, true);
                    el('small', (f.via === 'shared' ? '跨对话恢复 · ' : '') + (f.size / 1024).toFixed(1) + ' KiB', line);
                }
                for (const f of row.failures) el('p', f.name + ' · ' + f.error, main, 'warn');
                if (row.pending) el('p', '另有 ' + row.pending + ' 个附件待处理', main, 'warn');
            }
            main.querySelector('mark')?.scrollIntoView({ block: 'center' });
        }
        function list(findFirst = false) {
            const rows = library.filter(row => (!query || row.title.toLowerCase().includes(query) ||
                row.messages.some((m, i) => (!$('mine').checked || m.role === 'user') &&
                    (!$('fresh').checked || !row.shared[i]) && m.content.toLowerCase().includes(query))) &&
                (!$('issues').checked || row.status === 'partial'));
            rows.sort((a, b) => ($('order').value === 'old' ? 1 : -1) * (a.time - b.time));
            $('count').textContent = rows.length + ' 个对话';
            if (findFirst && !rows.includes(current)) current = rows[0];
            $('nav').replaceChildren();
            for (const row of rows) {
                const btn = el('button', null, $('nav'), row === current ? 'active' : '');
                el('b', row.title, btn);
                el('small', date(row.time) + '  ·  ' + row.turns + ' 轮' + (row.status === 'partial' ? '  ·  缺件' : ''), btn);
                btn.onclick = () => { current = row; list(); show(); };
            }
        }
        $('report').onclick = () => { current = null; list(); show(); };
        let timer;
        $('search').oninput = () => {
            clearTimeout(timer);
            timer = setTimeout(() => { query = $('search').value.trim().toLowerCase(); list(true); show(); }, 160);
        };
        for (const id of ['order', 'mine', 'fresh', 'issues']) $(id).onchange = () => { list(true); show(); };
        list(true);
        show();
    }

    function buildReader(library, summary, report) {
        const data = JSON.stringify({ library, report }).replace(/</g, '\\u003c');
        return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>对话收藏 · 离线阅读</title><style>
*{box-sizing:border-box}body{margin:0;font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif;color:#202b2b;background:#fdfdfb}
body{display:grid;grid-template-columns:clamp(270px,26vw,370px) 1fr;height:100dvh}
aside{display:flex;flex-direction:column;min-height:0;background:#f2f4f1;border-right:1px solid #dee5e1;padding:24px 16px 0}
h1,h2,p{margin:0 0 .65em}h1{line-height:1.35;letter-spacing:-.03em;font-size:clamp(22px,2.6vw,34px)}
header{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}header b{font-size:19px}
button,input,select{font:inherit;color:inherit;border:1px solid #d7dfd8;border-radius:9px;background:#fff;padding:6px 10px}
button,select,label{cursor:pointer}input[type=checkbox]{accent-color:#176c5c}#search{width:100%;padding:10px 12px}
nav{overflow:auto;min-height:0;margin:10px -6px 0;padding:0 6px}nav button{width:100%;text-align:left;background:none;border:0;padding:12px;margin-bottom:3px}
nav b{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:550}button:hover,nav .active{background:#dcebe4;color:#124e40}
small{display:block;color:#64726e;font-size:13px;overflow-wrap:anywhere}.filters,.links{display:flex;gap:8px 14px;flex-wrap:wrap;align-items:center;font-size:13px;margin:10px 0}
main{overflow:auto;min-width:0;padding:clamp(20px,5vw,70px) max(5%,calc((100% - 790px)/2));overflow-wrap:anywhere}
main>small{margin-bottom:8px}.links{margin-bottom:30px}section{padding:18px 0;margin-bottom:10px}.user{background:#eef5f1;padding:18px 22px;border-radius:15px}
strong{font-size:13px;color:#246858}pre{font:inherit;line-height:1.8;white-space:pre-wrap;overflow-wrap:anywhere;margin:8px 0}
a{color:#146b59;display:inline-block;margin:0 12px 2px 0;text-underline-offset:3px}.warn{color:#a94624}mark{background:#ffe6a6}
@media(max-width:700px){body{grid-template-columns:1fr;grid-template-rows:39dvh 1fr}aside{padding:10px 12px}aside>small{display:none}nav{margin-top:0}header,.filters{margin:2px 0}main{padding:18px}}
</style></head><body><aside><header><b>对话收藏</b><button id="report">导出结果</button></header>
<small>${escapeHtml(summary)}</small><input id="search" type="search" placeholder="搜索标题和正文" aria-label="搜索标题和正文">
<div class="filters"><select id="order" aria-label="时间排序"><option value="new">最近更新</option><option value="old">最早更新</option></select><span id="count"></span>
<label><input type="checkbox" id="mine">只看我</label><label><input type="checkbox" id="fresh">隐藏共享历史</label><label><input type="checkbox" id="issues">仅缺件</label></div>
<nav id="nav"></nav></aside><main id="main"></main><script type="application/json" id="library">${data}</script>
<script>(${readerRuntime.toString()})();</script></body></html>`;
    }


    // --- API 调用函数 ---
    const RATE_LIMIT_RETRY_DELAYS = [15000, 30000, 60000];
    const MAX_RETRY_AFTER_MS = 120000;

    // 401（登录失效）和 429（限流）在重试后仍失败时，会让后续每个请求同样失败，批量导出应停止。
    function createHttpError(message, status) {
        const error = new Error(message);
        error.status = status;
        error.stopsBatch = status === 401 || status === 429;
        return error;
    }

    function describeHttpFailure(label, status) {
        if (status === 429) {
            return `${label}：官方接口限流 (429)，重试后仍未恢复。请等待几分钟后再试，或减少单次导出的对话数量。`;
        }
        if (status === 401) {
            return `${label}：登录状态已失效 (401)，请刷新页面后重试。`;
        }
        return `${label} (${status})`;
    }

    function retryAfterMs(response) {
        const header = response.headers?.get?.('retry-after');
        if (header == null || header === '') return null;
        const seconds = Number(header);
        const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
        return Number.isFinite(ms) ? Math.max(ms, 0) : null;
    }

    async function fetchWithTimeout(path, init, session) {
        const signal = AbortSignal.timeout(120000);
        const signals = session?.controller ? AbortSignal.any([signal, session.controller.signal]) : signal;
        try {
            return await fetch(path, { ...init, signal: signals });
        } catch (error) {
            session?.throwIfCancelled();
            if (error?.name === 'TypeError') error.network = true;
            throw error;
        }
    }

    async function apiFetch(path, { accountId = null, session = null, label = '请求失败', init = {} } = {}) {
        const deviceId = getOaiDeviceId();
        if (!deviceId) {
            const error = new Error('无法获取 oai-device-id，请确保已登录并刷新页面。');
            error.stopsBatch = true;
            throw error;
        }
        let tokenRefreshed = false;
        let rateLimitRetries = 0;
        for (;;) {
            session?.throwIfCancelled();
            const headers = {
                ...(init.headers || {}),
                'Authorization': `Bearer ${accessToken}`,
                'oai-device-id': deviceId
            };
            if (accountId) headers['ChatGPT-Account-Id'] = accountId;
            const response = await fetchWithTimeout(path, { ...init, headers }, session);
            if (response.ok) return response;

            if (response.status === 401 && !tokenRefreshed) {
                tokenRefreshed = true;
                if (await ensureAccessToken({ forceRefresh: true })) continue;
            }
            if (response.status === 429 && rateLimitRetries < RATE_LIMIT_RETRY_DELAYS.length) {
                const delay = retryAfterMs(response) ?? RATE_LIMIT_RETRY_DELAYS[rateLimitRetries];
                if (delay > MAX_RETRY_AFTER_MS) throw createHttpError(`限流要求等待 ${Math.ceil(delay / 1000)} 秒，请稍后继续`, 429);
                rateLimitRetries++;
                if (session) {
                    await session.wait(delay, seconds => `接口限流，${seconds} 秒后重试…`);
                } else {
                    await sleep(delay);
                }
                continue;
            }
            throw createHttpError(describeHttpFailure(label, response.status), response.status);
        }
    }

    function normalizeProjectSpaceItem(item) {
        const rawGizmo = item?.gizmo?.gizmo || item?.gizmo || item;
        const display = rawGizmo?.display || item?.gizmo?.display || item?.display;
        const id = rawGizmo?.id || item?.gizmo?.id || item?.id;
        const title = display?.name || rawGizmo?.name || 'Untitled Project';
        if (!id) return null;
        return {
            id,
            title,
            conversations: item?.conversations?.items || []
        };
    }

    function resolveWorkspaceId(workspaceId) {
        if (workspaceId) return workspaceId;
        const match = document.cookie.match(/(?:^|; )_account=([^;]+)/);
        if (match?.[1]) return match[1];
        const detectedIds = detectAllWorkspaceIds();
        return detectedIds.length > 0 ? detectedIds[0] : null;
    }

    function upsertConversationEntry(map, item, extra = {}) {
        if (!item?.id) return;
        const create_time = normalizeEpochSeconds(item.create_time || 0);
        const update_time = normalizeEpochSeconds(item.update_time || item.create_time || 0);
        const entry = {
            id: item.id,
            title: item.title || 'Untitled Conversation',
            create_time,
            update_time,
            is_archived: item.is_archived ?? extra.is_archived ?? false,
            projectId: extra.projectId || null,
            projectTitle: extra.projectTitle || null
        };
        const existing = map.get(entry.id);
        if (!existing) {
            map.set(entry.id, entry);
            return;
        }
        if (!existing.projectTitle && entry.projectTitle) {
            existing.projectTitle = entry.projectTitle;
            existing.projectId = entry.projectId;
        }
        if (!existing.create_time && entry.create_time) {
            existing.create_time = entry.create_time;
        }
        existing.is_archived = existing.is_archived || entry.is_archived;
        if ((entry.update_time || 0) > (existing.update_time || 0)) {
            existing.update_time = entry.update_time;
        }
        if (existing.title === 'Untitled Conversation' && entry.title) {
            existing.title = entry.title;
        }
    }

    async function listProjects(accountId, session, query = {}) {
        const projects = new Map();
        const visited = new Set();
        let cursor = null;
        do {
            if (visited.has(cursor)) throw new Error('项目列表出现重复页，已停止读取该列表');
            visited.add(cursor);
            const params = new URLSearchParams({ limit: String(PROJECT_SIDEBAR_LIMIT) });
            if (query.conversationsPerGizmo !== undefined) {
                params.set('conversations_per_gizmo', String(query.conversationsPerGizmo));
            }
            if (query.ownedOnly !== undefined) {
                params.set('owned_only', query.ownedOnly ? 'true' : 'false');
            }
            if (cursor) params.set('cursor', cursor);
            const response = await apiFetch(`/backend-api/gizmos/snorlax/sidebar?${params}`, {
                accountId, session, label: '获取项目列表失败'
            });
            const data = await response.json();
            (data.items || []).forEach(item => {
                const project = normalizeProjectSpaceItem(item);
                if (project) projects.set(project.id, project);
            });
            cursor = data.cursor || null;
            if (cursor) await sleep(jitter());
        } while (cursor);
        return Array.from(projects.values());
    }

    async function listRootConversations(map, accountId, session, problems) {
        for (const isArchived of [false, true]) {
            let offset = 0;
            for (;;) {
                const query = `offset=${offset}&limit=${PAGE_LIMIT}&order=updated${isArchived ? '&is_archived=true' : ''}`;
                const response = await apiFetch(`/backend-api/conversations?${query}`, {
                    accountId, session, label: '获取对话列表失败'
                });
                const data = await response.json();
                const items = Array.isArray(data.items) ? data.items : [];
                const sizeBefore = map.size;
                items.forEach(item => upsertConversationEntry(map, item, { is_archived: isArchived }));
                offset += items.length;
                session?.progress(`正在读取对话列表，已找到 ${map.size} 个`);
                // 服务端可能把单页数量压到 PAGE_LIMIT 以下：有 total 时以 total 为准，否则翻到空页为止；
                // 一页里没有任何新对话时也停止，防止接口忽略 offset 导致死循环。
                const reachedEnd = items.length === 0
                    || map.size === sizeBefore
                    || (Number.isFinite(data.total) && offset >= data.total);
                if (reachedEnd) {
                    if (Number.isFinite(data.total) && offset < data.total) {
                        problems.push({ error: new Error('对话目录提前结束，可能还有未列出的对话') });
                    }
                    break;
                }
                await sleep(jitter());
            }
        }
    }

    // 返回 null 表示完整获取；返回 Error 表示只拿到了侧边栏里的预览对话。
    async function listProjectConversations(map, project, accountId, session) {
        const extra = { projectId: project.id, projectTitle: project.title };
        let cursor = '0';
        let fetchedAny = false;
        const visited = new Set();
        do {
            if (visited.has(cursor)) throw new Error('项目对话列表出现重复页，可能不完整');
            visited.add(cursor);
            let response;
            try {
                response = await apiFetch(`/backend-api/gizmos/${encodeURIComponent(project.id)}/conversations?cursor=${encodeURIComponent(cursor)}`, {
                    accountId, session, label: `获取项目「${project.title}」的对话列表失败`
                });
            } catch (error) {
                if (fetchedAny || error?.cancelled || error?.stopsBatch || !project.conversations?.length) throw error;
                project.conversations.forEach(item => upsertConversationEntry(map, item, extra));
                return new Error(`${error.message}，已改用侧边栏中的 ${project.conversations.length} 个预览对话`);
            }
            const data = await response.json();
            (data.items || []).forEach(item => upsertConversationEntry(map, item, extra));
            fetchedAny = true;
            cursor = data.cursor || null;
            if (cursor) await sleep(jitter());
        } while (cursor);
        return null;
    }

    // mode 为 'project' 时只列项目内对话，其余模式列出项目外和项目内的全部对话。
    // 单个项目失败只记入 problems，不影响其他项目；登录失效、限流或取消会直接抛出。
    async function collectConversationEntries({ mode, accountId, session = null }) {
        const map = new Map();
        const problems = [];
        if (mode !== 'project') {
            await listRootConversations(map, accountId, session, problems);
        }

        let projects = [];
        try {
            session?.progress('正在读取项目列表…');
            const query = mode === 'team' ? {} : { conversationsPerGizmo: PROJECT_SIDEBAR_PREVIEW, ownedOnly: true };
            projects = await listProjects(accountId, session, query);
        } catch (error) {
            if (mode === 'project' || error?.stopsBatch || error?.cancelled) throw error;
            problems.push({ folder: null, error });
        }

        for (const project of projects) {
            session?.progress(`正在读取项目「${project.title}」，已找到 ${map.size} 个`);
            try {
                const warning = await listProjectConversations(map, project, accountId, session);
                if (warning) problems.push({ folder: project.title, error: warning });
            } catch (error) {
                if (error?.stopsBatch || error?.cancelled) throw error;
                problems.push({ folder: project.title, error });
            }
        }

        const entries = Array.from(map.values())
            .sort((a, b) => (b.update_time || 0) - (a.update_time || 0));
        return { entries, problems };
    }

    async function getConversation(id, accountId, session = null) {
        if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error('对话 ID 格式无效');
        const response = await apiFetch(`/backend-api/conversation/${encodeURIComponent(id)}`, {
            accountId, session, label: `获取对话详情失败 conv ${id}`
        });
        const data = await response.json();
        if (data?.mapping && !data.conversation_id && !data.id) data.conversation_id = id;
        return assertBody(data, id);
    }
    // --- UI 相关函数 ---
    /**
     * [新增] 全面检测函数，返回所有找到的ID
     * @returns {string[]} - 返回包含所有唯一Workspace ID的数组
     */
    function detectAllWorkspaceIds() {
        const foundIds = new Set(capturedWorkspaceIds); // 从网络拦截的结果开始

        // 扫描 __NEXT_DATA__
        try {
            const data = JSON.parse(document.getElementById('__NEXT_DATA__').textContent);
            // 遍历所有账户信息
            const accounts = data?.props?.pageProps?.user?.accounts;
            if (accounts) {
                Object.values(accounts).forEach(acc => {
                    if (acc?.account?.id) {
                        foundIds.add(acc.account.id);
                    }
                });
            }
        } catch (e) {}

        // 扫描 localStorage
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key && (key.includes('account') || key.includes('workspace'))) {
                    const value = localStorage.getItem(key);
                    if (value && /^[a-z0-9]{2,}-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value.replace(/"/g, ''))) {
                         const extractedId = value.match(/ws-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i);
                         if(extractedId) foundIds.add(extractedId[0]);
                    } else if (value && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value.replace(/"/g, ''))) {
                         foundIds.add(value.replace(/"/g, ''));
                    }
                }
            }
        } catch(e) {}

        return Array.from(foundIds);
    }

    const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);

    const ICONS = {
        close: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    };

    // Keep native controls keyboard-accessible while overriding the host page reset.
    function ensureUiStyle() {
        if (document.getElementById('gre-ui-style')) return;
        const style = document.createElement('style');
        style.id = 'gre-ui-style';
        style.textContent = `
.gre-theme {
    --gre-bg: #fff; --gre-elev: #fff; --gre-fg: #0d0d0d; --gre-muted: #5d5d5d; --gre-faint: #8f8f8f;
    --gre-line: rgba(13, 13, 13, .1); --gre-line-strong: rgba(13, 13, 13, .2); --gre-hover: rgba(13, 13, 13, .05);
    --gre-ink: #0d0d0d; --gre-ink-fg: #fff; --gre-danger: #d93025;
    --gre-shadow: 0 1px 2px rgba(0, 0, 0, .06), 0 10px 30px rgba(0, 0, 0, .12);
    font-family: ui-sans-serif, -apple-system, system-ui, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 14px; line-height: 1.5; color: var(--gre-fg); color-scheme: light;
    -webkit-font-smoothing: antialiased;
}
html.dark .gre-theme {
    --gre-bg: #2f2f2f; --gre-elev: #383838; --gre-fg: #ececec; --gre-muted: #b4b4b4; --gre-faint: #8e8e8e;
    --gre-line: rgba(255, 255, 255, .1); --gre-line-strong: rgba(255, 255, 255, .22); --gre-hover: rgba(255, 255, 255, .07);
    --gre-ink: #ececec; --gre-ink-fg: #0d0d0d; --gre-danger: #ff7b72;
    --gre-shadow: 0 1px 2px rgba(0, 0, 0, .3), 0 12px 32px rgba(0, 0, 0, .45);
    color-scheme: dark;
}
.gre-theme *, .gre-theme *::before, .gre-theme *::after { box-sizing: border-box; }
.gre-theme [hidden] { display: none !important; }
/* :where() 不增加优先级，组件自己的 class 规则才能覆盖这些基础样式 */
:where(.gre-theme) button { margin: 0; font: inherit; color: inherit; }
:where(.gre-theme) svg { display: block; flex: none; }
.gre-theme :focus-visible { outline: 2px solid var(--gre-ink); outline-offset: 2px; }
.gre-theme .gre-input:focus-visible { outline: none; }

.gre-overlay {
    position: fixed; inset: 0; z-index: 99998; padding: 16px;
    display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, .4);
}
html.dark .gre-overlay { background: rgba(0, 0, 0, .6); }
.gre-dialog {
    position: relative; display: flex; flex-direction: column; width: 100%; max-width: 400px;
    max-height: calc(100vh - 32px); background: var(--gre-bg); border-radius: 16px; box-shadow: var(--gre-shadow);
}
html.dark .gre-dialog { box-shadow: var(--gre-shadow), inset 0 0 0 1px var(--gre-line); }
.gre-dialog.gre-wide { max-width: 680px; height: min(760px, calc(100vh - 32px)); }
.gre-head { display: flex; align-items: center; gap: 10px; padding: 18px 20px 14px; }
.gre-head h2 { margin: 0; font-size: 17px; font-weight: 600; line-height: 1.3; color: var(--gre-fg); }
.gre-sub { color: var(--gre-faint); font-size: 13px; }
.gre-icon-btn {
    display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; margin: -6px -8px -6px auto;
    padding: 0; border: 0; border-radius: 8px; background: transparent; color: var(--gre-muted); cursor: pointer;
}
.gre-icon-btn:hover { background: var(--gre-hover); color: var(--gre-fg); }
.gre-body { padding: 0 20px 4px; }
.gre-foot { display: flex; align-items: center; gap: 8px; padding: 16px 20px 18px; }
.gre-foot.gre-divided { border-top: 1px solid var(--gre-line); padding-top: 14px; }
.gre-spacer { flex: 1; }

.gre-btn {
    display: inline-flex; align-items: center; justify-content: center; height: 36px; padding: 0 16px;
    border: 1px solid var(--gre-line-strong); border-radius: 999px; background: transparent;
    color: var(--gre-fg); font-size: 14px; font-weight: 500; white-space: nowrap; cursor: pointer;
    transition: background-color .15s, opacity .15s;
}
.gre-btn:hover:not(:disabled) { background: var(--gre-hover); }
.gre-btn:disabled { opacity: .35; cursor: default; }
.gre-btn-primary { border-color: transparent; background: var(--gre-ink); color: var(--gre-ink-fg); }
.gre-btn-primary:hover:not(:disabled) { background: var(--gre-ink); opacity: .85; }
.gre-btn-ghost { border-color: transparent; }
.gre-link {
    padding: 0; border: 0; background: transparent; color: var(--gre-muted); font-size: 13px; cursor: pointer;
    text-decoration: underline; text-decoration-color: var(--gre-line-strong); text-underline-offset: 3px;
}
.gre-link:hover:not(:disabled) { color: var(--gre-fg); }
.gre-link:disabled { text-decoration: none; cursor: default; }

.gre-listhead { display: flex; align-items: center; gap: 12px; margin-top: 14px; padding: 10px 20px; border-top: 1px solid var(--gre-line); border-bottom: 1px solid var(--gre-line); }
.gre-count { color: var(--gre-muted); font-size: 13px; }
.gre-count.gre-error { color: var(--gre-danger); }
.gre-listhead .gre-link { margin-left: auto; }
.gre-list { flex: 1; min-height: 120px; overflow: auto; padding: 4px 8px; }
.gre-item-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gre-item-meta { margin-top: 1px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--gre-faint); font-size: 12px; }
.gre-empty { padding: 48px 12px; text-align: center; color: var(--gre-faint); }
.gre-more { display: flex; margin: 8px auto; height: 30px; font-size: 13px; }
.gre-error { color: var(--gre-danger); font-size: 13px; }

#gre-task-panel {
    position: fixed; right: 16px; bottom: 16px; z-index: 99999; width: min(340px, calc(100vw - 32px));
    padding: 14px 16px; border: 1px solid var(--gre-line); border-radius: 14px; background: var(--gre-bg); box-shadow: var(--gre-shadow);
}
#gre-task-panel.gre-attention { animation: gre-attention .45s ease 2; }
@keyframes gre-attention { 50% { box-shadow: 0 0 0 3px var(--gre-ink), var(--gre-shadow); } }
.gre-task-head { display: flex; align-items: center; gap: 8px; min-height: 22px; }
.gre-task-title { font-weight: 600; }
#gre-task-panel[data-tone="error"] .gre-task-title { color: var(--gre-danger); }
.gre-task-count { margin-left: auto; color: var(--gre-muted); font-size: 13px; font-variant-numeric: tabular-nums; }
.gre-task-close { width: 28px; height: 28px; }
.gre-task-body { margin-top: 2px; max-height: 40vh; overflow: auto; color: var(--gre-muted); font-size: 13px; white-space: pre-wrap; word-break: break-word; }
.gre-progress-bar { height: 4px; margin-top: 12px; overflow: hidden; border-radius: 999px; background: var(--gre-hover); }
.gre-progress-bar > span { display: block; width: 0; height: 100%; border-radius: inherit; background: var(--gre-ink); transition: width .2s; }
.gre-task-actions { display: flex; justify-content: flex-end; margin-top: 12px; }
.gre-task-actions .gre-btn { height: 30px; padding: 0 14px; font-size: 13px; }
#gre-toast {
    position: fixed; left: 50%; bottom: 24px; z-index: 100000; max-width: calc(100vw - 32px); transform: translateX(-50%);
    padding: 10px 16px; border-radius: 12px; background: var(--gre-ink); color: var(--gre-ink-fg); font-size: 13px; box-shadow: var(--gre-shadow);
}
@media (max-width: 560px) {
    .gre-dialog.gre-wide { height: calc(100vh - 32px); }
    .gre-item-date { display: none; }
}
`;
        style.textContent += pickerStyle;
        document.head.appendChild(style);
    }

    function openModal({ wide = false, labelledBy = null, onRequestClose }) {
        ensureUiStyle();
        const existing = document.getElementById('export-dialog-overlay');
        if (existing) existing.__greClose ? existing.__greClose() : existing.remove();

        const overlay = document.createElement('div');
        overlay.id = 'export-dialog-overlay';
        overlay.className = 'gre-theme gre-overlay';
        const dialog = document.createElement('div');
        dialog.id = 'export-dialog';
        dialog.className = wide ? 'gre-dialog gre-wide' : 'gre-dialog';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        if (labelledBy) dialog.setAttribute('aria-labelledby', labelledBy);
        overlay.appendChild(dialog);

        let pressedOnOverlay = false;
        overlay.addEventListener('mousedown', e => { pressedOnOverlay = e.target === overlay; });
        overlay.addEventListener('click', e => {
            if (pressedOnOverlay && e.target === overlay) onRequestClose();
            pressedOnOverlay = false;
        });
        const onKeydown = e => {
            if (e.key === 'Tab') {
                const focusable = [...dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), summary')]
                    .filter(el => el.getClientRects().length);
                if (!focusable.length) return;
                const start = focusable[0], end = focusable.at(-1);
                if (!dialog.contains(document.activeElement) || document.activeElement === (e.shiftKey ? start : end)) {
                    e.preventDefault();
                    (e.shiftKey ? end : start).focus();
                }
            }
            if (e.key !== 'Escape') return;
            e.stopPropagation();
            onRequestClose();
        };
        document.addEventListener('keydown', onKeydown, true);
        const previousFocus = document.activeElement;
        const close = () => {
            document.removeEventListener('keydown', onKeydown, true);
            overlay.remove();
            if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
        };
        overlay.__greClose = close;
        document.body.appendChild(overlay);
        return { overlay, dialog, close };
    }

    function taskPanelEl() {
        ensureUiStyle();
        let panel = document.getElementById('gre-task-panel');
        if (panel) return panel;
        panel = document.createElement('div');
        panel.id = 'gre-task-panel';
        panel.className = 'gre-theme';
        panel.setAttribute('role', 'status');
        panel.setAttribute('aria-live', 'polite');
        panel.innerHTML = `
            <div class="gre-task-head">
                <span class="gre-task-title"></span>
                <span class="gre-task-count"></span>
                <button type="button" class="gre-icon-btn gre-task-close" aria-label="关闭" hidden>${ICONS.close}</button>
            </div>
            <div class="gre-task-body"></div>
            <div class="gre-progress-bar" hidden><span></span></div>
            <div class="gre-task-actions" hidden><button type="button" class="gre-btn gre-task-stop">停止</button></div>`;
        panel.querySelector('.gre-task-close').onclick = () => panel.remove();
        panel.querySelector('.gre-task-stop').onclick = cancelActiveExport;
        document.body.appendChild(panel);
        return panel;
    }

    function highlightTaskPanel() {
        const panel = document.getElementById('gre-task-panel');
        if (!panel) return;
        panel.classList.remove('gre-attention');
        void panel.offsetWidth; // 重新触发动画
        panel.classList.add('gre-attention');
        panel.addEventListener('animationend', () => panel.classList.remove('gre-attention'), { once: true });
    }

    function showTaskProgress(text) {
        const panel = taskPanelEl();
        panel.querySelector('.gre-confirm')?.remove();
        panel.querySelector('.gre-task-stop').hidden = false;
        panel.dataset.state = 'progress';
        panel.dataset.tone = 'info';
        const progress = parseProgress(text);
        const packing = text.startsWith('正在打包');
        panel.querySelector('.gre-task-title').textContent = packing ? '正在打包' : '正在导出';
        panel.querySelector('.gre-task-count').textContent = !progress ? '' : packing ? `${progress.current}%` : `${progress.current} / ${progress.total}`;
        panel.querySelector('.gre-task-body').textContent = progress ? progress.label : text;
        const bar = panel.querySelector('.gre-progress-bar');
        bar.hidden = !progress;
        if (progress) bar.firstElementChild.style.width = `${progress.pct}%`;
        panel.querySelector('.gre-task-actions').hidden = false;
        const stop = panel.querySelector('.gre-task-stop');
        stop.disabled = Boolean(activeExport?.cancelled || activeExport?.finalizing);
        stop.textContent = activeExport?.finalizing ? '正在保存' : activeExport?.cancelled ? '正在停止…' : '停止并保存';
        panel.querySelector('.gre-task-close').hidden = true;
    }

    let toastTimer = null;
    function showNotice(message) {
        ensureUiStyle();
        let toast = document.getElementById('gre-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'gre-toast';
            toast.className = 'gre-theme';
            toast.setAttribute('role', 'alert');
            document.body.appendChild(toast);
        }
        toast.textContent = message;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toast.remove(), 6000);
    }

    const SPACE_LABELS = { personal: '个人空间', project: '项目空间', team: '团队空间' };
    const formatDate = value => {
        const seconds = normalizeEpochSeconds(value);
        return seconds ? new Date(seconds * 1000).toLocaleDateString() : '';
    };

    function referenceKey(ref) {
        return ref.kind === 'sandbox' ? `sandbox:${ref.messageId}:${ref.sandboxPath}` : `file:${ref.fileId}`;
    }

    const formatNames = {
        md: 'Markdown 正文', json: '原始 JSON', uploads: '我上传的文件',
        generated: '生成的文档和代码', images: '生成的图片', reader: '离线阅读器', agent: 'AgentV2 提炼数据'
    };
    const categoryOf = ref => ref.ownerRole === 'user' ? 'uploads' : ref.isImage ? 'images' : 'generated';
    const directoryOf = { uploads: '上传文件', generated: '生成文件/文档', images: '生成文件/图片' };
    const isNetworkError = error => error?.network === true || error?.name === 'TimeoutError';
    const describeError = error => String(error?.message || error).slice(0, 320);
    const compressed = async body => {
        const blob = new Blob([JSON.stringify(body)]);
        if (!globalThis.CompressionStream || !globalThis.DecompressionStream) return () => blob.text().then(JSON.parse);
        const data = await new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob();
        return () => new Response(data.stream().pipeThrough(new DecompressionStream('gzip'))).json();
    };

    async function analyseBody(body) {
        const nodes = getActiveConversationNodes(body);
        const messages = extractConversationMessages(body);
        const refs = collectVisibleAttachments(body);
        const prefix = [];
        const origins = new Map();
        const byMessage = new Map();
        for (const ref of refs) {
            if (!byMessage.has(ref.messageId)) byMessage.set(ref.messageId, []);
            byMessage.get(ref.messageId).push(ref);
        }
        const jobs = [];
        let automation = false;
        for (const node of nodes) {
            const m = node.message;
            if (!m) continue;
            if (m.metadata?.automation_id || m.metadata?.automation_title) automation = true;
            if (m.author?.role === 'user') prefix.push(m.id);
            if (!m.id || !m.create_time || !byMessage.has(m.id)) continue;
            const keyData = JSON.stringify([m.id, m.create_time, m.metadata?.parent_id || node.parent,
                m.content, prefix]);
            jobs.push(hash(keyData).then(signature => origins.set(m.id, signature)));
        }
        const keys = await Promise.all(messages.map((m, i) => hash(JSON.stringify([
            m.messageId && m.create_time ? m.messageId : [body.conversation_id || body.id, i], m.create_time, m.role, m.content
        ]))));
        await Promise.all(jobs);
        const attachmentKeys = refs.map(ref => {
            const origin = origins.get(ref.messageId);
            return origin && ref.kind === 'sandbox' ? origin + '|' + ref.sandboxPath : null;
        });
        const users = messages.filter(m => m.role === 'user');
        const lengths = messages.map(m => m.role === 'user' && !m.attachmentOnly ? lengthOf(m.content) : 0);
        const text = messages.map(m => m.content).join('\n');
        const userChars = lengths.reduce((a, b) => a + b, 0);
        const times = messages.map(m => normalizeEpochSeconds(m.create_time)).filter(Boolean);
        return {
            metrics: { turns: users.length, chars: lengthOf(text), bytes: utf8.encode(text).length,
                userChars, longest: lengths.reduce((a, b) => Math.max(a, b), 0),
                duration: times.length > 1 ? Math.max(0, times.at(-1) - times[0]) : 0,
                uploads: refs.filter(r => categoryOf(r) === 'uploads').length,
                generated: refs.filter(r => categoryOf(r) !== 'uploads').length,
                automation, keys, lengths, userIndices: messages.flatMap((m, i) => m.role === 'user' ? [i] : []),
                alternativeBranches: Object.values(body.mapping).filter(n => !n?.children?.length).length > 1,
                privateHint: body.is_do_not_remember === true },
            messages, refs, attachmentKeys
        };
    }

    // Pick a deterministic owner within the selected set. Unselected branches never suppress a selected message.
    function branchStats(entries) {
        const owners = new Map();
        const sorted = [...entries].sort((a, b) =>
            (normalizeEpochSeconds(a.create_time) || Infinity) - (normalizeEpochSeconds(b.create_time) || Infinity)
                || a.id.localeCompare(b.id));
        const result = new Map();
        for (const item of sorted) {
            const m = item.metrics;
            if (!m) continue;
            const shared = m.keys.map(key => {
                if (!owners.has(key)) owners.set(key, item.id);
                const id = owners.get(key);
                return id === item.id ? null : id;
            });
            const sharedTurns = m.userIndices.filter(i => shared[i]).length;
            for (const owner of new Set(shared.filter(Boolean))) result.get(owner)?.childIds.push(item.id);
            const first = shared.findIndex(id => !id);
            result.set(item.id, { shared, sharedTurns, branchAt: shared[0] ? first : 0,
                newChars: m.lengths.reduce((sum, n, i) => sum + (shared[i] ? 0 : n), 0),
                newTurns: m.turns - sharedTurns, childIds: [], parentIds: [...new Set(shared.filter(Boolean))] });
        }
        return result;
    }

    function suggestion(entry, shortLimit = 50) {
        if (entry.pinned) return '手动保留';
        const m = entry.metrics;
        if (!m || entry.missingBody) return '待统计';
        if (m.privateHint) return '有隐私标记，待判断';
        if (m.automation) return '自动任务，待判断';
        if (shortLimit > 0 && m.turns === 1 && m.userChars <= shortLimit && !m.uploads && !m.generated) return '建议排除';
        if (!m.turns || (entry.branch?.sharedTurns && !entry.branch.newChars)) return '待判断';
        return '建议保留';
    }

    async function readEntry(entry, account, session) {
        if (entry.readBody) return assertBody(await entry.readBody(), entry.id);
        if (entry.offlineOnly) throw new Error('备份未包含可用的原始 JSON');
        const body = await getConversation(entry.id, account, session);
        entry.readBody = await compressed(body);
        return body;
    }

    async function enrich(entry, body) {
        const analysis = await analyseBody(body);
        entry.metrics = analysis.metrics;
        entry.search = analysis.messages.map(m => m.content).join('\n').toLowerCase();
        entry.title = body.title?.trim() ? body.title : entry.title || '无标题';
        entry.create_time = body.create_time || entry.create_time;
        entry.update_time = body.update_time || entry.update_time;
        entry.is_archived = body.is_archived ?? entry.is_archived;
        entry.missingBody = false;
        entry.problem = '';
        return analysis;
    }

    function digestOfFile(data) {
        if (!data.byteLength) throw new Error('文件内容为空');
        return hash(data);
    }

    function addDonor(pool, key, source) {
        if (!key) return;
        const candidates = pool.get(key) || [];
        candidates.push(source);
        pool.set(key, candidates);
    }

    async function readDonor(pool, key, entryId) {
        const candidates = pool.get(key)?.filter(item => item.id !== entryId);
        if (!candidates?.length) return null;
        let match;
        for (const candidate of candidates) {
            if (match && candidate.sha256 === match.digest) continue;
            let data;
            try { data = await candidate.read(); } catch { continue; }
            if (!data?.length) continue;
            const digest = await hash(data);
            if (candidate.sha256 && digest !== candidate.sha256) continue;
            if (match && match.digest !== digest) return null;
            match = { digest, data, filename: candidate.name, from: candidate.id };
        }
        return match;
    }


    // 按中央目录定位成员。打开旧 ZIP 时只读取目录和正文，附件按选中范围读取。
    async function openBackup(file) {
        const tailOffset = Math.max(0, file.size - 65557);
        const tail = new DataView(await file.slice(tailOffset).arrayBuffer());
        let end = tail.byteLength - 22;
        while (end >= 0 && (tail.getUint32(end, true) !== 0x06054b50 ||
            end + 22 + tail.getUint16(end + 20, true) !== tail.byteLength)) end--;
        if (end < 0) throw new Error('找不到完整的 ZIP 目录');
        const start = tail.getUint32(end + 16, true);
        const length = tail.getUint32(end + 12, true);
        if (start + length > file.size || length > 64 * 1024 * 1024) throw new Error('不支持此 ZIP 目录');
        const directory = new Uint8Array(await file.slice(start, start + length).arrayBuffer());
        const view = new DataView(directory.buffer);
        const decoder = new TextDecoder();
        const members = new Map();
        for (let pos = 0; pos < length;) {
            if (view.getUint32(pos, true) !== 0x02014b50) throw new Error('ZIP 目录损坏');
            const nameLength = view.getUint16(pos + 28, true);
            const name = decoder.decode(directory.subarray(pos + 46, pos + 46 + nameLength));
            if (members.has(name)) throw new Error('ZIP 包含重名条目');
            members.set(name, { method: view.getUint16(pos + 10, true), compressed: view.getUint32(pos + 20, true),
                size: view.getUint32(pos + 24, true), offset: view.getUint32(pos + 42, true), crc: view.getUint32(pos + 16, true) });
            pos += 46 + nameLength + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true);
        }
        const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
            let n = i;
            for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
            return n;
        });
        async function read(name) {
            const member = members.get(name);
            if (!member || member.size > 512 * 1024 * 1024) throw new Error('备份条目缺失或超过单文件读取上限');
            const header = new DataView(await file.slice(member.offset, member.offset + 30).arrayBuffer());
            if (header.getUint32(0, true) !== 0x04034b50 || (header.getUint16(6, true) & 1)) throw new Error('ZIP 条目损坏或加密');
            const dataStart = member.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
            if (dataStart + member.compressed > start) throw new Error('条目超出数据范围');
            const slice = file.slice(dataStart, dataStart + member.compressed);
            let bytes;
            if (member.method === 0 && member.compressed === member.size) {
                bytes = new Uint8Array(await slice.arrayBuffer());
            } else if (member.method === 8) {
                const reader = slice.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
                bytes = new Uint8Array(member.size);
                let offset = 0;
                for (;;) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    if (offset + value.length > member.size) {
                        await reader.cancel();
                        throw new Error('条目超过声明长度');
                    }
                    bytes.set(value, offset);
                    offset += value.length;
                }
                if (offset !== member.size) throw new Error('条目长度不完整');
            } else throw new Error('不支持此压缩格式或条目长度异常');
            let crc = -1;
            for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
            if (bytes.length !== member.size || ((~crc) >>> 0) !== member.crc) throw new Error('备份文件校验失败');
            return bytes;
        }
        const json = async name => JSON.parse(decoder.decode(await read(name)));
        return { members, read, json };
    }

    function checkPath(path) {
        if (typeof path !== 'string' || !path || path.split('/').some(p =>
            !p || p === '.' || p === '..' || /[\\:*?"<>|\u0000-\u001f]|[. ]$/.test(p))) {
            throw new Error('文件路径无效');
        }
        return path;
    }

    function mapLegacyFiles(path, body, report, archive) {
        const saved = new Map();
        if (!report) return saved;
        const old = collectVisibleAttachments(body, true);
        const failed = new Set((report.failures || []).map(f => referenceKey({
            kind: f.kind, messageId: f.message_id, sandboxPath: f.sandbox_path, fileId: f.file_id
        })));
        const success = old.filter(ref => !failed.has(referenceKey(ref)));
        const files = report.downloaded || [];
        const aligned = success.length === files.length && files.every((f, i) =>
            f.kind === success[i].kind && f.messageId === success[i].messageId);
        for (const [i, f] of files.entries()) {
            const key = f.reference_key || (aligned ? referenceKey(success[i]) : null);
            if (!key || !f.name || /[\\/]/.test(f.name)) continue;
            const member = path.slice(0, -5) + '_files/' + f.name;
            if (archive.members.has(member)) saved.set(key, { name: f.name, member });
        }
        return saved;
    }

    async function listBackup(file, session) {
        const archive = await openBackup(file);
        const entries = new Map(), problems = [], donors = new Map();
        async function optional(name) {
            if (!archive.members.has(name)) return {};
            try {
                const result = await archive.json(name);
                if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('目录结构无效');
                for (const key of ['conversations','records','issues','unprocessed']) {
                    if (key in result && !Array.isArray(result[key])) {
                        if (key === 'conversations' && name === 'export-error-report.json') continue;
                        if (key === 'unprocessed' && result[key] === 0) { result[key] = []; continue; }
                        problems.push(name + ' · 已跳过异常字段 ' + key);
                        result[key] = [];
                    }
                    if (Array.isArray(result[key])) result[key] = result[key].filter(x => x && typeof x === 'object');
                }
                return result;
            }
            catch (error) { problems.push(name + ' 无法读取，' + describeError(error)); return {}; }
        }
        const manifest = await optional('备份清单.json');
        const attachments = await optional('attachment-export-report.json');
        const errors = await optional('export-error-report.json');
        const reports = new Map((attachments.conversations || []).map(r => [r.conversation_id, r]));
        const rows = new Map((manifest.records || []).map(row => [row.id, row]));
        const byPath = new Map([...rows.values()].filter(row => row.json).map(row => [row.json, row]));
        for (const path of archive.members.keys()) {
            if (!path.endsWith('.json') || path.split('/').some(part => part.endsWith('_files')) ||
                /^(AgentV2|生成文件|上传文件|阅读数据)\//.test(path)) continue;
            const expected = byPath.get(path);
            if (!expected && !archive.members.has(path.slice(0, -5) + '.md') && !/_[a-f0-9]{12}\.json$/i.test(path)) continue;
            session.throwIfCancelled();
            try {
                const readBody = async () => {
                    const bytes = await archive.read(path);
                    if (expected?.jsonHash && await hash(bytes) !== expected.jsonHash) throw new Error('原文摘要不一致');
                    return JSON.parse(new TextDecoder().decode(bytes));
                };
                const body = assertBody(await readBody(), expected?.id);
                const id = body.conversation_id || body.id;
                if (entries.has(id)) throw new Error('同一对话有多个版本，已保留先读取的版本');
                const row = rows.get(id);
                const saved = row ? new Map((row.files || []).filter(f => archive.members.has(f.path))
                    .map(f => [f.key, { name: f.name, member: f.path, sha256: f.sha256 }]))
                    : mapLegacyFiles(path, body, reports.get(id), archive);
                const entry = { id, readBody, archive, saved, offlineOnly: true, donors,
                    projectTitle: row ? row.projectTitle : path.split('/').slice(0, -1).filter(p => p !== '对话').join('/') };
                entry.previousErrors = new Map();
                for (const f of row?.failures || reports.get(id)?.failures || []) {
                    const key = f.key || f.reference_key || referenceKey({ kind: f.kind, messageId: f.message_id,
                        sandboxPath: f.sandbox_path, fileId: f.file_id });
                    if (f.error) entry.previousErrors.set(key, describeError(f.error));
                }
                const { refs, attachmentKeys } = await enrich(entry, body);
                entry.missing = 0;
                entry.unselected = 0;
                entry.attachmentBytes = [...saved.values()].reduce((sum, f) => sum + archive.members.get(f.member).size, 0);
                entry.keysToFind = [];
                refs.forEach((ref, i) => {
                    const f = saved.get(referenceKey(ref));
                    if (!f && row?.excluded?.some(x => x.key === referenceKey(ref))) entry.unselected++;
                    else if (!f) { entry.missing++; entry.keysToFind.push(attachmentKeys[i]); }
                    else addDonor(donors, attachmentKeys[i], {
                        id, name: f.name, sha256: f.sha256, read: () => archive.read(f.member)
                    });
                });
                entries.set(id, entry);
                if (entries.size % 5 === 0) session.progress('已读取 ' + entries.size + ' 个备份对话…');
            } catch (error) {
                problems.push(path + ' · ' + describeError(error));
                const suffix = path.match(/_([a-f0-9]{12})\.json$/i)?.[1];
                const matches = suffix ? [...reports.keys()].filter(id => id?.endsWith(suffix)) : [];
                const id = expected?.id || (matches.length === 1 ? matches[0] : null);
                if (typeof id === 'string' && /^[a-zA-Z0-9_-]{1,170}$/.test(id) && !entries.has(id)) entries.set(id, { id, title: expected?.title || reports.get(id)?.title,
                    archive, donors, missingBody: true, offlineOnly: true, problem: '旧包正文损坏' });
            }
        }
        for (const row of [...rows.values(), ...(manifest.unprocessed || []), ...(errors.issues || [])
            .filter(i => ['fetch','json'].includes(i.stage)), ...(errors.unprocessed || []), ...reports.values()]) {
            const id = row.conversation_id || row.id;
            if (typeof id !== 'string' || !id || entries.has(id) || !/^[a-zA-Z0-9_-]{1,170}$/.test(id)) continue;
            entries.set(id, { id, title: row.title, projectTitle: row.projectTitle || row.folder, archive, donors,
                missingBody: true, offlineOnly: true, create_time: row.create_time, update_time: row.update_time || row.time });
        }
        for (const item of entries.values()) {
            const row = rows.get(item.id);
            if (item.missingBody && Array.isArray(row?.files)) {
                item.saved = new Map(row.files.filter(f => archive.members.has(f.path))
                    .map(f => [f.key, { name: f.name, member: f.path, sha256: f.sha256 }]));
            }
            item.localCandidates = item.keysToFind?.filter(key => donors.has(key)).length || 0;
        }
        for (const issue of errors.issues || []) if (issue.stage === 'list') problems.push(issue.error);
        if (!entries.size) throw new Error(problems[0] || '请使用含原始 JSON 的导出器备份');
        return { entries: [...entries.values()], problems, archive, manifest };
    }


    const pickerStyle = `
.gre-theme{--accent:#116657;--wash:#e7f3ed}
html.dark .gre-theme{--accent:#8fe6cb;--wash:#174237}
.gre-theme .gre-dialog{overflow:auto;overscroll-behavior:contain}
.gre-theme .gre-dialog.gre-home{max-width:590px}
.gre-theme .gre-dialog.gre-wide{max-width:1160px;height:min(880px,calc(100dvh - 28px))}
.gre-theme .gre-head{padding:20px 24px 14px;flex-shrink:0}
.gre-theme .gre-body{padding:0 24px 10px}
.gre-theme .gre-foot{padding:14px 22px;flex-wrap:wrap;flex-shrink:0}
.gre-theme .gre-btn{cursor:pointer;white-space:nowrap}
.gre-theme .gre-btn.gre-btn-primary{background:var(--accent);border-color:transparent;color:var(--gre-bg);font-weight:600}
.gre-theme .gre-btn:disabled{opacity:.44;cursor:default}
.gre-theme .gre-link{color:var(--accent);cursor:pointer;white-space:nowrap}
.gre-theme .gre-line{display:flex;gap:8px 12px;align-items:center;flex-wrap:wrap;margin:10px 0}
.gre-theme input:not([type=checkbox]),.gre-theme select{font:inherit;font-size:13px;height:34px;min-width:0;color:var(--gre-fg);background:var(--gre-elev);border:1px solid var(--gre-line-strong);border-radius:8px;padding:5px 9px}
.gre-theme input:focus,.gre-theme select:focus{outline:2px solid var(--accent);outline-offset:1px}
.gre-theme select{appearance:auto;max-width:100%;cursor:pointer}
.gre-theme input[type=checkbox]{width:15px;height:15px;margin:0 6px 0 0;accent-color:var(--accent);appearance:auto;vertical-align:-2px;flex:none}
.gre-theme label{font-size:13px;cursor:pointer;color:var(--gre-fg)}
.gre-theme .gre-outputs{display:grid;grid-template-columns:repeat(auto-fit,minmax(148px,1fr));gap:10px;padding:12px 0}
.gre-theme .gre-mode{display:flex;align-items:center;padding:13px 14px;text-align:left;width:100%;gap:14px;cursor:pointer;background:transparent;border:1px solid var(--gre-line-strong);border-radius:12px;margin-bottom:8px}
.gre-theme .gre-mode[aria-pressed=true]{background:var(--wash);border-color:var(--accent)}
.gre-mode:before{content:'';width:15px;height:15px;border:1px solid var(--gre-line-strong);border-radius:100%;flex:none}
.gre-mode[aria-pressed=true]:before{border:4px solid var(--accent)}
.gre-mode b{font-size:15px;display:block;margin-bottom:2px}
.gre-theme .gre-mode span{color:var(--gre-muted);font-size:13px;display:block}
.gre-theme details>summary{cursor:pointer;color:var(--accent);font-weight:550;font-size:13px}
.gre-theme .g-work{display:grid;grid-template-columns:minmax(0,1.07fr) minmax(0,1fr);min-height:275px;flex:1;border-top:1px solid var(--gre-line)}
.gre-theme .g-work>div{display:flex;flex-direction:column;min-height:0}
.gre-theme .gre-listhead{border-top:0;flex-wrap:wrap;margin:0;padding:10px 18px;gap:8px}
.gre-theme .gre-list{padding:6px;min-height:130px}
.gre-theme .gre-list .g-row{display:flex;align-items:center;gap:10px;border-radius:10px;padding:11px 12px;cursor:pointer}
.g-row:hover{background:var(--gre-hover)}.g-row[aria-current=true]{background:var(--wash)}
.gre-theme .g-row button{border:0;text-align:left;background:none;cursor:pointer;min-width:0;flex:1;padding:0}
.gre-theme .g-row .gre-item-title{font-weight:550;font-size:14px}
.gre-theme .g-row .gre-item-meta{white-space:normal;color:var(--gre-muted);line-height:1.6}
.gre-theme .g-preview{overflow:auto;min-height:0;padding:20px 24px;border-left:1px solid var(--gre-line);background:var(--gre-hover);overflow-wrap:anywhere}
.gre-theme .g-preview h3{font-weight:650;font-size:18px;margin:0 0 8px}
.gre-theme .g-preview pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;line-height:1.75;margin:6px 0 0;color:var(--gre-fg)}
.gre-theme .g-preview section{margin:12px 0;padding:12px 14px;border-radius:12px;background:var(--gre-elev);border:1px solid var(--gre-line)}
.gre-theme .g-preview strong{font-weight:600;font-size:12px;color:var(--accent)}
.gre-theme #g-search{flex:1;min-width:185px}
.gre-theme .g-rules{padding:5px 0 0}
.gre-theme .g-rules input[type=number]{width:76px}
.gre-theme .g-recent{padding:10px 14px;margin:0 0 12px;border-radius:10px;background:var(--wash);color:var(--accent);font-size:13px;overflow-wrap:anywhere}
.gre-theme .g-status{padding-right:8px;font-size:13px;color:var(--gre-muted);overflow-wrap:anywhere}
.gre-theme .g-alert{max-height:65px;overflow:auto;white-space:pre-wrap}
.gre-theme #g-foot-settings[open]{width:100%}
.gre-theme .gre-task-actions{gap:8px}
@media(max-width:780px){.gre-theme .g-work{display:flex;flex-direction:column;min-height:450px}.gre-theme .g-work>div,.gre-theme .g-preview{flex:1}.gre-theme .g-preview{border-top:1px solid var(--gre-line);padding:14px}.gre-theme .gre-body{padding:0 14px 8px}.gre-theme .gre-foot{padding:12px}.gre-theme .gre-head{padding:14px}.gre-theme .gre-line{gap:6px}}
`;

    function optionsHtml(values, selected) {
        return Object.entries(values).map(([value, label]) =>
            `<option value="${escapeHtml(value)}" ${selected === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('');
    }

    function checkHtml(id, label, checked = false) {
        return `<label><input type="checkbox" id="${id}" ${checked ? 'checked' : ''}>${label}</label>`;
    }

    const purposeNames = { backup: '完整备份', memory: '记忆提炼', repair: '备份修复' };
    const defaultFormats = purpose => purpose === 'memory' ? ['json', 'md', 'agent', 'reader'] :
        ['json', 'md', 'uploads', 'generated', 'images', 'reader'];

    function formatControls(options) {
        const target = { zip: '下载 ZIP' };
        if (window.showDirectoryPicker) target.folder = '写入本地目录 · 可续传';
        return `<div class="gre-outputs">${Object.entries(formatNames).map(([id, label]) =>
            checkHtml('g-f-' + id, label, options.formats.includes(id))).join('')}</div>
            <div class="gre-line"><select id="g-target" aria-label="保存方式">${optionsHtml(target, options.output)}</select>
            ${checkHtml('g-unique', '提炼时共享消息只计一次', options.uniqueOnly)}</div>
            <div id="g-hint" class="gre-count"></div>`;
    }

    function bindFormats(dialog, options, onChange = () => {}) {
        const input = id => dialog.querySelector('#g-' + id);
        const sync = () => {
            options.formats = Object.keys(formatNames).filter(id => input('f-' + id).checked);
            options.output = input('target').value;
            options.uniqueOnly = input('unique').checked;
            input('unique').parentElement.hidden = !options.formats.includes('agent');
            input('hint').textContent = [
                options.output === 'zip' ? '大批附件建议写入目录，ZIP 需在内存中打包。' : '选择父目录后会新建任务文件夹，恢复时选择该子目录。',
                options.formats.includes('json') ? '' : '未选原始 JSON，后续补缺可能需要重新读取正文。'
            ].join('');
            onChange();
        };
        for (const node of dialog.querySelectorAll('[id^=g-f-],#g-target,#g-unique')) node.onchange = sync;
        sync();
    }

    function requestZip() {
        return new Promise((resolve, reject) => {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.zip,application/zip';
            input.onchange = () => resolve(input.files[0]);
            input.oncancel = () => reject(new DOMException('已取消选择', 'AbortError'));
            input.click();
        });
    }

    function showExportDialog(initial = {}) {
        if (activeExport) { highlightTaskPanel(); return; }
        if (document.getElementById('export-dialog-overlay')) return;
        const options = { purpose: 'backup', mode: 'personal', output: 'zip', uniqueOnly: true, incremental: false,
            formats: defaultFormats('backup'), ...initial };
        const modal = openModal({ labelledBy: 'gre-dialog-title', onRequestClose: () => modal.close() });
        const { dialog } = modal;
        dialog.classList.add('gre-home');
        const $ = id => dialog.querySelector('#' + id);
        const descriptions = {
            backup: '保留对话与附件，可按上次确认保存的记录增量导出。',
            memory: '按你的发言、独立新增内容和分支筛选，预览后再导出。',
            repair: '读取旧 ZIP，优先从已有文件恢复，按需联网补缺。'
        };
        dialog.innerHTML = `<div class="gre-head"><h2 id="gre-dialog-title">导出对话</h2>
            <span class="gre-sub">v${EXPORTER_VERSION}</span><button id="g-close" class="gre-icon-btn" aria-label="关闭">${ICONS.close}</button></div>
            <div class="gre-body"><div class="gre-line"><select id="g-mode" aria-label="空间">${optionsHtml(SPACE_LABELS, options.mode)}</select>
            <input hidden id="g-team" placeholder="工作区 ID" list="g-teams" aria-label="团队工作区 ID">
            <datalist id="g-teams">${detectAllWorkspaceIds().map(id => `<option value="${escapeHtml(id)}"></option>`).join('')}</datalist>
            <span class="gre-spacer"></span>${window.showDirectoryPicker ? '<button class="gre-link" id="g-resume">继续目录任务</button>' : ''}</div>
            <div class="g-recent" id="g-recent" hidden></div>
            ${Object.entries(purposeNames).map(([key, title]) => `<button class="gre-mode" data-purpose="${key}">
                <div><b>${title}</b><span>${descriptions[key]}</span></div></button>`).join('')}
            <div id="g-history"><div class="gre-line">${checkHtml('g-incremental', '仅导出有变化的对话', options.incremental)}
            <button class="gre-link" id="g-clear">清除记录</button></div><div class="gre-count" id="g-stamp"></div></div>
            <div id="g-formats"></div><div class="gre-error" id="g-errors" role="alert"></div></div>
            <div class="gre-foot gre-divided"><span class="gre-spacer"></span><button id="g-local" class="gre-btn">从已有 ZIP 筛选</button><button id="open-picker-btn" class="gre-btn">选择对话</button>
            <button id="export-all-btn" class="gre-btn gre-btn-primary"></button></div>`;
        $('g-close').onclick = modal.close;
        const previous = recentTask();
        if ($('g-resume') && previous?.folder) {
            $('g-recent').hidden = false;
            $('g-recent').textContent = `上次任务未完成 · 已保存正文 ${previous.bodies} / ${previous.total} · 有缺件 ${previous.missing} 个对话。点「继续目录任务」，选择 ${previous.folder}。`;
        }
        $('g-team').value = options.mode === 'team' ? options.account || '' : '';
        const account = () => options.mode === 'team' ? $('g-team').value.trim() : resolveWorkspaceId(null);
        function refresh() {
            const repair = options.purpose === 'repair';
            $('g-team').hidden = options.mode !== 'team';
            $('g-history').hidden = repair;
            $('g-stamp').textContent = describeExportHistory(loadExportHistory(account()));
            $('g-stamp').hidden = $('g-clear').hidden = !$('g-incremental').checked;
            $('g-local').hidden = options.purpose !== 'memory';
            $('open-picker-btn').hidden = options.purpose !== 'backup';
            $('export-all-btn').textContent = repair ? '打开已有 ZIP' : options.purpose === 'memory' ?
                '筛选与预览' : $('g-incremental').checked ? '导出变化项' : '导出全部';
            for (const b of dialog.querySelectorAll('[data-purpose]')) b.setAttribute('aria-pressed', String(b.dataset.purpose === options.purpose));
        }
        function renderFormats() {
            $('g-formats').innerHTML = formatControls(options);
            bindFormats(dialog, options);
            refresh();
        }
        for (const button of dialog.querySelectorAll('[data-purpose]')) button.onclick = () => {
            if (options.purpose === button.dataset.purpose) return;
            options.purpose = button.dataset.purpose;
            options.formats = defaultFormats(options.purpose);
            renderFormats();
        };
        $('g-mode').onchange = e => { options.mode = e.target.value; refresh(); };
        $('g-team').oninput = refresh;
        $('g-incremental').onchange = refresh;
        $('g-clear').onclick = () => {
            if (confirm('清除此空间的增量记录？下次将重新核对全部对话。')) {
                clearExportHistory(account());
                refresh();
            }
        };
        async function start(action) {
            try {
                options.account = account();
                if (options.mode === 'team' && !options.account) throw new Error('请填入团队工作区 ID');
                options.incremental = options.purpose !== 'repair' && $('g-incremental').checked;
                if (action === 'resume') {
                    await resumeDirectory(options.account, requestZip);
                    return;
                }
                if (!options.formats.length) throw new Error('请至少勾选一类内容');
                if (options.purpose === 'repair' || action === 'local') {
                    options.incremental = false;
                    const file = await requestZip();
                    modal.close();
                    showConversationPicker(options, file);
                } else if (action === 'select' || options.purpose === 'memory') {
                    modal.close();
                    showConversationPicker(options);
                } else {
                    const root = await chooseOutput(options);
                    modal.close();
                    await runExport({ ...options, online: true }, null, root);
                }
            } catch (error) { if (error.name !== 'AbortError') $('g-errors').textContent = describeError(error); }
        }
        $('g-local').onclick = () => start('local');
        $('open-picker-btn').onclick = () => start('select');
        $('export-all-btn').onclick = () => start('all');
        if ($('g-resume')) $('g-resume').onclick = () => start('resume');
        renderFormats();
        $('g-mode').focus();
    }

    const sortFields = { update_time: '更新时间', create_time: '创建时间', userChars: '我的字数',
        newChars: '独立新增字数', turns: '提问轮数', newTurns: '独立新增轮数', longest: '最长一次输入',
        chars: '全文字符数', bytes: '正文体积', duration: '对话持续时间', uploads: '上传数', generated: '生成数' };
    const ruleFields = { userChars: '我的字数', newChars: '新增字数', turns: '提问轮数', newTurns: '新增轮数', longest: '最长输入',
        duration: '持续分钟', bytes: '正文 KiB',
        chars: '全文字数', uploads: '上传数', generated: '生成数' };
    const presetKey = 'gre-filter-profiles-v2';

    function readPresets() {
        try {
            const value = JSON.parse(localStorage.getItem(presetKey) || 'null');
            if (Array.isArray(value)) return value.filter(p => p && typeof p.name === 'string');
            const old = JSON.parse(localStorage.getItem('gre-reading-filter') || '{}');
            if (old?.sort) return [{ name: '原有筛选', turns: old.minTurns || 0, chars: old.minChars || 0,
                sort: old.sort.split('-')[0].replace('create','create_time').replace('update','update_time'),
                direction: old.sort.endsWith('asc') ? 'asc' : 'desc' }];
        } catch {}
        return [];
    }

    const metricLine = entry => {
        const m = entry.metrics;
        if (!m) return entry.problem || (entry.missingBody ? '缺少正文' : '点击预览或批量统计');
        return [m.turns + ' 轮', '我 ' + m.userChars + ' 字', '新增 ' + entry.branch.newTurns + ' 轮 / ' + entry.branch.newChars + ' 字',
            entry.branch.sharedTurns ? '共享 ' + entry.branch.sharedTurns + ' 轮' : '',
            m.uploads + ' 上传', m.generated + ' 生成', entry.missing ? '缺 ' + entry.missing + ' 件' : '',
            entry.unselected ? '原未选 ' + entry.unselected + ' 件' : '',
            entry.attachmentBytes ? '已存附件 ' + (entry.attachmentBytes / 1048576).toFixed(1) + ' MiB' : '',
            entry.localCandidates ? '本地候选 ' + entry.localCandidates : ''].filter(Boolean).join(' · ');
    };

    function showConversationPicker(options, backup = null) {
        const state = { entries: [], candidates: [], filtered: [], selected: new Set(), loading: true,
            busy: false, limit: 100, warnings: [], current: null, anchor: null, preview: null };
        const history = loadExportHistory(options.account);
        const pickerSession = createTaskSession(text => { $('status').textContent = text; });
        let operation = null;
        function leave() {
            pickerSession.cancelled = true;
            pickerSession.controller.abort();
            if (operation) { operation.cancelled = true; operation.controller.abort(); }
            modal.close();
        }
        function close(back = false) {
            if (state.selected.size && !confirm('关闭将清空本轮勾选，是否继续？')) return;
            leave();
            if (back) showExportDialog({ ...options });
        }
        const modal = openModal({ wide: true, labelledBy: 'gre-picker-title', onRequestClose: () => close() });
        const { dialog } = modal;
        const $ = id => dialog.querySelector('#g-' + id);
        const select = (id, label, values, choice) => `<select aria-label="${label}" id="g-${id}">${optionsHtml(values, choice)}</select>`;
        dialog.innerHTML = `<div class="gre-head"><h2 id="gre-picker-title">${purposeNames[options.purpose]}</h2>
            <span class="gre-sub">${SPACE_LABELS[options.mode]}</span><span class="gre-spacer"></span>
            <button class="gre-icon-btn" id="g-close" aria-label="关闭">${ICONS.close}</button></div>
            <div class="gre-body">
            <div class="gre-line">
            <input type="search" id="g-search" placeholder="标题、项目、ID 或已读取的正文" aria-label="搜索">
            ${select('sort','排序字段',sortFields,'update_time')}
            ${select('direction','排序方向',{desc:'降序',asc:'升序'})}
            ${select('type','对话类型',{all:'全部类型',manual:'非自动任务',auto:'自动任务',branch:'共享或多分支',files:'含生成文件',short:'建议排除',keep:'建议保留',review:'待判断',pinned:'手动保留',unknown:'待统计 / 失败'})}
            ${backup ? select('repair','补缺状态',{all:'全部记录',ready:'有正文',missing:'所有缺项',body:'缺正文',file:'缺附件',local:'有本地恢复候选',excluded:'原先未选附件'},options.purpose === 'memory' ? 'ready' : 'all') :
                select('history','增量状态',{all:'全部记录',changed:'仅有变化',exported:'已确认保存'}, options.incremental ? 'changed' : 'all')}
            </div>
            <details class="g-rules" ${options.purpose === 'memory' ? 'open' : ''}><summary>筛选条件与预设</summary>
            <div class="gre-line">
            ${select('scope','项目范围',{all:'全部项目',project:'项目内',root:'项目外'})}
            ${select('archived','归档状态',{all:'全部状态',active:'未归档',archived:'已归档'})}
            ${select('field','时间依据',{update_time:'更新于',create_time:'创建于'})}
            ${select('time','时间范围',{all:'不限时间',7:'近 7 天',30:'近 30 天',90:'近 90 天',year:'今年',range:'自定义'},'all')}
            <input type="date" id="g-from" aria-label="开始日期" hidden><input type="date" id="g-to" aria-label="结束日期" hidden>
            </div><div class="gre-line"><span class="gre-count">最低值</span>
            ${Object.entries(ruleFields).map(([key, name]) => `<label>${name} <input type="number" min="0" step="1" id="g-min-${key}" placeholder="0"></label>`).join('')}
            </div><div class="gre-line"><label title="仅对没有附件的单轮对话生效，0 表示关闭">单轮短问上限 <input type="number" id="g-threshold" min="0" value="50"></label>
            ${checkHtml('g-omit' ,'隐藏建议排除项')}
            <select id="g-presets" aria-label="筛选方案"></select><button class="gre-link" id="g-save">保存为预设</button>
            <button class="gre-link" id="g-delete-preset">删除预设</button>
            <button class="gre-link" id="g-reset">清空条件</button>
            </div></details>
            <div class="gre-line">
            ${backup ? checkHtml('g-online','从当前空间在线补缺') :
                '<button id="g-analyse" class="gre-btn">统计候选正文</button><button id="g-pause" class="gre-link" hidden>停止统计</button>'}
            <div class="g-status" id="g-status" role="status"></div></div>
            <div id="g-warning" class="gre-error g-alert" role="alert"></div></div>
            <div class="g-work"><div>
            <div class="gre-listhead">${checkHtml('g-all','全选结果')}<span id="g-total" class="gre-count"></span>
            <button class="gre-link" id="g-remove">取消勾选建议排除项</button></div>
            <div class="gre-list" id="g-list"></div></div>
            <aside id="g-preview" class="g-preview"><h3>对话预览</h3><p>点击标题查看首问、最长发言、最近三轮与附件。勾选框用于选择导出范围。</p></aside>
            </div>
            <div class="gre-foot gre-divided"><details id="g-foot-settings"><summary>保存内容与方式</summary>${formatControls(options)}</details>
            <span id="g-selection" class="gre-count"></span><button class="gre-link" id="g-only">只看已选</button>
            <button class="gre-link" id="g-clear">清除选择</button><span class="gre-spacer"></span>
            <button class="gre-btn" id="g-back">返回</button><button class="gre-btn gre-btn-primary" id="g-export" disabled>导出所选</button></div>`;

        const controls = ['sort','direction','type','scope','archived','field','time','from','to'];
        const profiles = readPresets();
        const shortLimit = () => $('threshold').value === '' ? 50 : Math.max(0, Number($('threshold').value));
        const classify = entry => suggestion(entry, shortLimit());
        function renderPresets() {
            $('presets').innerHTML = '<option value="">载入预设</option>' +
                profiles.map((p, i) => `<option value="${i}">${escapeHtml(p.name)}</option>`).join('');
        }
        function settings() {
            const spec = { omit: $('omit').checked, shortLimit: shortLimit() };
            for (const key of controls) spec[key] = $(key).value;
            for (const key in ruleFields) spec[key] = Math.max(0, Number($('min-' + key).value) || 0);
            return spec;
        }
        const defaults = settings();
        function applySpec(spec) {
            for (const key of controls) {
                $(key).value = spec[key] ?? defaults[key];
                if (!$(key).value) $(key).value = defaults[key];
            }
            for (const key in ruleFields) $('min-' + key).value = spec[key] || '';
            $('threshold').value = spec.shortLimit ?? 50;
            $('omit').checked = !!spec.omit;
            render();
        }
        renderPresets();
        $('save').onclick = () => {
            const name = prompt('给筛选条件命名（同名覆盖）')?.trim();
            if (!name) return;
            const index = profiles.findIndex(row => row.name === name);
            profiles[index === -1 ? profiles.length : index] = { ...settings(), name };
            try {
                localStorage.setItem(presetKey, JSON.stringify(profiles));
                renderPresets();
                $('presets').value = String(profiles.findIndex(p => p.name === name));
                showNotice('已保存，可从「载入预设」使用');
            } catch { showNotice('浏览器未能保存预设'); }
        };
        $('presets').onchange = () => {
            if ($('presets').value !== '') applySpec(profiles[Number($('presets').value)]);
        };
        $('delete-preset').onclick = () => {
            if ($('presets').value === '') return warn('请先载入一个预设。');
            const i = Number($('presets').value);
            if (!confirm('删除筛选预设「' + profiles[i].name + '」？')) return;
            const next = profiles.filter((_, index) => index !== i);
            try {
                localStorage.setItem(presetKey, JSON.stringify(next));
                profiles.splice(i, 1);
                renderPresets();
                warn();
            } catch { warn('未能删除预设'); }
        };
        $('reset').onclick = () => {
            $('search').value = '';
            $('presets').value = '';
            state.only = false;
            if (backup) $('repair').value = 'all'; else $('history').value = 'all';
            applySpec(defaults);
        };

        const updateBranches = () => {
            const stats = branchStats(state.entries);
            for (const item of state.entries) item.branch = stats.get(item.id);
        };
        function filterList() {
            const spec = settings();
            const query = $('search').value.toLowerCase().trim();
            const isRange = spec.time === 'range';
            $('from').hidden = $('to').hidden = !isRange;
            const from = isRange ? parseDateInputToEpoch(spec.from) : spec.time === 'year' ?
                new Date(new Date().getFullYear(), 0, 1).getTime() / 1000 :
                spec.time !== 'all' ? Date.now() / 1000 - Number(spec.time) * 86400 : null;
            const to = isRange ? parseDateInputToEpoch(spec.to, true) : null;
            if (from && to && from > to) {
                state.filtered = state.candidates = [];
                state.invalidRange = true;
                warn('结束日期不能早于开始日期。');
                return;
            }
            if (state.invalidRange) { state.invalidRange = false; warn(); }
            state.candidates = state.entries.filter(e => {
                if (state.only) return state.selected.has(e.id);
                if (query && ![e.title, e.id, e.projectTitle].some(field => String(field || '').toLowerCase().includes(query)) && !e.search?.includes(query)) return false;
                if (backup) {
                    const value = $('repair').value;
                    if (value === 'ready' && e.missingBody || value === 'body' && !e.missingBody || value === 'file' && !e.missing ||
                        value === 'excluded' && !e.unselected || value === 'local' && !e.localCandidates || value === 'missing' && !e.missingBody && !e.missing) return false;
                } else if ($('history').value !== 'all') {
                    const saved = exportStatusOf(e, history, historyFormats(options)) === 'exported';
                    if (($('history').value === 'exported') !== saved) return false;
                }
                if (backup && e.missingBody) return true;
                if (spec.scope.startsWith('title:') && e.projectTitle !== spec.scope.slice(6)) return false;
                if (spec.scope === 'root' && e.projectTitle || spec.scope === 'project' && !e.projectTitle) return false;
                if (spec.archived === 'archived' && !e.is_archived || spec.archived === 'active' && e.is_archived) return false;
                const time = normalizeEpochSeconds(e[spec.field]);
                return !(from && time < from || to && (!time || time > to));
            });
            state.filtered = state.candidates.filter(e => {
                if (state.only || (backup && e.missingBody)) return true;
                const m = e.metrics;
                const kind = classify(e);
                if (spec.type === 'unknown') return !m;
                if (spec.type === 'pinned') return e.pinned;
                if (spec.type === 'manual' && (!m || m.automation) || spec.type === 'auto' && !m?.automation ||
                    spec.type === 'branch' && !e.branch?.shared.some(Boolean) && !e.branch?.childIds.length && !m?.alternativeBranches ||
                    spec.type === 'files' && !m?.generated || spec.type === 'short' && kind !== '建议排除' ||
                    spec.type === 'keep' && !['手动保留','建议保留'].includes(kind) ||
                    spec.type === 'review' && !kind.includes('待判断')) return false;
                if (e.pinned) return true;
                if (spec.omit && spec.type !== 'short' && kind === '建议排除') return false;
                return Object.keys(ruleFields).every(k => !spec[k] ||
                    (e.branch?.[k] ?? m?.[k] ?? -1) >= spec[k] * (k === 'duration' ? 60 : k === 'bytes' ? 1024 : 1));
            });
            const value = e => ['create_time', 'update_time'].includes(spec.sort) ? normalizeEpochSeconds(e[spec.sort]) || null :
                e.branch?.[spec.sort] ?? e.metrics?.[spec.sort];
            state.filtered.sort((a,b) => {
                const left = value(a), right = value(b);
                if (left == null || right == null) return Number(left == null) - Number(right == null);
                return (spec.direction === 'asc' ? 1 : -1) * (left - right);
            });
        }
        function refreshSelection() {
            const selected = state.selected.size;
            const shown = state.filtered.filter(e => state.selected.has(e.id)).length;
            $('all').checked = !!shown && shown === state.filtered.length;
            $('all').indeterminate = !!shown && shown !== state.filtered.length;
            $('all').disabled = state.loading || !state.filtered.length;
            const bytes = backup ? state.entries.reduce((n, e) => state.selected.has(e.id) ? n + (e.attachmentBytes || 0) : n, 0) : 0;
            $('selection').title = backup ? '原包所选对话已存附件合计 ' + (bytes / 1048576).toFixed(1) + ' MiB，未按本次内容选项扣减或去重' : '';
            $('selection').textContent = '已选 ' + selected + (selected > shown ? ' · 筛选外 ' + (selected - shown) : '');
            $('only').textContent = state.only ? '返回筛选' : '只看已选';
            $('export').disabled = !selected || !!state.invalidRange || !!state.preview || state.busy || state.loading || !options.formats.length;
            $('export').textContent = (options.output === 'folder' ? '写入目录' : '导出 ZIP') + (selected ? ' · ' + selected : '');
            for (const cb of $('list').querySelectorAll('input')) cb.checked = state.selected.has(cb.value);
        }
        function render(reset = true) {
            if (pickerSession.cancelled || state.loading) return;
            if (reset) { state.limit = 100; state.anchor = null; }
            filterList();
            const visible = state.filtered;
            const candidates = state.candidates;
            const unknown = candidates.filter(e => !e.metrics).length;
            const skipped = candidates.filter(e => classify(e) === '建议排除').length;
            const review = candidates.filter(e => classify(e).includes('待判断')).length;
            $('total').title = '统计基于已读取的全部对话。导出时只在所选对话中重新计算共享和新增。';
            $('total').textContent = visible.length + ' / ' + state.entries.length + ' · 待判断 ' + review + ' · 建议排除 ' + skipped;
            if (!state.busy) {
                $('status').textContent = backup ?
                    (backup.size > 512 * 1024 * 1024 && options.output === 'zip' ? '大包建议在下方改用目录保存 · ' : '') + '全包缺正文 ' + state.entries.filter(e => e.missingBody).length + ' · 缺附件的对话 ' +
                    state.entries.filter(e => e.missing).length + ' · 本地恢复候选 ' +
                    state.entries.reduce((n, e) => n + (e.localCandidates || 0), 0) + ' 件' :
                    '已统计 ' + (candidates.length - unknown) + ' / ' + candidates.length +
                    ' · 失败 ' + candidates.filter(e => e.problem).length +
                    (unknown ? ' · 按字数筛选前请先统计，全文搜索限已读取内容' : '');
                if (!backup) {
                    $('analyse').textContent = '统计候选正文 · ' + unknown;
                    $('analyse').disabled = !unknown || !!state.preview;
                }
            }
            const list = $('list');
            const scroll = reset ? 0 : list.scrollTop;
            list.replaceChildren();
            if (!visible.length) list.innerHTML = '<div class="gre-empty">没有匹配项。可读取候选正文或清空条件。</div>';
            for (const [i, entry] of visible.slice(0, state.limit).entries()) {
                const row = document.createElement('div');
                row.className = 'g-row';
                row.setAttribute('aria-current', String(entry === state.current));
                const check = document.createElement('input');
                check.type = 'checkbox';
                check.value = entry.id;
                check.setAttribute('aria-label', '选择 ' + (entry.title || entry.id));
                check.onclick = event => {
                    const start = event.shiftKey && state.anchor != null ? state.anchor : i;
                    for (const item of visible.slice(Math.min(i, start), Math.max(i, start) + 1)) {
                        if (check.checked) state.selected.add(item.id); else state.selected.delete(item.id);
                    }
                    state.anchor = i;
                    if (state.only) render(false); else refreshSelection();
                };
                const title = document.createElement('button');
                const sub = [entry.projectTitle, formatDate(entry.update_time), entry.is_archived ? '已归档' : '',
                    entry.pinned ? '手动保留' : entry.missingBody ? '待补' : classify(entry)].filter(Boolean).join(' · ');
                title.innerHTML = `<div class="gre-item-title">${escapeHtml(entry.title || entry.id)}</div>
                    <div class="gre-item-meta">${escapeHtml(sub)}<br>${escapeHtml(metricLine(entry))}</div>`;
                title.onclick = () => preview(entry);
                row.append(check, title);
                list.append(row);
            }
            if (visible.length > state.limit) {
                const more = document.createElement('button');
                more.className = 'gre-btn gre-more';
                more.textContent = '查看更多';
                more.onclick = () => { state.limit += 100; render(false); };
                list.append(more);
            }
            list.scrollTop = scroll;
            refreshSelection();
        }

        function drawPreview(entry, analysis, view = 'brief') {
            const pane = $('preview');
            const { messages, refs, metrics: m } = analysis;
            const b = entry.branch;
            const ids = m.userIndices;
            const section = (title, body) => `<section><strong>${escapeHtml(title)}</strong><pre>${escapeHtml(body)}</pre></section>`;
            const shared = b.parentIds.map(id => state.entries.find(e => e.id === id)?.title || id);
            const files = refs.map((ref, i) => {
                const key = referenceKey(ref);
                const desc = entry.saved?.has(key) ? '已收录' : entry.donors?.has(analysis.attachmentKeys[i]) ?
                    '可尝试本地恢复' : entry.previousErrors?.get(key) || '未收录';
                return (backup ? desc + ' · ' : '') + formatNames[categoryOf(ref)] + ' · ' + ref.name;
            });
            const reason = classify(entry) === '建议排除' ? `建议排除 · 仅一轮，输入不超过 ${shortLimit()} 字且没有可见附件` :
                classify(entry) === '建议保留' ? '建议保留 · ' + (m.uploads + m.generated ? '有可见附件' :
                    m.turns > 1 ? '有多轮交流' : '输入超过短问阈值或已关闭短问规则') :
                    classify(entry) === '待判断' ? '待判断 · 还没有独立的用户文字' : classify(entry);
            pane.innerHTML = `<h3>${escapeHtml(entry.title)}</h3><div class="gre-count">${escapeHtml(metricLine(entry))}
                <br>全文 ${m.chars} 字 · ${(m.bytes / 1024).toFixed(1)} KiB · 最长 ${m.longest} 字 · 持续 ${Math.ceil(m.duration / 60)} 分钟
                <br>${escapeHtml(reason)}${m.alternativeBranches ? ' · 含其他分支' : ''}</div>
                <div class="gre-count">共享统计按本轮已读取的对话计算，导出时仅比较所选对话。</div>
                <div class="gre-line"><button id="g-pin"  class="gre-btn">${entry.pinned ? '取消手动保留' : '保留并勾选'}</button>
                ${select('view','预览范围',{brief:'重点预览',mine:'只看我的发言',full:'当前分支全文'},view)}</div>`;
            $('pin').onclick = () => {
                entry.pinned = !entry.pinned;
                if (entry.pinned) state.selected.add(entry.id);
                render(false);
                drawPreview(entry, analysis, view);
            };
            $('view').onchange = () => drawPreview(entry, analysis, $('view').value);
            const blocks = [];
            if (shared.length) blocks.push(section(b.branchAt < 0 ? '本分支没有独立消息' :
                '首次独立消息在第 ' + (b.branchAt + 1) + ' 条', '与以下对话共享历史\n' + shared.join('\n')));
            if (b.childIds.length) blocks.push(section('其他对话沿用了这里的消息', b.childIds.map(id =>
                state.entries.find(e => e.id === id)?.title || id).join('\n')));
            if (files.length) blocks.push(section('当前分支附件', files.join('\n')));
            const renderMessage = (i, label = '') => {
                const msg = messages[i];
                const tag = [label, msg.role === 'user' ? '我' : 'ChatGPT', '#' + (i + 1), b.shared[i] ? '共享' : ''].filter(Boolean).join(' · ');
                blocks.push(section(tag, msg.content));
            };
            if (view === 'brief') {
                const highlights = new Map();
                const highlight = (i, label) => highlights.set(i, [...(highlights.get(i) || []), label]);
                if (ids.length) highlight(ids[0], '首问');
                for (const id of [...ids].sort((a, b) => m.lengths[b] - m.lengths[a]).slice(0, 2)) {
                    if (m.lengths[id]) highlight(id, '长发言');
                }
                for (let i = ids.at(-3) ?? ids[0] ?? Math.max(0, messages.length - 6); i < messages.length; i++) highlight(i, '最近');
                for (const [i, tags] of [...highlights].sort((a, b) => a[0] - b[0])) renderMessage(i, tags.join(' · '));
            } else messages.forEach((msg, i) => { if (view === 'full' || msg.role === 'user') renderMessage(i); });
            if (!messages.length || (view === 'mine' && !ids.length)) blocks.push(section('暂无发言', '当前范围没有可见消息'));
            pane.insertAdjacentHTML('beforeend', blocks.join(''));
            pane.scrollTop = 0;
        }

        function warn(text = '') {
            $('warning').textContent = [text, ...state.warnings.slice(0, 2),
                state.warnings.length > 2 ? '另有 ' + (state.warnings.length - 2) + ' 条警告，将写入导出结果。' : ''].filter(Boolean).join('\n');
        }
        async function preview(entry) {
            if (state.busy && !entry.readBody) return warn('正在统计正文，请等统计完成或停止后再预览未读取项。');
            if (state.preview) return;
            state.current = entry;
            state.previewData = null;
            if (entry.missingBody && backup) {
                $('preview').textContent = (entry.problem || '备份缺少原始 JSON') + '。如需在线补取，请勾选在线补缺并导出。';
                render(false);
                return;
            }
            const online = !entry.readBody;
            state.preview = entry;
            $('preview').textContent = '正在读取…';
            refreshSelection();
            if ($('analyse')) $('analyse').disabled = true;
            try {
                const body = await readEntry(entry, options.account, pickerSession);
                const analysis = await enrich(entry, body);
                state.previewData = analysis;
                updateBranches();
                drawPreview(entry, analysis);
                if (online) await pickerSession.wait(jitter());
            } catch (error) {
                if (pickerSession.cancelled) return;
                entry.problem = describeError(error);
                $('preview').textContent = '无法预览该对话，' + entry.problem;
            } finally {
                state.preview = null;
                render(false);
            }
        }

        if (!backup) {
            $('pause').onclick = () => {
                if (operation) { operation.cancelled = true; operation.controller.abort(); }
            };
            $('analyse').onclick = async () => {
                if (state.busy || state.loading || state.preview) return;
                const queue = state.candidates.filter(item => !item.metrics);
                const session = operation = createTaskSession(text => { $('status').textContent = text; });
                const scan = { networkMisses: 0, session, task: {} };
                state.busy = true;
                $('analyse').disabled = true;
                $('pause').hidden = false;
                warn();
                refreshSelection();
                try {
                    for (const [index, item] of queue.entries()) {
                        session.throwIfCancelled();
                        session.progress('统计正文 · ' + (index + 1) + ' / ' + queue.length);
                        try {
                            await enrich(item, await readEntry(item, options.account, session));
                            scan.networkMisses = 0;
                        } catch (error) {
                            if (!session.cancelled) item.problem = describeError(error);
                            stopOnFailure(scan, error);
                            if (scan.task.stopped) break;
                        }
                        if ((index + 1) % 5 === 0) { updateBranches(); render(false); }
                        if (index + 1 < queue.length) await session.wait(jitter());
                    }
                } catch (error) { scan.task.stopped = describeError(error); }
                finally {
                    operation = null;
                    state.busy = false;
                    $('pause').hidden = true;
                    if (scan.task.stopped) warn(scan.task.stopped + '。已读取的统计与勾选保留，重新统计会跳过成功项。');
                    updateBranches();
                    if (state.previewData && state.current) drawPreview(state.current, state.previewData, $('view')?.value);
                    render(false);
                }
            };
        } else $('online').onchange = () => warn($('online').checked ?
            '会向当前空间请求所选范围内的缺失内容。请确认账号和原备份一致。' : '');
        $('close').onclick = () => close();
        $('back').onclick = () => close(true);
        $('only').onclick = () => { state.only = !state.only; render(); };
        $('clear').onclick = () => { state.selected.clear(); state.only = false; render(false); };
        $('all').onchange = () => {
            for (const e of state.filtered) {
                if ($('all').checked) state.selected.add(e.id); else state.selected.delete(e.id);
            }
            if (state.only) render(false); else refreshSelection();
        };
        $('remove').onclick = () => {
            for (const e of state.filtered) if (classify(e) === '建议排除') state.selected.delete(e.id);
            render(false);
        };
        for (const id of [...controls, 'threshold', 'omit', backup ? 'repair' : 'history', 'search',
            ...Object.keys(ruleFields).map(k => 'min-' + k)]) {
            $(id).oninput = () => {
                state.only = false;
                $('presets').value = '';
                render();
                if (id === 'threshold' && state.previewData) drawPreview(state.current, state.previewData, $('view')?.value);
            };
        }
        bindFormats(dialog, options, () => render(false));
        $('export').onclick = async () => {
            if ($('export').disabled) return;
            const visible = new Set(state.filtered.map(e => e.id));
            const hidden = state.entries.filter(e => state.selected.has(e.id) && !visible.has(e.id));
            const selection = [...state.filtered.filter(e => state.selected.has(e.id)), ...hidden];
            if (hidden.length && !confirm('包含筛选外已勾选的 ' + hidden.length + ' 个对话。继续导出全部 ' + selection.length + ' 个？')) return;
            const online = !backup || $('online').checked;
            if (!online && selection.every(e => e.missingBody)) return warn('所选对话都缺少正文。请允许在线补缺，或改选包含正文的对话。');
            state.busy = true;
            refreshSelection();
            try {
                const root = await chooseOutput(options);
                const source = backup ? { name: backup.name, size: backup.size, fingerprint: await sourceIdentity(backup) } : null;
                for (const item of selection) item.offlineOnly = !online;
                if (pickerSession.cancelled) return;
                leave();
                await runExport({ ...options, source, online, selected: true, warnings: state.warnings }, selection, root);
            } catch (error) {
                if (error.name !== 'AbortError') warn(describeError(error));
            } finally { state.busy = false; refreshSelection(); }
        };

        async function load() {
            $('status').textContent = backup ? '正在读取备份目录…' : '正在读取对话目录…';
            $('all').disabled = true;
            if ($('analyse')) $('analyse').disabled = true;
            try {
                if (!backup && !await ensureAccessToken()) throw new Error(ACCESS_TOKEN_HINT);
                const result = backup ? await listBackup(backup, pickerSession) :
                    await collectConversationEntries({ mode: options.mode, accountId: options.account, session: pickerSession });
                if (pickerSession.cancelled) return;
                state.entries = result.entries;
                const projects = new Set(state.entries.map(e => e.projectTitle).filter(v => typeof v === 'string' && v));
                for (const name of [...projects].sort()) $('scope').add(new Option(name, 'title:' + name));
                state.warnings = result.problems.map(item => describeError(item.error || item));
                state.loading = false;
                updateBranches();
                render();
                warn();
                $('search').focus();
            } catch (error) {
                if (!pickerSession.cancelled) { $('status').textContent = '读取中断'; warn(describeError(error)); }
            }
        }
        load();
    }


    // --- 脚本启动 ---
    // Chrome 扩展版不常驻悬浮按钮（入口是工具栏弹窗），构建时会去掉这一段；
    // 扩展里的按钮只在导出时由 getExportButton() 按需创建，用作进度指示。
    // @build:userscript-only-start
    if (document.body) {
        initFab();
    } else {
        document.addEventListener('DOMContentLoaded', initFab);
    }
    // @build:userscript-only-end

    const previousRuntimeVersion = document.documentElement.getAttribute('data-chatgpt-exporter-version');
    if (previousRuntimeVersion !== EXPORTER_VERSION) {
        document.getElementById('export-dialog-overlay')?.remove();
    }
    // 页面里的任何脚本都能访问这个对象，所以只暴露打开对话框，不暴露静默导出的入口。
    window.ChatGPTExporter = {
        version: EXPORTER_VERSION,
        showDialog: () => showExportDialog()
    };

    document.documentElement.setAttribute('data-chatgpt-exporter-ready', '1');
    document.documentElement.setAttribute('data-chatgpt-exporter-version', EXPORTER_VERSION);
    console.info(`[ChatGPT Exporter] runtime v${EXPORTER_VERSION} ready`);
    window.dispatchEvent(new CustomEvent('CHATGPT_EXPORTER_READY'));

    window.addEventListener('message', (event) => {
        if (event.source !== window) return;
        const data = event.data || {};
        if (data?.type !== 'CHATGPT_EXPORTER_COMMAND') return;
        const api = window.ChatGPTExporter;
        if (!api) return;
        try {
            if (data.action === 'OPEN_DIALOG') {
                api.showDialog();
            } else {
                console.warn('[ChatGPT Exporter] 未知命令:', data.action);
            }
        } catch (err) {
            console.error('[ChatGPT Exporter] 处理命令失败:', err);
        }
    });

})();