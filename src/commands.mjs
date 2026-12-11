// commands.mjs — 微信里的命令层（工作区切换 + 会话管理）
//
// 安全约束（P1-5 / P1-6）：
//   - /list 与 /use 仅暴露并允许接入归属于本 chatId 的会话，禁止越权接管桌面端/其他项目会话；
//   - /ws 受 workspaces.allowedRoots 约束（缺省 fail-closed）。

import { realpathSync } from 'node:fs'
import { resolveWorkspace, describeWorkspaces, isInside } from './core/workspaces.mjs'

function safeRealpath(p) {
  try { return realpathSync(p) } catch { return p }
}

export const COMMANDS = ['/help', '/ws', '/new', '/list', '/use', '/rename', '/del', '/status']

export function isCommand(text) {
  return String(text ?? '').trim().startsWith('/')
}

export const HELP_TEXT = [
  '可用命令：',
  '/ws [路径]        查看/切换当前工作区（工作区 = 新会话的工作目录）',
  '/new [标题]       在当前工作区开新会话（下一条消息生效）',
  '/list [n]         列出天枢侧全部会话（默认 10 条，标出当前接入的）',
  '/use <序号|id>    接入一个已存在的会话，继续推进（跨设备同步）',
  '/rename <标题>    重命名当前会话',
  '/del              归档当前会话（数据仍在磁盘，可从 /list 之外恢复）',
  '/status           查看当前工作区 / 会话 / 模型',
  '/help             本帮助',
].join('\n')

const shortId = (id) => String(id ?? '').slice(0, 8)

/** 把会话列表渲染成 IM 文本。currentId 用于标注「←当前」。 */
export function renderSessionList(sessions, currentId, limit = 10) {
  const sorted = [...sessions].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const slice = sorted.slice(0, limit)
  if (slice.length === 0) return '（天枢侧还没有会话）'
  const lines = [`最近会话（共 ${sorted.length} 个，显示前 ${slice.length}）：`]
  slice.forEach((s, i) => {
    const mark = s.id === currentId ? '  ←当前' : ''
    const title = s.title ? `「${s.title}」` : ''
    lines.push(`  ${i + 1}. ${shortId(s.id)} ${title} ${s.status ?? ''} ${s.cwd ?? ''}${mark}`)
  })
  lines.push('用 /use <序号> 接入其中一个。')
  return lines.join('\n')
}

/** 按序号（对照给定顺序）或 id 前缀解析目标会话。 */
export function resolveSessionRef(ref, ordered) {
  const raw = String(ref ?? '').trim()
  if (!raw) return { ok: false, error: '用法：/use <序号|id前缀>' }
  if (/^\d+$/.test(raw)) {
    const i = Number(raw) - 1
    if (i < 0 || i >= ordered.length) return { ok: false, error: `序号超出范围（1-${ordered.length}）` }
    return { ok: true, session: ordered[i] }
  }
  const hits = ordered.filter((s) => String(s.id).startsWith(raw))
  if (hits.length === 0) return { ok: false, error: `没有 id 以 ${raw} 开头的会话（先 /list）` }
  if (hits.length > 1) return { ok: false, error: `id 前缀 ${raw} 命中 ${hits.length} 个会话，再具体一点` }
  return { ok: true, session: hits[0] }
}

/**
 * 创建命令处理器。
 * @param {object} deps
 * @param {object} deps.client    tianshu-client（listSessions/resumeSession/createSession/...）
 * @param {object} deps.store     ChatSessionStore
 * @param {object} deps.wsConfig  resolveWorkspaceConfig 的结果 { aliases, allowedRoots }
 * @param {string} deps.defaultCwd 未设工作区时的默认 cwd（config.serve.cwd）
 * @param {Map}    deps.listCache chatId -> 上次 /list 的顺序（供 /use 按序号引用）
 * @param {object} deps.serverCfg 透传给 createSession 的 { model, approvalMode }
 */
export function createCommandHandler({ client, store, wsConfig, defaultCwd, listCache = new Map(), serverCfg = {} }) {
  const currentCwd = (chatId) => store.getCwd(chatId) ?? defaultCwd
  const isOwnedByChat = (chatId, session) => {
    if (!session?.id) return false
    if (typeof store.ownsSession === 'function' && store.ownsSession(chatId, session.id)) return true
    if (store.get?.(chatId) === session.id) return true
    if (session.title === `tianshu-bot:${chatId}`) return true
    return false
  }
  const filterOwnedSessions = (chatId, sessions) => (
    (sessions ?? []).filter((s) => isOwnedByChat(chatId, s))
  )

  return async function handle({ chatId, text, send }) {
    const raw = String(text ?? '').trim()
    if (!isCommand(raw)) return false
    const [cmd, ...rest] = raw.split(/\s+/)
    const arg = raw.slice(cmd.length).trim()

    switch (cmd) {
      case '/help':
        await send(chatId, HELP_TEXT)
        return true

      case '/ws': {
        if (!arg) {
          await send(chatId, describeWorkspaces(wsConfig, currentCwd(chatId)))
          return true
        }
        const r = resolveWorkspace(arg, wsConfig)
        if (!r.ok) { await send(chatId, `✗ ${r.error}`); return true }
        store.setCwd(chatId, r.cwd)
        await send(chatId, `✓ 当前工作区已切到 ${r.cwd}\n（/new 会在它下面建会话；已有会话的工作区不变，用 /new 或 /use）`)
        return true
      }

      case '/new': {
        const old = store.get(chatId)
        if (old) {
          try { await client.abort(old) } catch { /* 已结束/不存在，忽略 */ }
        }
        store.clearSession(chatId)
        const cwd = currentCwd(chatId)
        const title = arg ? `「${arg}」` : ''
        store.setCwd(chatId, cwd)
        await send(chatId, `✓ 已开新会话${title}，工作区 ${cwd}。下一条消息生效。`)
        return true
      }

      case '/list': {
        const n = Number(arg) > 0 ? Math.min(Number(arg), 30) : 10
        let sessions
        try {
          sessions = await client.listSessions()
        } catch (err) {
          await send(chatId, `✗ 拉取会话失败：${err?.message ?? err}`)
          return true
        }
        const owned = filterOwnedSessions(chatId, sessions)
        const sorted = [...owned].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        listCache.set(chatId, sorted)
        await send(chatId, renderSessionList(sorted, store.get(chatId), n))
        return true
      }

      case '/use': {
        let ordered = listCache.get(chatId)
        if (!ordered) {
          try {
            const owned = filterOwnedSessions(chatId, await client.listSessions())
            ordered = [...owned].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
            listCache.set(chatId, ordered)
          } catch (err) {
            await send(chatId, `✗ 拉取会话失败：${err?.message ?? err}`)
            return true
          }
        }
        const r = resolveSessionRef(arg, ordered)
        if (!r.ok) { await send(chatId, `✗ ${r.error}`); return true }
        const target = r.session
        if (!isOwnedByChat(chatId, target)) {
          await send(chatId, `✗ 拒绝接入：会话 ${shortId(target.id)} 不属于当前微信账号`)
          return true
        }
        if (target.cwd && Array.isArray(wsConfig?.allowedRoots) && wsConfig.allowedRoots.length > 0) {
          const realTargetCwd = safeRealpath(target.cwd)
          const allowed = wsConfig.allowedRoots.some((root) => isInside(realTargetCwd, safeRealpath(root)))
          if (!allowed) {
            await send(chatId, `✗ 拒绝接入：会话工作区 ${target.cwd} 不在允许的工作区根内`)
            return true
          }
        }
        try {
          await client.resumeSession(target.id)
        } catch (err) {
          await send(chatId, `✗ 接入失败（${shortId(target.id)}）：${err?.message ?? err}`)
          return true
        }
        store.set(chatId, target.id)
        if (target.cwd) store.setCwd(chatId, target.cwd) // 工作区随会话走
        await send(chatId, `✓ 已接入会话 ${shortId(target.id)}${target.title ? `「${target.title}」` : ''}\n工作区 ${target.cwd ?? '(未知)'}。后续消息进入这个会话。`)
        return true
      }

      case '/rename': {
        const sid = store.get(chatId)
        if (!sid) { await send(chatId, '✗ 当前没有接入会话（先 /new 或 /use）'); return true }
        if (!arg) { await send(chatId, '用法：/rename <新标题>'); return true }
        try {
          await client.patchSessionTitle(sid, arg)
          await send(chatId, `✓ 已重命名为「${arg}」`)
        } catch (err) {
          await send(chatId, `✗ 重命名失败：${err?.message ?? err}`)
        }
        return true
      }

      case '/del': {
        const sid = store.get(chatId)
        if (!sid) { await send(chatId, '✗ 当前没有接入会话'); return true }
        try {
          await client.archiveSession(sid)
        } catch (err) {
          await send(chatId, `✗ 归档失败：${err?.message ?? err}`)
          return true
        }
        store.clearSession(chatId)
        await send(chatId, `✓ 已归档会话 ${shortId(sid)}（本地已解绑；数据仍在磁盘）`)
        return true
      }

      case '/status': {
        const sid = store.get(chatId)
        const lines = [`工作区：${currentCwd(chatId)}`]
        lines.push(`会话：${sid ? shortId(sid) : '(未接入，发消息或 /new 新建)'}`)
        if (sid) {
          try {
            const rec = await client.getSession(sid)
            if (rec?.title) lines[1] = `会话：${shortId(sid)}「${rec.title}」`
            if (rec?.model) lines.push(`模型：${rec.model}`)
            if (rec?.status) lines.push(`状态：${rec.status}`)
          } catch { /* 详情拿不到就不显示 */ }
        }
        if (serverCfg.model) lines.push(`默认模型：${serverCfg.model}`)
        await send(chatId, lines.join('\n'))
        return true
      }

      default:
        await send(chatId, `未知命令 ${cmd}\n\n${HELP_TEXT}`)
        return true
    }
  }
}
