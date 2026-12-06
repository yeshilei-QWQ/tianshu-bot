// progress.mjs — 长任务进度上报（纯函数层，便于单测）
//
// 为什么需要它：桥此前只在**一轮完全跑完**之后才发消息（bridge.mjs runTurn 的
// flush）。天枢一轮可以跑几分钟（多轮工具调用），这段悬停期微信端完全静默——
// 用户无从判断「收到了、正在跑」还是「消息丢了」，只能干等。
//
// 数据源是 serve 的事件流，两个信号源（优先级从高到低）：
//   1. todo_state  data.items = [{ id, content, status }]
//      —— agent 自己声明的任务清单，status ∈ pending|in_progress|completed。
//         最能回答「走到哪一步」，有它就优先用。
//   2. tool_use    data = { id, name, input }
//      —— 没清单时退化为「最近做了什么」的流水。
//
// 上报纪律（每条消息在用户手机上都是一次打扰，默认从严）：
//   - 短任务一律沉默：本轮耗时 < startAfterMs 时不上报。绝大多数问答落在这里，
//     保持消息流干净（这是本模块最重要的默认值）。
//   - 长任务节流：两次上报间隔 ≥ minIntervalMs。
//   - 无新信息不报：步数与清单都没变化就不重复刷屏。
//
// 契约来源（改前先核对，勿凭记忆）：
//   tianshu-harness src/agent/event-tap.ts        → tool_use 的 data 形状
//   tianshu-harness src/server/session-manager.ts → extractTodoState（todo_state）

// 默认节拍：首次上报在 60 秒，之后每 60 秒一条。原值 20s/25s 是拍脑袋定的，实测
// 多数问答在 20 秒内就跑完了——那个阈值会对着普通对话误报进度，反而添乱。60 秒
// 只覆盖真正需要等待的长任务。
export const DEFAULT_START_AFTER_MS = 60_000
export const DEFAULT_MIN_INTERVAL_MS = 60_000

/**
 * 一轮多久没有新事件就算「流停了」。
 *
 * 判定必须同时满足三个条件（见 shouldAbandonTurn），只盯时间是错的：单个长工具
 * （npm install / sleep / 大测试套件）执行期间 serve 本就不发事件，实测一次
 * `sleep 40` 在 tool_use 后静默 20.3 秒才等到下一个事件——只看时间会把正常长任务
 * 误判成断了，用户收到突兀的 [silent-timeout] 且真正的回复永不投递。
 */
export const DEFAULT_SILENT_TIMEOUT_MS = 20_000

/** 进度正文里最多列几项清单 / 几步流水，避免微信消息过长。 */
const MAX_LIST_ITEMS = 8
const MAX_STEPS = 4
const MAX_ITEM_CHARS = 48
/** 工具流水的滚动窗口：只保留最近这些步，前面用省略号带过。 */
const STEP_WINDOW = 20

const STATUS_MARK = { completed: '✓', in_progress: '▸', pending: '○' }

/** 从工具入参里挑最有信息量的一个字段做描述（取不到就只显示工具名）。 */
const HINT_KEYS = ['file_path', 'path', 'pattern', 'command', 'objective', 'query', 'url', 'prompt']

function truncate(s, n) {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

function pickHint(input) {
  if (!input || typeof input !== 'object') return ''
  for (const k of HINT_KEYS) {
    const v = input[k]
    if (typeof v === 'string' && v.trim()) return truncate(v.trim().replace(/\s+/g, ' '), MAX_ITEM_CHARS)
  }
  return ''
}

/** 把一条 tool_use 事件折成一行可读描述；不是 tool_use 则返回 null。 */
export function describeToolUse(event) {
  if (event?.type !== 'tool_use') return null
  const name = typeof event.data?.name === 'string' ? event.data.name : ''
  if (!name) return null
  const hint = pickHint(event.data?.input)
  return hint ? `${name} ${hint}` : name
}

/**
 * 归一 todo_state 的条目。非 todo_state 事件返回 null（与「空清单」区分开：
 * 空数组是合法状态，代表 agent 清空了清单）。
 */
export function extractTodoItems(event) {
  if (event?.type !== 'todo_state') return null
  const items = event.data?.items
  if (!Array.isArray(items)) return null
  return items
    .filter((it) => it && typeof it.content === 'string' && it.content.trim())
    .map((it) => ({
      content: it.content.trim(),
      status: it.status === 'completed' || it.status === 'in_progress' ? it.status : 'pending',
    }))
}

/** 人类可读时长：<60s 用秒，否则「N分SS秒」。 */
export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return m > 0 ? `${m}分${String(s).padStart(2, '0')}秒` : `${s}秒`
}

/** 渲染一条进度文本。有清单就展示清单（结构化），否则退回工具流水。 */
export function renderProgress({ todos = null, steps = [], stepCount = 0, elapsedMs = 0 }) {
  const head = `⏳ 处理中 · ${formatDuration(elapsedMs)}`
  if (todos && todos.length > 0) {
    const done = todos.filter((t) => t.status === 'completed').length
    const lines = [`${head} · 任务 ${done}/${todos.length}`]
    for (const t of todos.slice(0, MAX_LIST_ITEMS)) {
      lines.push(`${STATUS_MARK[t.status] ?? '○'} ${truncate(t.content, MAX_ITEM_CHARS)}`)
    }
    if (todos.length > MAX_LIST_ITEMS) lines.push(`…另有 ${todos.length - MAX_LIST_ITEMS} 项`)
    return lines.join('\n')
  }
  const lines = [`${head} · 第 ${stepCount} 步`]
  const recent = steps.slice(-MAX_STEPS)
  if (steps.length > recent.length) lines.push('…')
  for (const s of recent) lines.push(`· ${truncate(s, MAX_ITEM_CHARS)}`)
  return lines.join('\n')
}

/**
 * 这条事件是否代表「整轮结束」。
 *
 * 天枢一轮里**每个工具调用后都会发 turn_complete**——实测一次三步骤任务发出 4 个
 * turn_complete，前三个 data.isFinal === false，只有最后一个 true：
 *
 *   t+3.0s  tool_use(bash) → t+28.6s turn_complete isFinal=false
 *   t+29.7s tool_use(bash) → t+54.9s turn_complete isFinal=false
 *   t+55.7s tool_use(bash) → t+80.9s turn_complete isFinal=false
 *   t+82.3s text_delta（最终汇总）→ t+86.5s turn_complete isFinal=true
 *
 * 把中间 turn 当终态会让 runTurn 在第一个工具结束后就返回：最终回复整段丢失，
 * 进度上报也永远等不到阈值（用户看到的是"只回了半句话就没了"）。
 *
 * isFinal 缺失时按终态处理（兼容不携带该字段的旧版 serve）。
 */
export function isTurnTerminal(event) {
  if (!event) return false
  if (event.type === 'error' || event.type === 'aborted') return true
  if (event.type !== 'turn_complete') return false
  return event.data?.isFinal !== false
}

/**
 * 本轮是否该放弃等待（静默判定的纯函数形式，便于单测锁住这个易碎的判据）。
 *
 * 三个条件**同时**成立才放弃：
 *   1. 距最后一个事件已超过阈值；
 *   2. 这一轮轮询没拉到任何新事件；
 *   3. 没有「已 tool_use、未 tool_result」的工具在跑。
 *
 * 第 3 条是 2026-09-26 实测补上的：删掉它，`sleep 40` 这类任务会在 tool_use 后
 * 静默 20 秒时被判死，回复永远发不出去。
 */
export function shouldAbandonTurn({
  idleMs,
  freshCount,
  pendingToolCount,
  thresholdMs = DEFAULT_SILENT_TIMEOUT_MS,
}) {
  return idleMs > thresholdMs && freshCount === 0 && pendingToolCount === 0
}

/**
 * 进度跟踪器。用法：把本轮每个事件按序喂给 `observe`，返回非 null 时就发出去。
 * `now` 可注入，便于单测把时间捏在手里。
 */
export function createProgressTracker({
  startAfterMs = DEFAULT_START_AFTER_MS,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  now = Date.now,
} = {}) {
  const startedAt = now()
  let todos = []
  let steps = []
  let stepCount = 0
  let lastReportAt = 0
  let lastSig = ''

  const todoKey = () => todos.map((t) => `${t.status}:${t.content}`).join('|')

  return {
    /**
     * 喂一个事件。需要上报时返回文本，否则返回 null（短任务、节流中、无新信息都在
     * 这里挡住——调用方不需要自己判断）。
     */
    observe(event) {
      let changed = false
      const items = extractTodoItems(event)
      if (items) {
        todos = items
        changed = true
      }
      const step = describeToolUse(event)
      if (step) {
        stepCount += 1
        steps.push(step)
        if (steps.length > STEP_WINDOW) steps = steps.slice(-STEP_WINDOW)
        changed = true
      }
      if (!changed) return null

      const elapsedMs = now() - startedAt
      if (elapsedMs < startAfterMs) return null // 短任务：沉默是默认
      if (lastReportAt && now() - lastReportAt < minIntervalMs) return null // 节流

      const sig = `${stepCount}|${todos.length ? todoKey() : ''}`
      if (sig === lastSig) return null // 无新信息

      lastReportAt = now()
      lastSig = sig
      return renderProgress({ todos: todos.length ? todos : null, steps, stepCount, elapsedMs })
    },

    /** 只读快照（测试/调试用）。 */
    snapshot() {
      return { stepCount, elapsedMs: now() - startedAt, todos: [...todos] }
    },
  }
}
