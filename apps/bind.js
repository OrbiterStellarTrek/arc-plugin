import plugin from '../../../lib/plugins/plugin.js'
import api from '../model/api/client.js'
import config from '../model/config.js'
import { allServers, serverName } from '../model/api/servers.js'
import { deleteRecord, resolveUserServer, saveRecord } from '../model/userServer.js'
import { pickTarget, friendlyError, escapeRegExp, parseServerTag, splitServerTag } from '../model/util.js'

// 指令头：包成函数，每次调用实时读取配置，改 cmdhead 免重启（配合配置监听）
const H = () => escapeRegExp(config.cmdhead)

// 命令入口宽松匹配，进入处理函数后再校验参数
const BIND = () => new RegExp(`^[#/]${H()}\\s*(?:绑定|bind)\\s*((?:[0-9]\\s*){9})\\s*$`, 'i')
const UNBIND = () => new RegExp(`^[#/]${H()}\\s*(?:解绑|unbind)\\s*$`, 'i')
const MYBIND = () => new RegExp(`^[#/]${H()}\\s*(?:我的绑定|查绑定|绑定查询|mybind)\\s*$`, 'i')
const SOURCE = () => new RegExp(`^[#/]${H()}\\s*(?:数据源|source)\\s*(\\S+)?\\s*$`, 'i')
const unboundHint = () => `还没绑定好友码，先发 #${config.cmdhead}绑定 <9位好友码>`
const bindingText = (binding) => `好友码 ${binding.friend_code}${binding.verified ? '（已验证）' : ''}`

export class arcBind extends plugin {
    constructor() {
        super({
            name: 'arc-绑定',
            dsc: 'Arcaea 好友码绑定与数据源',
            event: 'message',
            priority: 1000,
            rule: [
                // 允许尾随一个 token，由处理函数给出参数提示
                { reg: `^[#/]${H()}\\s*(绑定|bind)\\s*((?:[0-9]\\s*){9})\\s*(?:\\S+)?\\s*$`, fnc: 'bind' },
                { reg: `^[#/]${H()}\\s*(解绑|unbind)\\s*(?:\\S+)?\\s*$`, fnc: 'unbind' },
                { reg: `^[#/]${H()}\\s*(我的绑定|查绑定|绑定查询|mybind)\\s*(?:\\S+)?\\s*$`, fnc: 'query' },
                { reg: `^[#/]${H()}\\s*(?:数据源|source)\\s*(?:\\S+)?\\s*$`, fnc: 'source' },
            ],
        })
    }

    async bind(e) {
        const { userId, botId } = pickTarget(e)
        const { msg } = splitServerTag(e.msg, { glued: true })
        const m = msg.match(BIND())
        if (!m) {
            return e.reply(
                `好友码格式错误，应为 9 位数字，如 /${config.cmdhead} bind 114 514 191（国服 / 国际服会自动识别，无需注明）`,
                true,
            )
        }
        const friendCode = m[1].replace(/\s/g, '')
        const targets = allServers().filter((srv) => srv.configured)
        if (!targets.length) {
            return e.reply('请主人先在 config/config.yaml 配置查分后端', true)
        }

        // 探测前先记下各服已有绑定：{ code } 有绑定 / 'none' 确定没有 / 'unknown' 读取失败。
        // 判定落选后要据此把被探测写入覆盖掉的旧绑定恢复原状，避免误伤用户另一服的账号。
        const prev = new Map()
        await Promise.allSettled(targets.map(async ({ id }) => {
            try {
                const { binding } = await api.use(id).getBinding(userId, botId)
                prev.set(id, { code: binding.friend_code })
            } catch (err) {
                prev.set(id, err?.status === 404 ? 'none' : 'unknown')
            }
        }))

        // 同一组好友码同时发往各服绑定（并发，互不阻塞）
        const results = await Promise.allSettled(targets.map(({ id }) => api.use(id).putBinding(userId, friendCode, botId)))
        const byId = new Map(targets.map(({ id }, i) => [id, results[i]]))

        // 选服判定：只有国服后端会在绑定时校验好友码（无效直接 friend_not_found），
        // 国际服后端不校验（任何码都存、verified 恒为 false），故以国服结果为准：
        // 国服通过 → 这是国服码；国服明确查不到 → 推定为国际服码（国际服原本也无法在绑定时验码）。
        let winner = null
        const cn = byId.get('cn')
        if (cn?.status === 'fulfilled') {
            winner = 'cn'
        } else if (cn && cn.reason?.code !== 'friend_not_found') {
            // 国服后端异常（网络 / 认证等）：不落任何状态，先恢复国际服再报错
            if (byId.has('global')) await this.#restoreBinding('global', userId, botId, prev.get('global'), friendCode)
            return e.reply(friendlyError(cn.reason, { what: '绑定（国服）' }), true)
        } else if (byId.get('global')?.status === 'fulfilled') {
            winner = 'global'
        }

        if (!winner) {
            const names = targets.map(({ id }) => serverName(id)).join('和')
            if (results.every((result) => result.reason?.code === 'friend_not_found')) {
                return e.reply(`绑定失败：好友码 ${friendCode} 在${names}${targets.length > 1 ? '都' : ''}查不到，请核对 9 位数字是否正确`, true)
            }
            const lines = results.map((result, i) => friendlyError(result.reason, {
                what: `绑定（${serverName(targets[i].id)}）`,
            }))
            return e.reply(lines.join('\n'), true)
        }

        // 落选服恢复探测前的绑定：国服落选时其 PUT 已被后端拒绝、旧绑定原样保留，无需处理；
        // 国际服落选时探测 PUT 已把新码写进去，必须按 prev 还原（原本没有就删掉）。
        if (winner === 'cn' && byId.has('global')) {
            await this.#restoreBinding('global', userId, botId, prev.get('global'), friendCode)
        }

        // bound 以还原后的真实状态为准：胜者恒有；落选服仅在探测前就有自己绑定时计入
        const bound = targets.map(({ id }) => id).filter((id) => id === winner || prev.get(id)?.code)
        saveRecord(userId, botId, { server: winner, bound })

        const { binding } = byId.get(winner).value
        const next = `现在可以使用 /${config.cmdhead} b50 查询了`
        if (bound.length > 1) {
            const other = bound.find((id) => id !== winner)
            await e.reply([
                `绑定成功：${bound.map(serverName).join('和')}都绑上了`,
                `默认数据源：${serverName(winner)}，可用 /${config.cmdhead}数据源 ${serverName(other)} 切换`,
                next,
            ].join('\n'), true)
        } else {
            await e.reply(`绑定成功（${serverName(winner)}）：${bindingText(binding)}\n${next}`, true)
        }
        return true
    }

    /** 把某服的绑定恢复到探测前：原本有码就写回原码，原本没有就删掉探测写入；状态未知时不动 */
    async #restoreBinding(serverId, userId, botId, prevState, triedCode) {
        try {
            if (prevState?.code) {
                if (prevState.code !== triedCode) await api.use(serverId).putBinding(userId, prevState.code, botId)
            } else if (prevState === 'none') {
                await api.use(serverId).deleteBinding(userId, botId)
            }
        } catch { /* 恢复失败不阻塞主流程，下次绑定或 #a数据源 现场探测会自愈 */ }
    }

    async unbind(e) {
        const { userId, botId } = pickTarget(e)
        if (!UNBIND().test(e.msg)) return e.reply(`用法：/${config.cmdhead}解绑`, true)
        const resolved = await resolveUserServer(userId, botId)
        if (!resolved) return e.reply(unboundHint(), true)

        const { serverId } = resolved
        try {
            await api.use(serverId).deleteBinding(userId, botId)
        } catch (err) {
            if (err?.status !== 404) return e.reply(friendlyError(err, { what: '解绑' }), true)
        }

        const bound = resolved.bound.filter((id) => id !== serverId)
        const lines = [`已解绑（${serverName(serverId)}）好友码`]
        if (bound.length) {
            const server = bound[0]
            saveRecord(userId, botId, { server, bound })
            lines.push(`默认数据源已切到${serverName(server)}`)
        } else {
            deleteRecord(userId, botId)
        }
        await e.reply(lines.join('\n'), true)
        return true
    }

    async query(e) {
        const { userId, botId } = pickTarget(e)
        if (!MYBIND().test(e.msg)) return e.reply(`用法：/${config.cmdhead}我的绑定`, true)
        const resolved = await resolveUserServer(userId, botId)
        if (!resolved) return e.reply(unboundHint(), true)

        const { serverId, bound } = resolved
        const results = await Promise.allSettled(bound.map((id) => api.use(id).getBinding(userId, botId)))
        const lines = results.map((result, i) => {
            const text = result.status === 'fulfilled' ? bindingText(result.value.binding) : '读取失败'
            return `${serverName(bound[i])}：${text}`
        })
        await e.reply([`默认数据源：${serverName(serverId)}`, ...lines].join('\n'), true)
        return true
    }

    async source(e) {
        const { userId, botId } = pickTarget(e)
        const m = String(e.msg ?? '').match(SOURCE())
        const param = m?.[1]
        const target = parseServerTag(param)
        if (!m || (param && !target)) return e.reply(`用法：/${config.cmdhead}数据源 [国服|国际服]`, true)

        const resolved = await resolveUserServer(userId, botId)
        if (!resolved) return e.reply(unboundHint(), true)
        const { serverId, bound } = resolved
        if (!target) {
            return e.reply([
                `当前默认数据源：${serverName(serverId)}`,
                `已绑定：${bound.map(serverName).join('、')}`,
                `可用 /${config.cmdhead}数据源 <国服|国际服> 切换`,
            ].join('\n'), true)
        }

        const name = serverName(target)
        if (target === serverId) return e.reply(`当前默认数据源已经是${name}`, true)
        if (!bound.includes(target)) {
            try {
                await api.use(target).getBinding(userId, botId)
            } catch (err) {
                if (err?.status === 404) {
                    return e.reply(`你还没在${name}绑定，无法切换；重新发送 /${config.cmdhead}绑定 <好友码> 会自动探测国服与国际服`, true)
                }
                return e.reply(friendlyError(err, { what: '切换数据源' }), true)
            }
            bound.push(target)
        }

        saveRecord(userId, botId, { server: target, bound })
        await e.reply(`已切换默认数据源为${name}`, true)
        return true
    }
}
