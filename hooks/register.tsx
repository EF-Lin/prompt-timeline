import type { EngineInterface, Register } from 'claude-code'

// A Gemini Voyager-style timeline: one dot per prompt on a vertical line, a
// preview card on hover, a press to jump the transcript there, and stars.

const PANE = 'prompt-timeline'
const TITLE = 'Timeline'
const COLUMNS = 30
// Origins of prompts a person sent: typed, Remote Control, an SDK host.
const PROMPT_KINDS = new Set(['composer', 'bridge', 'sdk'])
// Framing the engine stores on rows nobody typed.
const WRAPPER =
  /^(<(command-|local-command-|bash-|system-reminder|task-notification|user-prompt-submit-hook|cross-session-message|agent-message|teammate-message|relay\b)|Another Claude session sent a message)/
const VIEW_CONTEXT = /^\s*<artifact-view-context artifact="[^"]*">\n\{"context":[\s\S]*?\n<\/artifact-view-context>/
const INTERRUPTED = /^\[Request interrupted by user/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Prompt = { key: string; drawnId: string; text: string }

// A message split into several rows is drawn under ids sharing the first
// four groups of its uuid; match on those.
const rowKey = (id: string) => (UUID.test(id) ? id.slice(0, 24) : id)

// Terminal cells a character takes: two for CJK and emoji.
const cells = (ch: string) => {
  const c = ch.codePointAt(0) ?? 0
  return (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f300 && c <= 0x1faff) ||
    (c >= 0x20000 && c <= 0x3fffd)
    ? 2
    : 1
}

const clip = (text: string, width: number) => {
  let out = ''
  let used = 0
  for (const ch of text) {
    const w = cells(ch)
    if (used + w > width - 1) return `${out}…`
    out += ch
    used += w
  }
  return out
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

export const promptText = (raw: string, kind: string): string | undefined => {
  if (!PROMPT_KINDS.has(kind)) return undefined
  const text = raw.replace(VIEW_CONTEXT, '').trim()
  if (!text || text.startsWith('/') || WRAPPER.test(text) || INTERRUPTED.test(text)) return undefined
  return text
}

// Module state: rebuilt from the rows the transcript draws after a reload.
const S = {
  prompts: [] as Prompt[],
  // Every stored row's key (message uuid or tool_use_id) -> the prompt it
  // answers, and its place in the conversation.
  owner: new Map<string, string>(),
  order: new Map<string, number>(),
  nextOrder: 0,
  lastPromptKey: undefined as string | undefined,
  // The rows the viewport shows now, by key -> place.
  seen: new Map<string, number>(),
  current: undefined as string | undefined,
  stars: new Set<string>(),
  starsKey: undefined as string | undefined,
  isRedrawQueued: false,
  // False once a view refuses to let the mod scroll the transcript (the
  // desktop app does): a press then only marks the dot.
  canJump: true,
  // Whether the timeline lists the starred prompts alone.
  onlyStarred: false,
  filterKey: undefined as string | undefined,
  lastUuid: undefined as string | undefined,
}

function redraw($: EngineInterface) {
  if (S.isRedrawQueued) return
  S.isRedrawQueued = true
  $.clock.after(0, () => {
    S.isRedrawQueued = false
    $.ui.invalidate('ui.render')
  })
}

async function loadStars($: EngineInterface) {
  S.starsKey = `stars:${await $.session.id()}`
  const saved = await $.store.get(S.starsKey)
  S.stars = new Set(Array.isArray(saved) ? saved.filter((k): k is string => typeof k === 'string') : [])
  S.filterKey = `onlyStarred:${await $.session.id()}`
  S.onlyStarred = (await $.store.get(S.filterKey)) === true
}

async function toggleStar($: EngineInterface, key: string) {
  if (S.stars.has(key)) S.stars.delete(key)
  else S.stars.add(key)
  if (S.starsKey) await $.store.set(S.starsKey, [...S.stars])
  $.ui.invalidate('ui.render')
}

// Kept per conversation, as the stars are: a reload or a reopen keeps it.
// The pane keeps its scroll offset across a redraw: a list that just got
// shorter would show blank rows. Filtered, start at the top; back to all,
// land on the newest prompts.
async function toggleOnlyStarred($: EngineInterface) {
  S.onlyStarred = !S.onlyStarred
  $.ui.invalidate('ui.render')
  await $.ui.scroll({ in: PANE, to: S.onlyStarred ? 'start' : 'end' }).catch(() => undefined)
  if (S.filterKey) await $.store.set(S.filterKey, S.onlyStarred)
}

function markCurrent($: EngineInterface, key: string) {
  S.current = key
  $.ui.invalidate('ui.render')
}

// Scrolls the transcript to the prompt where the view allows it; where it
// does not (the desktop app), the press only marks the dot, and says why once.
async function jump($: EngineInterface, p: Prompt) {
  if (!S.canJump) return markCurrent($, p.key)
  try {
    const result = await $.ui.scroll({ to: { requestId: p.drawnId }, block: 'start' })
    markCurrent($, p.key)
    if (result.deny && /not scrollable/.test(result.deny)) {
      S.canJump = false
      $.ui.toast('這個畫面不允許 mod 捲動對話，點擊只會標記位置')
    } else if (result.deny) {
      $.ui.toast(`無法跳到這裡：${result.deny}`)
    }
  } catch (err) {
    markCurrent($, p.key)
    $.ui.toast((err as Error).message)
  }
}

// Reminders and other framing the engine joins to a stored prompt's text.
const FRAMING = /<(system-reminder|user-prompt-submit-hook|local-command-caveat)>[\s\S]*?<\/\1>/g
const HISTORY_ROWS = 4096

type Row = {
  role: string
  text: string
  uuid?: string
  toolUses?: readonly { tool_use_id?: string }[]
  toolResults?: readonly { tool_use_id?: string }[]
}

// Places each row under the prompt it answers: a prompt owns itself, and every
// reply, tool call and tool result after it, until the next prompt.
export function indexRows(rows: readonly Row[], isWhole: boolean) {
  if (isWhole) {
    S.owner = new Map()
    S.order = new Map()
    S.nextOrder = 0
    S.lastPromptKey = undefined
  }
  const place = (key: string, at: number) => {
    if (!S.lastPromptKey) return
    S.owner.set(key, S.lastPromptKey)
    S.order.set(key, at)
  }
  for (const row of rows) {
    const at = S.nextOrder++
    if (row.role === 'user' && row.uuid && promptText(row.text.replace(FRAMING, ''), 'composer') !== undefined) {
      S.lastPromptKey = rowKey(row.uuid)
    }
    if (row.uuid) place(rowKey(row.uuid), at)
    for (const use of row.toolUses ?? []) if (use.tool_use_id) place(use.tool_use_id, at + 0.5)
    for (const res of row.toolResults ?? []) if (res.tool_use_id) place(res.tool_use_id, at + 0.5)
  }
}

// The typed prompts among stored rows, oldest first.
export const promptsOf = (rows: readonly Row[]): { key: string; uuid: string; text: string }[] => {
  const out: { key: string; uuid: string; text: string }[] = []
  for (const row of rows) {
    if (row.role !== 'user' || !row.uuid) continue
    const text = promptText(row.text.replace(FRAMING, ''), 'composer')
    if (text === undefined) continue
    out.push({ key: rowKey(row.uuid), uuid: row.uuid, text })
  }
  return out
}

// Merge stored prompts into the list in their stored order; a prompt known
// only from a drawn row (not stored yet) keeps its place after them.
function mergeHistory(found: { key: string; uuid: string; text: string }[], isWhole: boolean) {
  const byKey = new Map(S.prompts.map(p => [p.key, p]))
  const merged: Prompt[] = isWhole ? [] : [...S.prompts]
  const placed = new Set(merged.map(p => p.key))
  for (const f of found) {
    if (placed.has(f.key)) continue
    const known = byKey.get(f.key)
    merged.push({ key: f.key, drawnId: known?.drawnId ?? f.uuid, text: known?.text ?? f.text })
    placed.add(f.key)
  }
  if (isWhole) for (const p of S.prompts) if (!placed.has(p.key)) merged.push(p)
  const changed = merged.length !== S.prompts.length || merged.some((p, i) => p.key !== S.prompts[i]?.key)
  S.prompts = merged
  return changed
}

// Reads the whole conversation once, then only the rows after the last seen.
async function loadHistory($: EngineInterface, isWhole: boolean) {
  const args = !isWhole && S.lastUuid ? { after: S.lastUuid } : { last: HISTORY_ROWS }
  const rows = await $.session.messages(args)
  if ('deny' in rows) {
    // The anchor is gone (a compaction): read it all again.
    if (!isWhole) await loadHistory($, true)
    return
  }
  const last = rows.at(-1)?.uuid
  if (last) S.lastUuid = last
  indexRows(rows, isWhole || !('after' in args))
  if (mergeHistory(promptsOf(rows), isWhole || !('after' in args))) redraw($)
}

// Records whether a transcript row is on screen, and lights the prompt that
// owns the topmost row the viewport shows; kept while nothing is reported.
// A row not stored yet (this turn's) belongs to the newest prompt.
function see(key: string, onScreen: unknown) {
  if (!S.owner.has(key)) {
    const newest = S.prompts.at(-1)?.key
    if (!newest) return false
    S.owner.set(key, newest)
    S.order.set(key, S.nextOrder + 1e6 + S.order.size)
  }
  if (onScreen) S.seen.set(key, S.order.get(key) ?? 0)
  else S.seen.delete(key)
  let top: string | undefined
  let best = Infinity
  for (const [k, at] of S.seen) if (at < best) { best = at; top = k }
  const owner = top === undefined ? undefined : S.owner.get(top)
  if (owner && owner !== S.current) {
    S.current = owner
    return true
  }
  return false
}

// Draws a prompt's row as the engine would, under a small tag naming its
// place on the timeline (#n, and ★ when starred), so scrolling the
// transcript shows which dot one is reading.
// The color of a prompt's number, shared by its tag in the transcript and its
// row on the timeline: theme colors, so it reads in light and dark alike.
// Starred: the same yellow as the star itself.
export const STAR_COLOR = 'yellow'
export const numberColor = (isStarred: boolean) => (isStarred ? STAR_COLOR : 'suggestion')

async function labeled<E>($: EngineInterface, e: E, key: string, next: (e: E) => Promise<unknown>) {
  const { Box, Text } = $.ui.resolve(e as never)
  const row = await next(e)
  const index = S.prompts.findIndex(p => p.key === key)
  if (index < 0) return row as never
  const isStarred = S.stars.has(key)
  // The tag at the right, on the row's first line; the row keeps the rest.
  return (
    <Box flexDirection="row">
      <Box flexDirection="column" flexGrow={1}>
        {row as never}
      </Box>
      <Box flexShrink={0} marginLeft={1}>
        <Text color={numberColor(isStarred)} bold>
          #{index + 1}{isStarred ? ' ★' : ''}
        </Text>
      </Box>
    </Box>
  )
}

export const register: Register = on => {
  S.prompts = []
  S.owner = new Map()
  S.order = new Map()
  S.nextOrder = 0
  S.lastPromptKey = undefined
  S.seen = new Map()
  S.current = undefined
  S.isRedrawQueued = false
  S.lastUuid = undefined

  on('session.start', async ($, e, next) => {
    // Every prompt of the conversation, in order, before any row is drawn.
    await loadHistory($, true).catch(() => undefined)
    await $.command.register({
      name: 'prompt-timeline',
      description: 'Show the prompt timeline pane (args: close)',
    })
    await loadStars($)
    void $.ui.open({ id: PANE, title: TITLE, columns: COLUMNS })
    // Draw the transcript rows again so a reload relearns the prompts.
    redraw($)
    return next(e)
  })

  on('command.run', { command: 'prompt-timeline' }, async ($, e) => {
    if (e.args.trim() === 'close') {
      await $.ui.close({ id: PANE })
      return { text: 'Timeline closed. /prompt-timeline opens it again.' }
    }
    await $.ui.open({ id: PANE, title: TITLE, columns: COLUMNS })
    return { text: 'Timeline opened.' }
  })

  // The turn's prompt is stored by now: read on from the last row seen.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined) await loadHistory($, false).catch(() => undefined)
    return done
  })

  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const text = promptText(e.props.text, e.props.origin.kind)
    if (text !== undefined) {
      const key = rowKey(e.requestId)
      let changed = false
      const known = S.prompts.find(p => p.key === key)
      if (!known) {
        S.prompts.push({ key, drawnId: e.requestId, text })
        changed = true
      } else if (known.drawnId !== e.requestId || known.text !== text) {
        known.drawnId = e.requestId
        known.text = text
        changed = true
      }
      if (!S.owner.has(key)) {
        S.owner.set(key, key)
        S.order.set(key, S.nextOrder + 1e6 + S.order.size)
      }
      if (e.props.onScreen !== undefined) changed = see(key, e.props.onScreen) || changed
      if (changed) redraw($)
      return labeled($, e, key, next)
    }
    // A row drawn again from the stored transcript may carry no origin stamp
    // (unclassified); the prompts read from the transcript still name it.
    const storedKey = rowKey(e.requestId)
    if (S.prompts.some(p => p.key === storedKey)) {
      if (e.props.onScreen !== undefined && see(storedKey, e.props.onScreen)) redraw($)
      return labeled($, e, storedKey, next)
    }
    return next(e)
  })

  // Replies and tool rows on screen light the prompt they answer.
  on('ui.render', { component: 'AssistantMessage' }, ($, e, next) => {
    if (e.props.onScreen !== undefined && see(rowKey(e.requestId), e.props.onScreen)) redraw($)
    return next(e)
  })
  on('ui.render', { component: 'ToolUse' }, ($, e, next) => {
    if (e.props.onScreen !== undefined && see(e.requestId, e.props.onScreen)) redraw($)
    return next(e)
  })
  on('ui.render', { component: 'ToolResult' }, ($, e, next) => {
    if (e.props.onScreen !== undefined && see(e.requestId, e.props.onScreen)) redraw($)
    return next(e)
  })
  on('ui.render', { component: 'ToolGroup' }, ($, e, next) => {
    const id = e.props.calls.find(call => call.tool_use_id)?.tool_use_id
    if (id && e.props.onScreen !== undefined && see(id, e.props.onScreen)) redraw($)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const width = Math.max(16, e.viewport?.columns ?? COLUMNS)
    const labelWidth = Math.max(6, width - 11)

    if (S.prompts.length === 0) {
      return (
        <Box flexDirection="column" paddingX={1}>
          <Text dimColor>No prompts yet.</Text>
          <Text dimColor>Each prompt you send becomes a dot here.</Text>
        </Box>
      )
    }

    const starredCount = S.prompts.filter(p => S.stars.has(p.key)).length

    // The filter sits at the bottom right of the window the pane shows: the
    // pane draws again as it scrolls, with the window's first row and height.
    const scroll = (e.props as { scroll?: { offset: number; bodyRows: number } }).scroll
    const bodyRows = Math.max(3, scroll?.bodyRows ?? 20)
    const footerTop = (scroll?.offset ?? 0) + bodyRows - 1

    return (
      <Box flexDirection="column" paddingX={1} minHeight={bodyRows}>
        <Text dimColor>
          {S.prompts.length} prompts{starredCount ? ` · ${starredCount} ★` : ''}
        </Text>
        <Box key="filter-box" position="absolute" top={footerTop} right={1}>
          <Button
            key="filter"
            plain
            hotkey="s"
            label={S.onlyStarred ? '★ 只看星號' : '☆ 全部'}
            hover={{ color: STAR_COLOR }}
            onPress={() => toggleOnlyStarred($)}
          >
            <Text color={S.onlyStarred ? STAR_COLOR : undefined} dimColor={!S.onlyStarred} bold={S.onlyStarred}>
              {S.onlyStarred ? '★ 只看星號' : '☆ 全部'}
            </Text>
          </Button>
        </Box>
        {S.onlyStarred && starredCount === 0 && (
          <Text dimColor>還沒有加星號的 prompt。點 ☆ 加星號，或按右下角按鈕看全部。</Text>
        )}
        {S.prompts.map((p, i) => ({ p, i })).filter(({ p }) => !S.onlyStarred || S.stars.has(p.key)).map(({ p, i }, shown) => {
          const isCurrent = p.key === S.current
          const isStarred = S.stars.has(p.key)
          const dot = isCurrent ? '◉' : isStarred ? '★' : '●'
          const dotColor = isCurrent ? 'cyan' : isStarred ? STAR_COLOR : undefined
          const preview = oneLine(p.text)
          return (
            <Box key={`row-${p.key}`} flexDirection="column">
              {shown > 0 && <Text dimColor>│</Text>}
              <Box flexDirection="row">
                {/* The dot and number press; the words sit beside them. */}
                <Button
                  key={`dot-${p.key}`}
                  plain
                  label={`${dot} ${String(i + 1).padStart(2)}`}
                  hover={{ color: 'cyan' }}
                  onPress={() => jump($, p)}
                >
                  <Text color={dotColor} dimColor={!isCurrent && !isStarred}>{dot} </Text>
                  <Text color={numberColor(isStarred)} bold>{String(i + 1).padStart(2)}</Text>
                </Button>
                <Text> </Text>
                <Text color={dotColor} dimColor={!isCurrent && !isStarred}>
                  {clip(preview, labelWidth)}
                </Text>
                <Text> </Text>
                <Button
                  key={`star-${p.key}`}
                  plain
                  label={isStarred ? '★' : '☆'}
                  hover={{ color: STAR_COLOR }}
                  onPress={() => toggleStar($, p.key)}
                >
                  <Text color={isStarred ? STAR_COLOR : undefined} dimColor={!isStarred}>
                    {isStarred ? '★' : '☆'}
                  </Text>
                </Button>
              </Box>
            </Box>
          )
        })}
        {/* Room under the last row, so the button never covers it. */}
        <Text> </Text>
      </Box>
    )
  })
}
