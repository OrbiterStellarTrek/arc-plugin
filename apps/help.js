import plugin from '../../../lib/plugins/plugin.js'
import api from '../model/api/client.js'
import config from '../model/config.js'
import { allServers } from '../model/api/servers.js'
import { escapeRegExp } from '../model/util.js'

// 指令头：包成函数，每次调用实时读取配置，改 cmdhead 免重启（配合配置监听）
const H = () => escapeRegExp(config.cmdhead)
const c = () => config.cmdhead

export class arcHelp extends plugin {
    constructor() {
        super({
            name: 'arc-帮助',
            dsc: 'Arcaea 查分帮助 / 服务状态',
            event: 'message',
            priority: 1000,
            rule: [
                // 保持入口宽松，状态命令在处理函数内校验尾随参数
                { reg: `^[#/]${H()}\\s*(帮助|help|菜单)\\s*(?:\\S+)?\\s*$`, fnc: 'help' },
                { reg: `^[#/]${H()}\\s*(状态|status)\\s*(?:\\S+)?\\s*$`, fnc: 'status' },
            ],
        })
    }

    async help(e) {
        const msg = [
            'Arcaea 查分帮助',
            `/${c()} bind <9位好友码>    绑定账号`,
            `/${c()} mybind              查看当前绑定`,
            `/${c()} unbind              解除默认数据源的绑定`,
            `/${c()}数据源            查看 / 切换默认数据源`,
            `/${c()} b50                 查询 B50 成绩单`,
            `/${c()} b50 last            查看上次 B50`,
            `/${c()} b50cd               查看 B50 查询冷却剩余时间`,
            `/${c()} song <曲> <难度>    查询单曲`,
            `/${c()} calc <分数> <定数>  计算单曲潜力值`,
            `/${c()} status              查分服务状态`,
            '绑定时自动识别国服 / 国际服，查询默认使用你的数据源',
        ]
        if (e.isMaster) {
            msg.push(
                `/${c()} assets              查看资源版本（本地 / 最新）`,
                `/${c()} update              在线增量更新曲绘等资源（主人）`,
                `（主人看到的 /${c()}status 里会带上号池存活情况）`
            )
        }
        await e.reply(msg.join('\n'))
        return true
    }

    /**
     * #a状态：展示所有查分后端的状态。
     * 号池存活情况原本是独立的 #a号池，现已并入这里（仅主人可见）。
     */
    async status(e) {
        if (!new RegExp(`^[#/]${H()}\\s*(?:状态|status)\\s*$`, 'i').test(e.msg)) {
            return e.reply(`用法：/${c()}状态`, true)
        }
        const targets = allServers()
        const results = await Promise.allSettled(targets.map(async (srv) => {
            if (!srv.configured) {
                return `【${srv.name}】未配置：请在 config/config.yaml 填写 servers.${srv.id}.base_url`
            }
            const client = api.use(srv.id)
            const h = await client.health()
            const a = h.assets || {}
            const lines = [
                `【${srv.name}】查分服务：${h.status || '?'}（${h.name || ''}）`,
                `后端：${h.backend || '?'} ${h.backend_version || ''}`,
                `渲染器：${h.renderer || '?'}`,
                `曲谱就绪：${a.charts_loaded ? '是' : '否'} / 曲目就绪：${a.songs_loaded ? '是' : '否'}`,
                `缓存图：${a.cache_images ?? 0} 张（${a.cache_mib ?? 0} MiB）`,
                `B50 冷却：${h.b50_cooldown_seconds ? `${h.b50_cooldown_seconds} 秒` : '未启用'}`,
            ]
            // 号池属于运维信息，只给主人看
            if (e.isMaster) lines.push(await this.#poolLine(client))
            return lines.join('\n')
        }))
        const out = results.map((result, i) => {
            if (result.status === 'fulfilled') return result.value
            const err = result.reason
            return `【${targets[i].name}】连接失败：${err?.message || err}`
        })
        await e.reply(out.join('\n\n'))
        return true
    }

    /** 号池一行；后端没有号池接口（如国际服那套 invtwd-v1）或查询失败时给简短说明 */
    async #poolLine(client) {
        try {
            const { total, alive } = await client.poolSummary()
            return `号池：存活 ${alive} / 总数 ${total}`
        } catch (err) {
            if (err?.status === 404) return '号池：该后端无号池接口'
            return `号池：查询失败（${err?.message || err}）`
        }
    }
}
