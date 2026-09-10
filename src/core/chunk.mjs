// chunk.mjs — 长回复切分（纯函数，可单测）
// 为什么需要：桥把天枢一轮回复整段发给 IM；微信侧单条过长或短时间多条会触发限流
// （实测连续十几条碎片 → sendmessage ret=-2 errmsg=prepare failed）。
// 这里按字符数切分，并优先在换行处断，避免把一个词/一行切坏。

// 取值对齐参考实现 dsh-clawbot 的 maxChunk=1500。
export const DEFAULT_MAX_CHARS = 1500

/** 把 text 切成若干 <= maxChars 的片段；优先在换行处断（找不到则硬切）。空文本返回 []。 */
export function chunkText(text, maxChars = DEFAULT_MAX_CHARS) {
  const s = String(text ?? '')
  if (!s) return []
  if (!Number.isFinite(maxChars) || maxChars < 1) throw new Error(`chunkText: maxChars 非法：${maxChars}`)
  const out = []
  let rest = s
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('\n', maxChars)
    if (cut <= 0) cut = maxChars
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n/, '')
  }
  if (rest) out.push(rest)
  return out
}
