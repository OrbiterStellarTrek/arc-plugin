import fs from 'node:fs'
import api from './api/client.js'
import { allServers, defaultServerId } from './api/servers.js'

const dataDir = new URL('../data/', import.meta.url)
const recordFile = new URL('../data/user-servers.json', import.meta.url)
const tempFile = new URL(`user-servers.json.${process.pid}.tmp`, dataDir)
const unboundCache = new Map()
const UNBOUND_TTL_MS = 300_000
const recordKey = (userId, botId) => `${userId}@${botId || 'default'}`

function readRecords() {
    try {
        const records = JSON.parse(fs.readFileSync(recordFile, 'utf8'))
        if (records && typeof records === 'object' && !Array.isArray(records)) return records
    } catch { /* 文件尚未创建或已损坏，从空记录开始 */ }
    return {}
}

function writeRecords(records) {
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(tempFile, JSON.stringify(records, null, 4) + '\n')
    fs.renameSync(tempFile, recordFile)
}

export function getRecord(userId, botId) {
    const record = readRecords()[recordKey(userId, botId)]
    if (typeof record?.server !== 'string' || !Array.isArray(record.bound)) return null
    if (!record.bound.every((id) => typeof id === 'string')) return null
    return record
}

export function saveRecord(userId, botId, { server, bound }) {
    const key = recordKey(userId, botId)
    const records = readRecords()
    records[key] = { server, bound, updatedAt: Math.floor(Date.now() / 1000) }
    writeRecords(records)
    unboundCache.delete(key)
}

export function deleteRecord(userId, botId) {
    const key = recordKey(userId, botId)
    const records = readRecords()
    if (Object.hasOwn(records, key)) {
        delete records[key]
        writeRecords(records)
    }
    unboundCache.delete(key)
}

/** 404 确定未绑定，其余错误保留为未知状态 */
export async function probeBoundServers(userId, botId) {
    const targets = allServers().filter((srv) => srv.configured)
    const results = await Promise.allSettled(targets.map(({ id }) => api.use(id).getBinding(userId, botId)))
    const bound = []
    const uncertain = []
    results.forEach((result, i) => {
        const { id } = targets[i]
        if (result.status === 'fulfilled') bound.push(id)
        else if (result.reason?.status !== 404) uncertain.push(id)
    })
    return { bound, uncertain }
}

/** 无本地记录时迁移旧绑定，只缓存确定未绑定的结果 */
export async function resolveUserServer(userId, botId) {
    let record = getRecord(userId, botId)
    if (record) return { serverId: record.server, bound: record.bound }

    const key = recordKey(userId, botId)
    const cachedAt = unboundCache.get(key)
    if (cachedAt !== undefined && Date.now() - cachedAt < UNBOUND_TTL_MS) return null
    unboundCache.delete(key)

    const { bound, uncertain } = await probeBoundServers(userId, botId)
    // 探测期间用户可能已完成绑定，以新写入的本地记录为准。
    record = getRecord(userId, botId)
    if (record) return { serverId: record.server, bound: record.bound }
    if (!bound.length) {
        if (!uncertain.length) unboundCache.set(key, Date.now())
        return null
    }

    const preferred = defaultServerId()
    const serverId = bound.includes(preferred) ? preferred : bound[0]
    saveRecord(userId, botId, { server: serverId, bound })
    return { serverId, bound }
}
