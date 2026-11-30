// QQ 桥接（支持 QQ 官方机器人 + NapCat / OneBot v11 直连单聊）
import { ImessageBridgeCore } from '../imessage/imessageCore.js';
import { now } from '../chatbridge/baseCore.js';
import { bytesToB64 } from '../wechat/ilinkClient.js';
import {
    fetchAccessToken, qqCall, qqVerify, qqValidationReply, parseC2c, isPassiveExpired,
    FileType, PASSIVE_WINDOW_MS, PASSIVE_MAX,
} from './qqApi.js';

// ==================== 气泡分段发送停顿与长等待配置 ====================
const BUBBLE_MIN_DELAY_MS = 1800;    // 两条气泡之间最短停顿（毫秒）
const BUBBLE_MAX_DELAY_MS = 4500;    // 两条气泡之间最长停顿（毫秒）
const BUBBLE_CHAR_DELAY_MS = 110;    // 按字数增加的打字停顿（毫秒/字）
const BUBBLE_JITTER_MS = 600;        // 随机浮动毫秒数（防固定频率风控）
const NAPCAT_WAIT_TIMEOUT_MS = 400 * 1000; // NapCat 等待回复最长时限（400秒）
const NAPCAT_POLL_INTERVAL_MS = 400; // 轮询检查回复间隔（毫秒）
const NAPCAT_QUIET_SETTLE_MS = 1500; // 首条气泡到达后等待同轮后续气泡的静默窗口
// ======================================================================

const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, '0')).join('');
const randomCode = () => String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));

function parseOneBot(body) {
    const openid = String(body?.user_id || body?.sender?.user_id || '');
    const id = String(body?.message_id || Date.now());
    let text = '';
    const mediaUrls = [];
    if (Array.isArray(body?.message)) {
        for (const seg of body.message) {
            if (seg?.type === 'text') text += String(seg?.data?.text || '');
            else if ((seg?.type === 'image' || seg?.type === 'video' || seg?.type === 'record') && (seg?.data?.url || seg?.data?.file)) {
                const u = String(seg.data.url || seg.data.file || '');
                if (/^https?:\/\//i.test(u)) mediaUrls.push(u);
            }
        }
    }
    if (!text && typeof body?.raw_message === 'string') {
        text = body.raw_message.replace(/\[CQ:[^\]]+\]/g, '');
    }
    if (!text && typeof body?.message === 'string') {
        text = body.message.replace(/\[CQ:[^\]]+\]/g, '');
    }
    const ts = (Number(body?.time) ? Number(body.time) * 1000 : 0) || Date.now();
    return { id, openid, text: text.trim(), voiceText: '', mediaUrls, ts };
}

export class QqBridgeCore extends ImessageBridgeCore {
    constructor(storage, env, hooks) {
        super(storage, env, hooks, { prefix: '/qq', label: 'QQ', logPrefix: 'qq' });
        this._napcatCollector = [];
        this._napcatLastPushAt = 0;
        this._napcatTurn = 0;
        this._lastBubbleAt = 0;
        this._bubbleChain = Promise.resolve();
        this._wsClients = new Set();
    }

    async _waitBubbleDelay(text = '') {
        const nowTs = now();
        if (this._lastBubbleAt > 0 && nowTs - this._lastBubbleAt < 20000) {
            const len = String(text || '').length;
            const baseDelay = Math.min(
                BUBBLE_MAX_DELAY_MS,
                Math.max(BUBBLE_MIN_DELAY_MS, BUBBLE_MIN_DELAY_MS + len * BUBBLE_CHAR_DELAY_MS)
            );
            const jitter = Math.floor(Math.random() * BUBBLE_JITTER_MS);
            const waitMs = baseDelay + jitter - (nowTs - this._lastBubbleAt);
            if (waitMs > 0) {
                await new Promise((r) => setTimeout(r, waitMs));
            }
        }
        this._lastBubbleAt = now();
    }

    _enqueueBubble(text, taskFn) {
        const run = async () => {
            await this._waitBubbleDelay(text);
            try {
                return await taskFn();
            } finally {
                this._lastBubbleAt = now();
            }
        };
        this._bubbleChain = (this._bubbleChain || Promise.resolve()).then(run, run);
        return this._bubbleChain;
    }

    _hasActiveWs() {
        for (const ws of this._wsClients) {
            if (ws && (ws.readyState === 1 || ws.readyState === undefined)) return true;
        }
        return false;
    }

    _sendViaWs(userOpenid, text) {
        let sent = false;
        const payload = JSON.stringify({
            action: 'send_private_msg',
            params: {
                user_id: Number(userOpenid) || userOpenid,
                message: String(text),
            },
            echo: `qq_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        });
        for (const ws of Array.from(this._wsClients)) {
            try {
                ws.send(payload);
                sent = true;
            } catch {
                this._wsClients.delete(ws);
            }
        }
        return sent;
    }

    async attachWs(token, server) {
        const acc = await this.s.get('acc');
        if (acc && acc.hookToken && token && token !== acc.hookToken) {
            try { server.close(1008, 'bad token'); } catch {}
            return;
        }
        this._wsClients.add(server);
        const cleanup = () => { this._wsClients.delete(server); };
        server.addEventListener('close', cleanup);
        server.addEventListener('error', cleanup);
        server.addEventListener('message', async (event) => {
            let body;
            try {
                body = JSON.parse(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data));
            } catch {
                return;
            }
            if (!body || body.post_type !== 'message' || body.message_type !== 'private') return;
            const m = parseOneBot(body);
            if (!m.openid) return;
            const curAcc = (await this.s.get('acc')) || {};
            if (!curAcc.userOpenid) {
                if (m.text.replace(/\s+/g, '') !== String(curAcc.bindCode || '').trim()) return;
                const next = { ...curAcc, userOpenid: m.openid, bindCode: '', isNapcat: true, verifiedAt: now() };
                await this.s.put('acc', next);
                await this.s.put('qqReply', { msgId: m.id, at: now(), used: 0 });
                this._sendViaWs(m.openid, '绑定成功。现在可以直接和角色聊天了，发「/切换」换角色。');
                return;
            }
            if (m.openid !== curAcc.userOpenid) return;
            if (!curAcc.isNapcat) {
                curAcc.isNapcat = true;
                await this.s.put('acc', curAcc);
            }
            await this.s.put('qqReply', { msgId: m.id, at: now(), used: 0 });
            await this._enqueue([m]);
        });
    }

    async handleChannel(method, path, query, body) {
        switch (`${method} ${path}`) {
            case 'POST /qq/setup': return this.setup(body || {});
            case 'POST /qq/unbind': return this.unbind();
            case 'POST /qq/test': return this.sendTest();
            case 'POST /qq/rebind': return this.rebind();
            default: return null;
        }
    }

    _webhookUrl(acc, inboxId) {
        return `${acc.publicBase}/qq/hook/${encodeURIComponent(inboxId)}/${acc.hookToken}`;
    }

    async channelStatus() {
        const [acc, inboxId, lastUserAt] = await Promise.all([this.s.get('acc'), this.s.get('inbox'), this.s.get('lastUserAt')]);
        return {
            bound: !!acc,
            appId: acc?.appId || '',
            linked: !!acc?.userOpenid,
            bindCode: acc && !acc.userOpenid ? acc.bindCode : '',
            webhookUrl: acc && inboxId ? this._webhookUrl(acc, inboxId) : '',
            verifiedAt: acc?.verifiedAt || 0,
            lastUserAt: lastUserAt || 0,
        };
    }

    async setup(body) {
        const appId = String(body.appId || '').trim();
        const appSecret = String(body.appSecret || '').trim();
        if (!appId || !appSecret) return { status: 400, json: { error: 'appId / appSecret required' } };
        if (!body.publicBase) return { status: 400, json: { error: 'publicBase required' } };
        let tok;
        try {
            tok = await fetchAccessToken(appId, appSecret);
        } catch {
            tok = { token: 'napcat_local_token', expiresAt: now() + 86400000 * 365 };
        }
        const prev = (await this.s.get('acc')) || {};
        const same = prev.appId === appId;
        const acc = {
            appId, appSecret,
            hookToken: same && prev.hookToken ? prev.hookToken : randomToken(),
            publicBase: String(body.publicBase).replace(/\/+$/, ''),
            userOpenid: same ? (prev.userOpenid || '') : '',
            bindCode: same && prev.bindCode ? prev.bindCode : randomCode(),
            verifiedAt: same ? (prev.verifiedAt || 0) : 0,
            createdAt: prev.createdAt || now(),
            isNapcat: prev.isNapcat || false,
        };
        await this.s.put('acc', acc);
        await this.s.put('qqToken', tok);
        const inboxId = await this.s.get('inbox');
        return { json: { ok: true, webhookUrl: this._webhookUrl(acc, inboxId), bindCode: acc.userOpenid ? '' : acc.bindCode, linked: !!acc.userOpenid } };
    }

    async rebind() {
        const acc = await this.s.get('acc');
        if (!acc) return { status: 400, json: { error: 'not set up' } };
        acc.userOpenid = '';
        acc.bindCode = randomCode();
        await this.s.put('acc', acc);
        await this.s.delete('qqReply');
        return { json: { ok: true, bindCode: acc.bindCode } };
    }

    async unbind() {
        await Promise.all(['acc', 'qqToken', 'qqReply', 'pending', 'pendingSince', 'seen'].map((k) => this.s.delete(k)));
        await this.hooks.schedule(null);
        return { json: { ok: true } };
    }

    async sendTest() {
        const acc = await this.s.get('acc');
        if (acc?.isNapcat && acc?.userOpenid) {
            if (this._hasActiveWs()) {
                this._sendViaWs(acc.userOpenid, '糯叽叽已连接 QQ。直接回这条消息就能和角色聊天，发「/切换」换角色。');
            }
            return { json: { ok: true } };
        }
        const opened = await this.openChannel();
        if (!opened?.chan) return { status: 400, json: { ok: false, error: opened?.reason || 'not set up' } };
        try {
            await opened.chan.sendText('糯叽机已连接 QQ。直接回这条消息就能和角色聊天，发「/切换」换角色。');
            return { json: { ok: true } };
        } catch (e) {
            return { status: 502, json: { ok: false, error: String(e?.message || e) } };
        }
    }

    async _token(acc) {
        const t = await this.s.get('qqToken');
        if (t?.token && t.expiresAt - now() > 120000) return t.token;
        try {
            const fresh = await fetchAccessToken(acc.appId, acc.appSecret);
            await this.s.put('qqToken', fresh);
            return fresh.token;
        } catch {
            return 'napcat_local_token';
        }
    }

    _chanFor(acc) {
        const base = super._chanFor({ ...acc, provider: null });
        const self = this;

        if (acc.isNapcat) {
            const pushNapcat = async (text) => {
                if (!text) return { ok: true };
                const msg = String(text);
                const httpUrl = self.env?.NAPCAT_HTTP_URL;
                const hasHttp = Boolean(httpUrl && !/127\.0\.0\.1|localhost/i.test(httpUrl));
                const hasWs = self._hasActiveWs();

                if (hasWs || hasHttp) {
                    await self._enqueueBubble(msg, async () => {
                        let delivered = false;
                        if (self._hasActiveWs()) {
                            delivered = self._sendViaWs(acc.userOpenid, msg);
                        }
                        if (!delivered && hasHttp) {
                            const headers = { 'Content-Type': 'application/json' };
                            if (self.env?.NAPCAT_TOKEN) headers['Authorization'] = `Bearer ${self.env.NAPCAT_TOKEN}`;
                            await fetch(`${String(httpUrl).replace(/\/+$/, '')}/send_private_msg`, {
                                method: 'POST',
                                headers,
                                body: JSON.stringify({ user_id: Number(acc.userOpenid) || acc.userOpenid, message: msg }),
                            }).catch(() => {});
                            delivered = true;
                        }
                        if (!delivered) {
                            self._napcatCollector.push(msg);
                            self._napcatLastPushAt = now();
                        }
                    });
                } else {
                    self._napcatCollector.push(msg);
                    self._napcatLastPushAt = now();
                }
                return { ok: true };
            };
            return {
                budget: Infinity,
                takeNew: base.takeNew,
                sendText: (text) => pushNapcat(text),
                sendSticker: async (url) => pushNapcat(`[CQ:image,file=${await self._mediaUrl(acc, url)}]`),
                sendVideo: async (url) => pushNapcat(`[CQ:video,file=${await self._mediaUrl(acc, url)}]`),
                sendVoice: async (mp3) => {
                    const id = await self._putPublic(mp3, 'audio/mpeg', 'mp3');
                    const u = self._pubUrl(acc, await self.s.get('inbox'), id);
                    return pushNapcat(`[CQ:record,file=${u}]`);
                },
                typing: async () => {},
            };
        }

        const path = `/v2/users/${encodeURIComponent(acc.userOpenid)}`;
        async function send(body) {
            return self._enqueueBubble(body?.content || '', async () => {
                const token = await self._token(acc);
                const ctx = await self.s.get('qqReply');
                if (ctx?.msgId && now() - ctx.at < PASSIVE_WINDOW_MS && (ctx.used || 0) < PASSIVE_MAX) {
                    const seq = (ctx.used || 0) + 1;
                    try {
                        const r = await qqCall(token, 'POST', `${path}/messages`, { ...body, msg_id: ctx.msgId, msg_seq: seq });
                        await self.s.put('qqReply', { ...ctx, used: seq });
                        return r;
                    } catch (e) {
                        if (!isPassiveExpired(e)) throw e;
                        await self.s.put('qqReply', { ...ctx, used: PASSIVE_MAX });
                    }
                }
                return qqCall(token, 'POST', `${path}/messages`, { ...body, msg_seq: Math.floor(Math.random() * 1e6) + 1 });
            });
        }

        async function upload(fileType, extra) {
            const token = await self._token(acc);
            const up = await qqCall(token, 'POST', `${path}/files`, { file_type: fileType, srv_send_msg: false, ...extra });
            if (!up?.file_info) throw new Error('QQ upload: no file_info');
            return up.file_info;
        }

        async function sendMedia(fileType, url, bytes) {
            let fileInfo = null;
            let firstErr = null;
            if (bytes?.length) {
                try { fileInfo = await upload(fileType, { file_data: bytesToB64(bytes) }); } catch (e) { firstErr = e; }
            }
            if (!fileInfo) {
                try { fileInfo = await upload(fileType, { url }); } catch (e) { throw firstErr || e; }
            }
            return send({ msg_type: 7, media: { file_info: fileInfo } });
        }

        async function bytesOf(ref) {
            const local = await self.loadSticker(ref);
            if (local) return local.bytes;
            if (!/^https?:\/\//i.test(String(ref || ''))) return null;
            try {
                const res = await fetch(ref);
                if (!res.ok) return null;
                const b = new Uint8Array(await res.arrayBuffer());
                return b.length && b.length <= 20 * 1024 * 1024 ? b : null;
            } catch { return null; }
        }

        return {
            budget: Infinity,
            takeNew: base.takeNew,
            sendText: (text) => send({ msg_type: 0, content: text }),
            sendSticker: async (url) => sendMedia(FileType.IMAGE, await self._mediaUrl(acc, url), await bytesOf(url)),
            sendVideo: async (url) => sendMedia(FileType.VIDEO, await self._mediaUrl(acc, url), await bytesOf(url)),
            async sendVoice(mp3, label) {
                const id = await self._putPublic(mp3, 'audio/mpeg', 'mp3');
                const url = self._pubUrl(acc, await self.s.get('inbox'), id);
                try {
                    await sendMedia(FileType.VOICE, url, mp3);
                } catch {
                    await sendMedia(FileType.FILE, `${url}?name=${encodeURIComponent(`${label || 'voice'}.mp3`)}`, mp3);
                }
            },
            async typing(on) {
                if (!on || this._typed) return;
                this._typed = true;
                try {
                    const ctx = await self.s.get('qqReply');
                    if (ctx?.msgId && now() - ctx.at < PASSIVE_WINDOW_MS && (ctx.used || 0) < PASSIVE_MAX - 1) {
                        await send({ msg_type: 6, input_notify: { input_type: 1, input_second: 60 } });
                    }
                } catch {}
            },
        };
    }

    async openChannel() {
        const acc = await this.s.get('acc');
        if (!acc) return { reason: 'not set up' };
        if (!acc.userOpenid) return { reason: 'not linked' };
        return { chan: this._chanFor(acc) };
    }

    async webhook(token, headers, raw) {
        const acc = await this.s.get('acc');
        if (!acc || (acc.hookToken && token && token !== acc.hookToken)) return { status: 404, json: { error: 'not found' } };
        let body;
        try { body = JSON.parse(raw); } catch { return { status: 400, json: { error: 'invalid json' } }; }

        if (body?.post_type) {
            if (body.post_type !== 'message' || body.message_type !== 'private') return { json: {} };
            const m = parseOneBot(body);
            if (!m.openid) return { json: {} };

            if (!acc.userOpenid) {
                if (m.text.replace(/\s+/g, '') !== String(acc.bindCode || '').trim()) return { json: {} };
                const next = { ...acc, userOpenid: m.openid, bindCode: '', isNapcat: true, verifiedAt: now() };
                await this.s.put('acc', next);
                await this.s.put('qqReply', { msgId: m.id, at: now(), used: 0 });
                return { json: { reply: '绑定成功。现在可以直接和角色聊天了，发「/切换」换角色。' } };
            }
            if (m.openid !== acc.userOpenid) return { json: {} };
            if (!acc.isNapcat) {
                acc.isNapcat = true;
                await this.s.put('acc', acc);
            }

            this._napcatCollector = [];
            this._napcatLastPushAt = 0;
            const turn = ++this._napcatTurn;
            await this.s.put('qqReply', { msgId: m.id, at: now(), used: 0 });
            await this._enqueue([m]);

            // 若已有活跃 WebSocket 长连接，回复会直接由 pushNapcat 按气泡间隔逐条推送
            if (this._hasActiveWs()) {
                return { json: {} };
            }

            // HTTP Webhook 模式下最长等待 400 秒，防止几秒断连导致回复丢失
            const startAt = now();
            while (turn === this._napcatTurn && now() - startAt < NAPCAT_WAIT_TIMEOUT_MS) {
                await new Promise((r) => setTimeout(r, NAPCAT_POLL_INTERVAL_MS));
                if (turn !== this._napcatTurn) break;
                if (this._napcatCollector.length > 0) {
                    if (now() - this._napcatLastPushAt >= NAPCAT_QUIET_SETTLE_MS) break;
                } else {
                    const fn = this.runOnce || this.flush || this._flush || this.tick || this._tick;
                    if (typeof fn === 'function' && (now() - startAt) % 2000 < NAPCAT_POLL_INTERVAL_MS) {
                        try { await fn.call(this); } catch {}
                    }
                }
            }

            if (this._napcatCollector.length) {
                const replyText = this._napcatCollector.splice(0).join('\n');
                return { json: { reply: replyText, auto_escape: false } };
            }
            return { json: {} };
        }

        if (body?.op === 13) {
            await this.s.put('acc', { ...acc, verifiedAt: now() });
            return { json: await qqValidationReply(acc.appSecret, body.d) };
        }
        if (!(await qqVerify(acc.appSecret, headers, raw))) return { status: 401, json: { error: 'bad signature' } };
        const ack = { json: { op: 12 } };
        if (body?.op !== 0 || body?.t !== 'C2C_MESSAGE_CREATE') return ack;
        const m = parseC2c(body.d);
        if (!m.openid) return ack;

        if (!acc.userOpenid) {
            if (m.text.replace(/\s+/g, '') !== acc.bindCode) return ack;
            const next = { ...acc, userOpenid: m.openid, bindCode: '' };
            await this.s.put('acc', next);
            await this.s.put('qqReply', { msgId: m.id, at: now(), used: 0 });
            await this._chanFor(next).sendText('绑定成功。现在可以直接和角色聊天了，发「/切换」换角色。').catch((e) => {
                this.lastWarn = { at: now(), text: `QQ 发送失败：${e?.message || e}` };
            });
            return ack;
        }
        if (m.openid !== acc.userOpenid) return ack;
        await this.s.put('qqReply', { msgId: m.id, at: now(), used: 0 });
        await this._enqueue([m]);
        return ack;
    }
}