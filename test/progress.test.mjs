// test/progress.test.mjs — progress.mjs 纯函数单测（node:test）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  describeToolUse,
  extractTodoItems,
  formatDuration,
  renderProgress,
  createProgressTracker,
  shouldAbandonTurn,
  isTurnTerminal,
  DEFAULT_START_AFTER_MS,
  DEFAULT_MIN_INTERVAL_MS,
  DEFAULT_SILENT_TIMEOUT_MS,
} from '../src/progress.mjs'

/* ------------------------------ 工具流水 ------------------------------ */

test('describeToolUse：工具名 + 最有信息量的入参', () => {
  assert.equal(
    describeToolUse({ type: 'tool_use', data: { name: 'Read', input: { file_path: 'src/main.mjs' } } }),
    'Read src/main.mjs',
  )
  assert.equal(
    describeToolUse({ type: 'tool_use', data: { name: 'Grep', input: { pattern: 'sendTyping' } } }),
    'Grep sendTyping',
  )
})

test('describeToolUse：没有可读入参时只回工具名', () => {
  assert.equal(describeToolUse({ type: 'tool_use', data: { name: 'Bash', input: {} } }), 'Bash')
  assert.equal(describeToolUse({ type: 'tool_use', data: { name: 'Todo' } }), 'Todo')
})

test('describeToolUse：非 tool_use / 缺 name 返回 null', () => {
  assert.equal(describeToolUse({ type: 'text_delta', data: { text: 'x' } }), null)
  assert.equal(describeToolUse({ type: 'tool_use', data: {} }), null)
  assert.equal(describeToolUse(null), null)
})

test('describeToolUse：超长入参被截断', () => {
  const long = 'a'.repeat(200)
  const out = describeToolUse({ type: 'tool_use', data: { name: 'Read', input: { file_path: long } } })
  assert.ok(out.length < 70, `实际长度 ${out.length}`)
  assert.ok(out.endsWith('…'))
})

/* ------------------------------ 任务清单 ------------------------------ */

test('extractTodoItems：归一 status，非法值落 pending', () => {
  const items = extractTodoItems({
    type: 'todo_state',
    data: {
      items: [
        { id: '1', content: '写模块', status: 'completed' },
        { id: '2', content: '写测试', status: 'in_progress' },
        { id: '3', content: '跑测试', status: 'pending' },
        { id: '4', content: '奇怪状态', status: 'weird' },
      ],
    },
  })
  assert.deepEqual(items.map((i) => i.status), ['completed', 'in_progress', 'pending', 'pending'])
})

test('extractTodoItems：过滤空 content，非 todo_state 返回 null', () => {
  const items = extractTodoItems({
    type: 'todo_state',
    data: { items: [{ id: '1', content: 'ok' }, { id: '2', content: '   ' }, { id: '3' }] },
  })
  assert.deepEqual(items.map((i) => i.content), ['ok'])
  assert.equal(extractTodoItems({ type: 'tool_use', data: {} }), null)
  assert.equal(extractTodoItems({ type: 'todo_state', data: { items: 'nope' } }), null)
  // 空清单是合法状态（agent 清空），不是「无事件」
  assert.deepEqual(extractTodoItems({ type: 'todo_state', data: { items: [] } }), [])
})

/* ------------------------------ 渲染 ------------------------------ */

test('formatDuration：分/秒两档', () => {
  assert.equal(formatDuration(0), '0秒')
  assert.equal(formatDuration(45_000), '45秒')
  assert.equal(formatDuration(60_000), '1分00秒')
  assert.equal(formatDuration(83_000), '1分23秒')
  assert.equal(formatDuration(-5), '0秒')
})

test('renderProgress：有清单时优先展示清单（含完成计数）', () => {
  const text = renderProgress({
    todos: [
      { content: '写模块', status: 'completed' },
      { content: '写测试', status: 'in_progress' },
      { content: '跑测试', status: 'pending' },
    ],
    stepCount: 7,
    elapsedMs: 83_000,
  })
  assert.match(text, /⏳ 处理中 · 1分23秒 · 任务 1\/3/)
  assert.match(text, /✓ 写模块/)
  assert.match(text, /▸ 写测试/)
  assert.match(text, /○ 跑测试/)
  assert.doesNotMatch(text, /第 7 步/) // 有清单就不显示流水口径
})

test('renderProgress：无清单时退回工具流水，只留最近几步', () => {
  const steps = ['a', 'b', 'c', 'd', 'e', 'f']
  const text = renderProgress({ todos: null, steps, stepCount: 6, elapsedMs: 30_000 })
  assert.match(text, /⏳ 处理中 · 30秒 · 第 6 步/)
  assert.ok(text.includes('· f'))
  assert.ok(!text.includes('· a'), '最早的步骤应被滚出窗口')
})

/* ------------------------------ 跟踪器：上报纪律 ------------------------------ */

/** 可捏时间的假时钟。 */
function fakeClock(t0 = 1_000_000) {
  let t = t0
  return { now: () => t, advance: (ms) => { t += ms } }
}

const toolUse = (name, inp = {}) => ({ type: 'tool_use', data: { name, input: inp } })

test('短任务一律沉默（默认行为：不打扰）', () => {
  const clock = fakeClock()
  const tracker = createProgressTracker({ now: clock.now })
  // 10 秒内跑 20 步，仍不到 startAfterMs
  for (let i = 0; i < 20; i++) {
    assert.equal(tracker.observe(toolUse('Read', { file_path: `f${i}.mjs` })), null)
    clock.advance(500)
  }
  assert.ok(tracker.snapshot().elapsedMs < DEFAULT_START_AFTER_MS)
})

test('超过 startAfterMs 后开始上报', () => {
  const clock = fakeClock()
  const tracker = createProgressTracker({ now: clock.now })
  assert.equal(tracker.observe(toolUse('Read', { file_path: 'a.mjs' })), null)
  clock.advance(DEFAULT_START_AFTER_MS + 1)
  const text = tracker.observe(toolUse('Grep', { pattern: 'x' }))
  assert.ok(text, '到点应产出进度')
  assert.match(text, /处理中/)
  assert.match(text, /Grep x/)
})

test('节流：间隔不足 minIntervalMs 时不重复上报', () => {
  const clock = fakeClock()
  const tracker = createProgressTracker({ now: clock.now })
  clock.advance(DEFAULT_START_AFTER_MS + 1)
  assert.ok(tracker.observe(toolUse('Read', { file_path: 'a.mjs' })), '首次应上报')
  clock.advance(DEFAULT_MIN_INTERVAL_MS - 1)
  assert.equal(tracker.observe(toolUse('Read', { file_path: 'b.mjs' })), null, '间隔不足应沉默')
  clock.advance(2)
  assert.ok(tracker.observe(toolUse('Read', { file_path: 'c.mjs' })), '超过间隔应再报')
})

test('无新信息不报：同一份清单重复推送只发一次', () => {
  const clock = fakeClock()
  const tracker = createProgressTracker({ now: clock.now })
  const todoState = {
    type: 'todo_state',
    data: { items: [{ id: '1', content: '写模块', status: 'in_progress' }] },
  }
  clock.advance(DEFAULT_START_AFTER_MS + 1)
  assert.ok(tracker.observe(todoState), '首次应上报')
  clock.advance(DEFAULT_MIN_INTERVAL_MS + 1)
  assert.equal(tracker.observe(todoState), null, '清单未变，即使过了节流窗口也不刷屏')
  clock.advance(DEFAULT_MIN_INTERVAL_MS + 1)
  const changed = {
    type: 'todo_state',
    data: { items: [{ id: '1', content: '写模块', status: 'completed' }] },
  }
  assert.ok(tracker.observe(changed), '状态变了应上报')
})

test('文本/思考类事件不算进度', () => {
  const clock = fakeClock()
  const tracker = createProgressTracker({ now: clock.now })
  clock.advance(DEFAULT_START_AFTER_MS + 1)
  assert.equal(tracker.observe({ type: 'text_delta', data: { text: '啰嗦' } }), null)
  assert.equal(tracker.observe({ type: 'thinking_delta', data: { text: '想' } }), null)
  assert.equal(tracker.observe({ type: 'turn_complete', data: {} }), null)
})

test('startAfterMs/minIntervalMs 可调', () => {
  const clock = fakeClock()
  const tracker = createProgressTracker({ now: clock.now, startAfterMs: 0, minIntervalMs: 0 })
  assert.ok(tracker.observe(toolUse('Read', { file_path: 'a.mjs' })), '零阈值下首步即报')
  assert.ok(tracker.observe(toolUse('Read', { file_path: 'b.mjs' })), '零间隔下下一步即报')
})

/* -------------------- 静默判定（2026-09-26 长任务误杀修复） -------------------- */

test('shouldAbandonTurn：三个条件齐了才放弃', () => {
  assert.equal(
    shouldAbandonTurn({ idleMs: 20_001, freshCount: 0, pendingToolCount: 0 }),
    true,
    '静默超阈值 + 无新事件 + 无在跑工具 → 放弃',
  )
})

test('shouldAbandonTurn：有工具在跑就不放弃（长命令期间 serve 不发事件）', () => {
  // 实测复现：`sleep 40` 在 tool_use 后静默 20.3 秒才等到下一个事件。
  // 少了 pendingToolCount 这一条，这类任务会在 t+20 被判死、回复永远发不出去。
  assert.equal(
    shouldAbandonTurn({ idleMs: 60_000, freshCount: 0, pendingToolCount: 1 }),
    false,
    '即使静默 60 秒，只要工具还在跑就不能放弃',
  )
})

test('shouldAbandonTurn：这一轮有新事件就不放弃', () => {
  assert.equal(shouldAbandonTurn({ idleMs: 60_000, freshCount: 1, pendingToolCount: 0 }), false)
})

test('shouldAbandonTurn：未超阈值不放弃', () => {
  assert.equal(
    shouldAbandonTurn({ idleMs: DEFAULT_SILENT_TIMEOUT_MS, freshCount: 0, pendingToolCount: 0 }),
    false,
    '恰好等于阈值不算超',
  )
  assert.equal(shouldAbandonTurn({ idleMs: 100, freshCount: 0, pendingToolCount: 0 }), false)
})

test('shouldAbandonTurn：阈值可覆盖', () => {
  assert.equal(
    shouldAbandonTurn({ idleMs: 500, freshCount: 0, pendingToolCount: 0, thresholdMs: 100 }),
    true,
  )
})

/* ------------- 终态判定（2026-09-26 多步任务丢最终回复修复） ------------- */

test('isTurnTerminal：isFinal=false 是中间 turn，不算整轮结束', () => {
  // 实测：一次三步骤任务发出 4 个 turn_complete，前三个 isFinal=false。
  // 把中间 turn 当终态会让 runTurn 在第一个工具结束后返回，最终汇总整段丢失。
  assert.equal(
    isTurnTerminal({
      type: 'turn_complete',
      data: { turnNumber: 1, isFinal: false, usage: { output_tokens: 341 } },
    }),
    false,
  )
})

test('isTurnTerminal：isFinal=true 才是整轮结束', () => {
  assert.equal(
    isTurnTerminal({ type: 'turn_complete', data: { turnNumber: 1, isFinal: true } }),
    true,
  )
})

test('isTurnTerminal：isFinal 缺失按终态处理（兼容旧版 serve）', () => {
  assert.equal(isTurnTerminal({ type: 'turn_complete', data: {} }), true)
  assert.equal(isTurnTerminal({ type: 'turn_complete' }), true)
})

test('isTurnTerminal：error / aborted 是终态', () => {
  assert.equal(isTurnTerminal({ type: 'error', data: { error: 'x' } }), true)
  assert.equal(isTurnTerminal({ type: 'aborted', data: {} }), true)
})

test('isTurnTerminal：其余事件都不是终态', () => {
  for (const type of ['user', 'status', 'text_delta', 'tool_use', 'tool_result', 'thinking_delta', 'phase', 'todo_state', 'goal_state']) {
    assert.equal(isTurnTerminal({ type, data: {} }), false, `${type} 不该是终态`)
  }
  assert.equal(isTurnTerminal(null), false)
})

test('isTurnTerminal：整轮 4 个 turn_complete 只有最后一个收尾（真实序列回归）', () => {
  // 逐字取自实测事件流（20260926bfe9acae13d8）。
  const sequence = [
    { type: 'text_delta', data: { text: '我先执行第一条。' } },
    { type: 'tool_use', data: { id: 'c1', name: 'bash' } },
    { type: 'turn_complete', data: { turnNumber: 1, isFinal: false } },
    { type: 'tool_use', data: { id: 'c2', name: 'bash' } },
    { type: 'turn_complete', data: { turnNumber: 1, isFinal: false } },
    { type: 'tool_use', data: { id: 'c3', name: 'bash' } },
    { type: 'turn_complete', data: { turnNumber: 1, isFinal: false } },
    { type: 'text_delta', data: { text: '三条命令已按顺序执行完毕…' } },
    { type: 'turn_complete', data: { turnNumber: 1, isFinal: true } },
  ]
  const terminalIndexes = sequence.map((e, i) => (isTurnTerminal(e) ? i : -1)).filter((i) => i >= 0)
  assert.deepEqual(terminalIndexes, [8], '只有最后一个 turn_complete 该收尾')
})
