import plugin from '../../../lib/plugins/plugin.js'
import { segment } from 'oicq'
import api, { ArcApiError } from '../model/api/client.js'
import config from '../model/config.js'
import { serverName } from '../model/api/servers.js'
import { resolveUserServer } from '../model/userServer.js'
import { renderB30 } from '../model/render/arcb30.js'
import { b50ResultToRaw } from '../model/data/mapResult.js'
import { pickTarget, friendlyError, formatTime, escapeRegExp, splitServerTag } from '../model/util.js'

/** oicq 的 segment.at 只认数字 QQ，字符串会生成 at 0，这里统一转一下 */
const atId = (id) => {
    const n = Number(id)
    return Number.isFinite(n) && n > 0 ? n : String(id)
}

// 指令头：包成函数，每次调用实时读取配置，改 cmdhead 免重启（配合配置监听）
const H = () => escapeRegExp(config.cmdhead)
// 剥掉末尾服标签后的合法命令形态，不匹配则回用法提示
const B50 = () => new RegExp(`^[#/]${H()}\\s*(?:b50|B50|查分|bests)\\s*(?:last|上次|历史)?\\s*$`)
const B50CD = () => new RegExp(`^[#/]${H()}\\s*(?:b50cd|冷却|cd)\\s*$`)
const unboundHint = () => `还没绑定好友码，先发 #${config.cmdhead}绑定 <9位好友码>（会自动识别国服 / 国际服）`

export class arcB50 extends plugin {
    constructor() {
        super({
            name: 'arc-b50',
            dsc: 'Arcaea B50 查询',
            event: 'message',
            priority: 1000,
            rule: [
                // 兼容旧命令的尾随参数，处理函数会剥掉旧服标签再校验
                { reg: `^[#/]${H()}\\s*(?:b50cd|冷却|cd)\\s*(?:\\S+)?\\s*$`, fnc: 'cooldown' },
                { reg: `^[#/]${H()}\\s*(?:b50|B50|查分|bests)\\s*(?:last|上次|历史)?\\s*(?:\\S+)?\\s*$`, fnc: 'b50' },
            ],
        })
    }

    async b50(e) {
        const { userId, botId } = pickTarget(e)
        const { msg } = splitServerTag(e.msg, { glued: true })
        if (!B50().test(msg)) {
            return e.reply(`用法：#${config.cmdhead}b50 [上次]`, true)
        }
        const resolved = await resolveUserServer(userId, botId)
        if (!resolved) {
            await e.reply(unboundHint(), true)
            return true
        }
        const serverApi = api.use(resolved.serverId)
        const fromName = serverName(resolved.serverId)
        // 带 last/上次/历史 时直接读最近一次快照，不触发新查询
        if (/(?:last|上次|历史)\s*$/i.test(msg)) return this.#sendLast(e, userId, botId, serverApi, fromName)
        let result
        const startedAt = Date.now()
        try {
            const submit = await serverApi.submitB50(userId, botId)
            if (submit.status === 'completed' && submit.result) {
                result = submit.result
            } else {
                const eta = Number(submit.eta_seconds)
                const etaText = Number.isFinite(eta) && eta > 0 ? `预计 ${Math.max(1, Math.round(eta))} 秒后查询完毕。` : ''
                const pos = Number(submit.queue_position) || 1
                const queueText = pos > 1 ? `已加入查询队列（第 ${pos} 位）！` : '已加入查询队列！'
                await e.reply([segment.at(atId(userId)), ` ${queueText}${etaText}`], true)
                const job = await serverApi.waitJob(submit.job_id, {
                    maxWaitMs: config.get('poll.b50_max_wait_ms', 180000),
                })
                if (job.status === 'failed') {
                    return e.reply(`B50 查询失败：${job.error || job.error_code || '未知错误'}`, true)
                }
                result = job.result
            }
        } catch (err) {
            // B50 一律本地渲染：慢查询/冷却时回退「拉服务器最近数据(JSON) → 本地出图」
            const elapsed = (Date.now() - startedAt) / 1000
            const cooling = err instanceof ArcApiError && err.code === 'B50_COOLDOWN'
            const slow = err instanceof ArcApiError
                && (err.code === 'network_error' || err.code === 'poll_timeout')
            const note = cooling
                ? `\n（B50 冷却中${cooldownHint(err)}，先渲染上一次的数据）`
                : `\n（查询超时 ${elapsed.toFixed(0)}s，先渲染上一次的数据）`
            try {
                if (await this.#renderLast(e, userId, botId, serverApi, fromName, note)) return true
            } catch { /* 无最近快照或渲染失败，走下方错误提示 */ }
            return e.reply(friendlyError(err, { what: 'B50 查询', elapsed }), true)
        }

        if (!result) return e.reply('B50 查询没有返回结果\n请联系皮梦/班尼特处理喵', true)

        try {
            const parts = [segment.at(atId(userId)), segment.image(await this.#render(result, e))]
            // 文字各行合并成单段，行间用换行分隔；不加开头换行，避免非官方 Bot 下
            // 图片与文字之间出现一行空白（官方 Bot 的被动回复 @ 会占住该位置，非官方没有）
            const lines = []
            const extra = resultMsg(result)
            if (extra) lines.push(extra)
            lines.push(`数据来自：${fromName}`)
            parts.push(lines.join('\n'))
            await e.reply(parts, true)
        } catch (err) {
            await e.reply(`B50 渲染失败：${err?.message || err}`, true)
        }
        return true
    }

    /** #ab50cd：查看默认数据源的 B50 冷却剩余时间（只读，不触发查询） */
    async cooldown(e) {
        const { userId, botId } = pickTarget(e)
        const { msg } = splitServerTag(e.msg, { glued: true })
        if (!B50CD().test(msg)) {
            return e.reply(`用法：#${config.cmdhead}b50cd`, true)
        }
        const resolved = await resolveUserServer(userId, botId)
        if (!resolved) {
            await e.reply(unboundHint(), true)
            return true
        }
        const serverApi = api.use(resolved.serverId)
        const fromName = serverName(resolved.serverId)
        try {
            const cd = await serverApi.getB50Cooldown(userId, botId)
            const s = Number(cd.retry_after_seconds) || 0
            const from = `（${fromName}）`
            if (cd.can_query || s <= 0) {
                return e.reply(`B50${from} 现在可以查询，发送 #${config.cmdhead}b50 即可`, true)
            }
            const left = s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`
            const at = cd.available_at ? `，约 ${formatTime(cd.available_at)} 恢复` : ''
            return e.reply(`B50${from} 冷却中，剩余 ${left}${at}\n期间可用「#${config.cmdhead}b50 last」查看上次结果`, true)
        } catch (err) {
            return e.reply(friendlyError(err, { what: '查询 B50 冷却' }), true)
        }
    }

    /** #ab50 last：读最近一次成功 B50 快照（JSON）本地出图，秒回、不查后端 */
    async #sendLast(e, userId, botId, serverApi, fromName) {
        try {
            await this.#renderLast(e, userId, botId, serverApi, fromName)
        } catch (err) {
            await e.reply(friendlyError(err, { what: '读取上次 B50' }), true)
        }
        return true
    }

    /**
     * 拉服务器最近一次成功 B50 快照（JSON）并本地渲染发出。
     * 不使用服务器出图；无快照（B50_CACHE_NOT_FOUND）或渲染失败时抛出，交调用方处理。
     * @returns {Promise<boolean>} 发送成功返回 true
     */
    async #renderLast(e, userId, botId, serverApi, fromName, extraNote = '') {
        const snap = await serverApi.getLastB50(userId, botId)
        const buf = await this.#render(snap.result, e)
        const parts = [segment.at(atId(userId)), segment.image(buf)]
        // 文字各行合并成单段，不加开头换行（见 b50() 同款注释）
        const lines = []
        const extra = resultMsg(snap.result)
        if (extra) lines.push(extra)
        let born = `生成于 ${formatTime(snap.generated_at)}`
        if (snap.cache_stale) born += '（算法版本已更新，建议重新 #ab50）'
        lines.push(born, `数据来自：${fromName}`)
        // extraNote 自带开头换行（如「\n（B50 冷却中…）」），直接接在文字末尾
        parts.push(lines.join('\n') + extraNote)
        await e.reply(parts, true)
        return true
    }

    /** 结果 → 本地渲染出图（读配置里的出图参数） */
    #render(result, e) {
        const raw = b50ResultToRaw(result)
        // 底部栏「Generated by」取「收到本次消息的 Bot」昵称；多账号在线时才准
        const bot = e?.bot ?? (e?.self_id != null ? globalThis.Bot?.[e.self_id] : undefined)
        if (typeof bot?.nickname === 'string') raw.botName = bot.nickname
        return renderB30(raw, {
            renderer: config.get('b50.renderer', 'auto'),
            scale: config.get('b50.scale', 3),
            type: config.get('b50.type', 'webp'),
            quality: config.get('b50.quality', 95),
        })
    }
}

/** 服务端附带的 result.msg（如「TIME: 68.27s」或 PTT 校验提示）；旧快照可能没有 */
function resultMsg(result) {
    const msg = result?.msg
    return typeof msg === 'string' ? msg.trim() : ''
}

/** B50_COOLDOWN 剩余时间提示，如「，剩余 8 分钟」 */
function cooldownHint(err) {
    const s = Number(err?.retryAfterSeconds)
    if (!Number.isFinite(s) || s <= 0) return ''
    if (s < 60) return `，剩余 ${s} 秒`
    return `，剩余 ${Math.ceil(s / 60)} 分钟`
}
