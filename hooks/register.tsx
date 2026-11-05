import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, ThemeKey, UiPressArgument } from 'claude-code'

import type { Task, TaskStatus } from '../types'
import type { Part } from './hit'

const PLUGIN = 'human-tasks'
const PANE = 'human-tasks'
const TITLE = 'Human tasks'
const COMMAND = 'human-tasks'
const TOOL = { add: 'task_add', list: 'task_list', update: 'task_update' } as const
const qualified = (name: string) => `mcp__${PLUGIN}__${name}`
// Other chats write here too; this beat picks their changes up.
const POLL_MS = 10_000
const DONE_SHOWN = 20
// Finished and skipped tasks are deleted this long after they were settled; open ones never are.
const RETAIN_MS = 30 * 24 * 3_600_000
// The only names ever handed to the delete command.
const TASK_ID = /^t-[0-9a-z]+$/
// Measured from the native Background tasks pane, so the two read as one family.
// The native empty-state mark, measured off the Background tasks pane: an outline diamond and a
// parallel chevron 5 px to its right, 21×15 px, 1.5 px strokes.
// Presentation attributes sit on each path: set on the root <svg> they did not reach the drawing.
const ICON_STROKE = 'fill="none" stroke="#9c9a9c" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"'
const EMPTY_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="21" height="15" viewBox="0 0 21 15">' +
  `<path d="M7.5 0.75 L14.25 7.5 L7.5 14.25 L0.75 7.5 Z" ${ICON_STROKE}/>` +
  `<path d="M12.5 0.75 L19.25 7.5 L12.5 14.25" ${ICON_STROKE}/></svg>`

const INK = {
  pane: '#191919',
  row: '#202020',
  rowHover: '#313131',
  title: '#efefef',
  white: '#ffffff',
  meta: '#9f9f9f',
  chevron: '#797979',
  section: '#9c9c9c',
  count: '#757575',
  repeat: '#d29922',
  line: '#3a3a3a',
  skip: '#f26d6d',
  skipLine: '#8a3a3a',
} as const

const tasksAtom = atom({ plugin: 'human-tasks', key: 'tasks' } as const, [] as Task[], { shape: 'tasks-1' })
const showDone = atom({ plugin: 'human-tasks', key: 'showDone' } as const, false)
const expanded = atom({ plugin: 'human-tasks', key: 'expanded' } as const, {} as Record<string, boolean>, { shape: 'expanded-1' })
const refreshing = atom({ plugin: 'human-tasks', key: 'refreshing' } as const, false)
// True while the toolbar asks to confirm Clear done (a dialog would run as a tool call outside a turn).
const confirmingClear = atom({ plugin: 'human-tasks', key: 'confirmingClear' } as const, false)
// How long Refresh shows the cleared list, so the reload reads as one.
const REFRESH_BLINK_MS = 350
// Off: the pane shows only this chat's tasks. On: every chat of the project, grouped by chat.
const allChats = atom({ plugin: 'human-tasks', key: 'allChats' } as const, false)
const tick = atom({ plugin: 'human-tasks', key: 'tick' } as const, 0)
const collapsed = atom({ plugin: 'human-tasks', key: 'collapsed' } as const, {} as Record<string, boolean>, { shape: 'collapsed-1' })

// Beside each of the person's prompts: the rule the long hand-offs forget.
const REMINDER = `human-tasks: if your answer asks the user to do anything themselves (run a command, deploy, change a setting or UI, a physical step), call ${qualified(TOOL.add)} in this turn with one task per step, before the final answer.`

const ADD_SCHEMA = {
  type: 'object',
  properties: {
    chat: { type: 'string', description: 'A 2-5 word name for this chat, the same on every call, e.g. "Gatus alert tuning".' },
    tasks: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'One short imperative line: "Deploy gatus", "Set the UDR7 DNS to AdGuard".' },
          command: { type: 'string', description: 'The exact one-line shell command, when the task is one.' },
          detail: { type: 'string', description: 'Optional: 2-4 short markdown bullets ("- ..."), each one concrete step or check. No paragraphs.' },
        },
        required: ['title'],
      },
    },
  },
  required: ['chat', 'tasks'],
}
const LIST_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['open', 'done', 'all'], description: 'Default open.' },
    scope: { type: 'string', enum: ['chat', 'project'], description: 'This chat only (default), or every chat of this project.' },
  },
}
const UPDATE_SCHEMA = {
  type: 'object',
  properties: {
    ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
    status: { type: 'string', enum: ['done', 'open', 'dropped'] },
    note: { type: 'string', description: 'Optional: how it was settled.' },
  },
  required: ['ids', 'status'],
}

type AddInput = { chat?: string; tasks?: { title?: string; command?: string; detail?: string }[] }
type ListInput = { status?: 'open' | 'done' | 'all'; scope?: 'chat' | 'project' }
type UpdateInput = { ids?: string[]; status?: TaskStatus; note?: string }

const lastAsk = (task: Task) => task.asks[task.asks.length - 1]
const ago = (at: number, now: number) => {
  const minutes = Math.round((now - at) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`
  return `${Math.round(minutes / 1440)}d ago`
}
// Compact, as the Background tasks list times its rows.
const shortAgo = (at: number, now: number) => {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 172_800) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86_400)}d`
}

// Module variables start over on a reload; session.start sets them again.
let root = ''
let dir = ''
let sessionId = ''
const cache = new Map<string, { mtimeMs: number; task: Task }>()

async function load($: EngineInterface): Promise<Task[]> {
  const entries = await $.fs.list(dir).catch(() => [])
  const seen = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
    seen.add(entry.name)
    const hit = cache.get(entry.name)
    if (hit && hit.mtimeMs === entry.mtimeMs) continue
    const task = await $.fs
      .read(`${dir}/${entry.name}`)
      .then(text => JSON.parse(text) as Task)
      .catch(() => undefined)
    if (task?.id && Array.isArray(task.asks)) cache.set(entry.name, { mtimeMs: entry.mtimeMs, task })
  }
  for (const name of [...cache.keys()]) if (!seen.has(name)) cache.delete(name)
  return [...cache.values()].map(c => c.task).filter(t => t.root === root)
}

// $.fs has no delete, so the host's own command removes the files: `del` on Windows, `rm` elsewhere.
// The pane's text is not selectable, so Copy puts the task on the clipboard: the surface's own first,
// the machine's clipboard tool where the surface writes none (the desktop app runs on this machine).
async function copyTask($: EngineInterface, task: Task, surface: UiPressArgument['surface']) {
  const text = [task.title, task.command, task.detail ? asBullets(task.detail) : undefined].filter(Boolean).join('\n\n')
  const copied = await $.ui.copy({ text, surface }).catch(() => undefined)
  let isCopied = copied?.isCopied === true
  if (!isCopied) {
    const isWindows = (await $.env.get('OS')) === 'Windows_NT'
    const argv = isWindows
      ? ['powershell', '-NoProfile', '-NonInteractive', '-Command', '[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())']
      : ['sh', '-c', 'pbcopy 2>/dev/null || wl-copy 2>/dev/null || xclip -selection clipboard']
    const ran = await $.process.run(argv, { stdin: text, timeoutMs: 10_000 }).catch(() => undefined)
    isCopied = ran?.exitCode === 0
  }
  $.ui.toast(isCopied ? 'Copied the task.' : 'Could not reach the clipboard.')
}

// Nothing to open on with no surface attached (a -p run, a background agent, the desktop app not yet
// joined): skip quietly rather than raise the engine's no-surface notice.
async function openPane($: EngineInterface) {
  if ((await $.session.surfaces()).length === 0) return
  await $.ui.open({ id: PANE, title: TITLE }).catch(() => undefined)
}

async function removeTasks($: EngineInterface, ids: string[]): Promise<number> {
  const safe = ids.filter(id => TASK_ID.test(id))
  const isWindows = (await $.env.get('OS')) === 'Windows_NT'
  let removed = 0
  for (let i = 0; i < safe.length; i += 40) {
    const paths = safe.slice(i, i + 40).map(id => `${dir}/${id}.json`)
    const argv = isWindows ? ['cmd', '/d', '/c', 'del', '/q', '/f', ...paths.map(p => p.replace(/\//g, '\\'))] : ['rm', '-f', '--', ...paths]
    const ran = await $.process.run(argv, { timeoutMs: 15_000 }).catch(() => undefined)
    if (ran?.exitCode === 0) removed += paths.length
  }
  return removed
}

// Every project's settled tasks past the retention, read off the whole folder (not just this project).
async function prune($: EngineInterface) {
  await load($)
  const cutoff = (await $.clock.now()) - RETAIN_MS
  const stale = [...cache.values()].map(c => c.task).filter(t => t.status !== 'open' && (t.doneAt ?? t.createdAt) < cutoff)
  if (stale.length) await removeTasks($, stale.map(t => t.id))
}

async function refresh($: EngineInterface): Promise<Task[]> {
  const tasks = await load($)
  await update($, tasksAtom, () => tasks)
  const at = await $.clock.now()
  await update($, tick, () => at)
  const open = tasks.filter(t => t.status === 'open' && isMine(t)).length
  $.ui.status(open ? `tasks: ${open} open` : undefined)
  return tasks
}

// Each chat has its own list: a task belongs to the chat that handed it over.
const isMine = (task: Task) => task.asks.some(a => a.sessionId === sessionId)

async function save($: EngineInterface, task: Task) {
  await $.fs.write(`${dir}/${task.id}.json`, `${JSON.stringify(task, null, 2)}\n`)
}

async function newId($: EngineInterface) {
  const now = await $.clock.now()
  return `t-${now.toString(36).slice(-5)}${Math.random().toString(36).slice(2, 5)}`
}

async function setStatus($: EngineInterface, ids: string[], status: TaskStatus, by: 'you' | 'agent', note?: string) {
  const tasks = await load($)
  const now = await $.clock.now()
  const changed: Task[] = []
  for (const id of ids) {
    const task = tasks.find(t => t.id === id)
    if (!task) continue
    const next: Task = { ...task, status, note: note ?? task.note }
    if (status === 'open') {
      delete next.doneAt
      delete next.doneBy
    } else {
      next.doneAt = now
      next.doneBy = by
    }
    await save($, next)
    changed.push(next)
  }
  await refresh($)
  return changed
}

function describe(task: Task, now: number) {
  const box = task.status === 'done' ? '[x]' : task.status === 'dropped' ? '[-]' : '[ ]'
  const chat = lastAsk(task)
  const where = chat ? ` · chat "${chat.chat}"${chat.sessionId === sessionId ? ' (this chat)' : ''}` : ''
  const settled = task.status !== 'open' && task.doneAt ? ` · ${task.status} by ${task.doneBy ?? 'you'} ${ago(task.doneAt, now)}` : ''
  const command = task.command ? ` — \`${task.command}\`` : ''
  return `- ${box} ${task.id}  ${task.title}${command}${where}${settled}${task.note ? ` · note: ${task.note}` : ''}`
}

// A detail an agent wrote as prose reads as one bullet per sentence; one already in bullets is kept.
const asBullets = (text: string) =>
  /^\s*([-*+]|\d+\.)\s/m.test(text)
    ? text
    : text
        .split(/(?<=[.!?])\s+(?=[A-Z`*“"(])/)
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => `- ${s}`)
        .join('\n')

// Every pane action, by id: `row:`, `check:`, `done:`, `drop:`, `reopen:` take a task id,
// `chat:` a session id, the rest act on the whole list.
async function act($: EngineInterface, action: string) {
  const cut = action.indexOf(':')
  const kind = action.slice(0, cut)
  const arg = action.slice(cut + 1)
  // Bulk actions touch only what the pane shows: this chat's tasks, or every chat's with All chats on.
  const all = await read($, tasksAtom)
  const tasks = (await read($, allChats)) ? all : all.filter(isMine)
  const openIds = tasks.filter(t => t.status === 'open').map(t => t.id)
  // Any press but Clear done itself answers or dismisses a pending confirm.
  if (action !== 'all:clear') await update($, confirmingClear, () => false)
  if (action === 'scope') await update($, allChats, v => !v)
  else if (action === 'refresh') {
    await update($, refreshing, () => true)
    await refresh($)
    await $.clock.sleep(REFRESH_BLINK_MS)
    await update($, refreshing, () => false)
  }
  else if (kind === 'row') await update($, expanded, x => ({ ...(x ?? {}), [arg]: !x?.[arg] }))
  else if (kind === 'chat') await update($, collapsed, x => ({ ...(x ?? {}), [arg]: !x?.[arg] }))
  else if (kind === 'section') await update($, showDone, v => !v)
  else if (kind === 'check') {
    const task = tasks.find(t => t.id === arg)
    if (task) await setStatus($, [arg], task.status === 'open' ? 'done' : 'open', 'you')
  } else if (kind === 'done') await setStatus($, [arg], 'done', 'you')
  else if (kind === 'drop') await setStatus($, [arg], 'dropped', 'you')
  else if (kind === 'reopen') await setStatus($, [arg], 'open', 'you')
  else if (action === 'all:check') await setStatus($, openIds, 'done', 'you')
  else if (action === 'all:drop') await setStatus($, openIds, 'dropped', 'you')
  else if (action === 'all:reopen') await setStatus($, tasks.filter(t => t.status !== 'open').map(t => t.id), 'open', 'you')
  else if (action === 'all:clear') await update($, confirmingClear, () => true)
  else if (action === 'clear:cancel') return
  else if (action === 'clear:confirm') {
    const settled = tasks.filter(t => t.status !== 'open').map(t => t.id)
    if (settled.length === 0) return
    const removed = await removeTasks($, settled)
    await refresh($)
    if (removed < settled.length) $.ui.toast(`Cleared ${removed} of ${settled.length}; the rest could not be deleted.`)
  }
  else if (action === 'all:expand' || action === 'all:collapse') {
    const isOpen = action === 'all:expand'
    await update($, expanded, x => ({ ...(x ?? {}), ...Object.fromEntries(tasks.map(t => [t.id, isOpen])) }))
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    root = await $.session.root()
    sessionId = await $.session.id()
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? root
    dir = `${home.replace(/[\\/]+$/, '')}/.claude/human-tasks`

    await Promise.all([
      $.tool.register({
        name: TOOL.add,
        description:
          'Call this in the same turn whenever you ask the user to do something themselves (run or re-run a command, deploy, change a setting or UI you cannot reach, a physical step): it records each task on this chat’s checklist. A repeat (the same deploy again) is recorded again as its own task, with its own time. Returns the task ids.',
        inputSchema: ADD_SCHEMA,
        isDeferred: false,
      }),
      $.tool.register({
        name: TOOL.list,
        description: "Read the user's manual-task checklist (open tasks of this chat by default; scope project for every chat of this project): ids, titles, commands, which chat gave them, done or not. Read it before asking whether something was done, and when the user mentions earlier tasks.",
        inputSchema: LIST_SCHEMA,
        isDeferred: false,
      }),
      $.tool.register({
        name: TOOL.update,
        description: 'Mark checklist tasks done (finished), dropped (skipped) or open again, by id. Only when the user says so or you verified it yourself.',
        inputSchema: UPDATE_SCHEMA,
        isDeferred: false,
      }),
      // Not /tasks: that is the built-in background-tasks command. A refused name must not stop the start.
      $.command
        .register({ name: COMMAND, description: 'Open Human tasks: the manual tasks agents handed you' })
        .catch(err => $.ui.log(`human-tasks: /${COMMAND} not registered (${String(err)})`, { to: 'debug' })),
    ])
    $.clock.every(POLL_MS, () => void refresh($))
    await prune($).catch(() => undefined)
    const tasks = await refresh($)
    if (tasks.some(t => t.status === 'open' && isMine(t))) await openPane($)
    return next(e)
  })

  // The desktop app attaches after the start: open the pane then, when this chat has open tasks.
  on('session.attach', async ($, e, next) => {
    const attached = await next(e)
    if ((await read($, tasksAtom)).some(t => t.status === 'open' && isMine(t))) await openPane($)
    return attached
  })

  // The tool descriptions alone get forgotten in long hand-offs, and a managed plugin skips
  // prompt.compose, so each of the person's own prompts carries a one-line reminder for the model.
  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    return next({ ...e, context: [...(e.context ?? []), REMINDER] })
  })

  on('command.run', { command: 'human-tasks' }, async $ => {
    const tasks = await refresh($)
    await $.ui.open({ id: PANE, title: TITLE })
    const open = tasks.filter(t => t.status === 'open' && isMine(t)).length
    return { text: open ? `${open} open task${open === 1 ? '' : 's'} in this chat, listed in the Human tasks pane.` : 'No open tasks in this chat.' }
  })

  on('tool.call', { tool: /^mcp__human-tasks__task_add$/ }, async ($, e) => {
    const input = e as unknown as AddInput
    const chat = (input.chat ?? '').trim() || 'Untitled chat'
    const items = (input.tasks ?? []).filter(t => t.title?.trim())
    if (items.length === 0) return { result: 'No task given: each needs a title.', isError: true as const }
    const now = await $.clock.now()
    const tasks = await load($)
    const lines: string[] = []
    for (const item of items) {
      const title = item.title!.trim()
      const command = item.command?.trim() || undefined
      // A repeat (the same deploy again) is a task of its own, with its own time, so each is ticked off on its own.
      const task: Task = {
        id: await newId($),
        title,
        ...(command ? { command } : {}),
        ...(item.detail?.trim() ? { detail: item.detail.trim() } : {}),
        root,
        asks: [{ sessionId, chat, at: now }],
        createdAt: now,
        status: 'open',
      }
      await save($, task)
      tasks.push(task)
      lines.push(`${task.id}  ${title}`)
    }
    await refresh($)
    void openPane($)
    return { result: `Recorded on the user's checklist:\n${lines.join('\n')}` }
  }).catch(($, e, next) => (next.called ? next(e) : { result: `human-tasks failed: ${String(e.tool)}`, isError: true as const }))

  on('tool.call', { tool: /^mcp__human-tasks__task_list$/ }, async ($, e) => {
    const input = e as unknown as ListInput
    const status = input.status ?? 'open'
    const now = await $.clock.now()
    const tasks = (await refresh($))
      .filter(t => (status === 'all' ? true : status === 'open' ? t.status === 'open' : t.status !== 'open'))
      .filter(t => input.scope === 'project' || isMine(t))
      .sort((a, b) => (lastAsk(b)?.at ?? 0) - (lastAsk(a)?.at ?? 0))
    if (tasks.length === 0) return { result: `No ${status === 'all' ? '' : `${status} `}tasks${input.scope === 'chat' ? ' from this chat' : ''}.` }
    return { result: [`${tasks.length} task(s), newest first:`, ...tasks.map(t => describe(t, now))].join('\n') }
  }).catch(($, e, next) => (next.called ? next(e) : { result: `human-tasks failed: ${String(e.tool)}`, isError: true as const }))

  on('tool.call', { tool: /^mcp__human-tasks__task_update$/ }, async ($, e) => {
    const input = e as unknown as UpdateInput
    const status = input.status
    if (!status || !['done', 'open', 'dropped'].includes(status)) return { result: 'status must be done, open or dropped.', isError: true as const }
    const changed = await setStatus($, input.ids ?? [], status, 'agent', input.note?.trim() || undefined)
    const missing = (input.ids ?? []).filter(id => !changed.some(t => t.id === id))
    const now = await $.clock.now()
    return {
      result: [
        changed.length ? `Updated:\n${changed.map(t => describe(t, now)).join('\n')}` : 'Nothing updated.',
        missing.length ? `Unknown ids: ${missing.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    }
  }).catch(($, e, next) => (next.called ? next(e) : { result: `human-tasks failed: ${String(e.tool)}`, isError: true as const }))

  // Every click in the pane arrives here: from a Client region (desktop, terminal) as a post, or
  // from the Button fallback where a surface draws no Client.
  on('ui.message', async ($, e, next) => {
    const press = (e.data as { press?: unknown } | null)?.press
    if (e.requestId === PANE && typeof press === 'string') await act($, press)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const elements = $.ui.resolve(e)
    const { Box, Text, Code, Markdown } = elements
    const Svg = 'Svg' in elements ? elements.Svg : undefined
    // The pane draws no 100% height, so the empty state takes the body's rows less the toolbar's.
    const bodyRows = (e.props as { scroll?: { bodyRows?: number } }).scroll?.bodyRows ?? e.viewport?.rows ?? 20
    const emptyRows = Math.max(6, bodyRows - 3)
    const Client = 'Client' in elements ? elements.Client : undefined
    const Button = elements.Button
    const [tasks, isDoneOpen, open, folded, checkedAt, isRefreshing] = await Promise.all([
      read($, tasksAtom),
      read($, showDone),
      read($, expanded),
      read($, collapsed),
      read($, tick),
      read($, refreshing),
    ])
    const isAllChats = await read($, allChats)
    const isConfirmingClear = await read($, confirmingClear)
    const now = Math.max(checkedAt, await $.clock.now())
    // The native Background tasks fill and hover; the terminal keeps its own look.
    const isTerminal = e.surface === 'terminal'
    const fill = (color: string) => (isTerminal ? {} : { backgroundColor: color })

    // A click target drawn as text. `hover` recolors it; absent, the row's own hover fill is the cue.
    const hit = (id: string, left: Part[], right: Part[] = [], grow = false, hover?: string, pad?: { x: string; y: string }) =>
      Client ? (
        <Client key={`hit-${id}`} module="./hit.tsx" props={{ id, left, right, ...(hover ? { hover } : {}), ...(pad ? { pad } : {}) }} flexGrow={grow ? 1 : 0} />
      ) : (
        <Button key={`hit-${id}`} plain onPress={() => void act($, id)}>
          {[...left, ...right].map(p => p.text).join('')}
        </Button>
      )

    // This chat's tasks; every chat of the project when All chats is on.
    const shown = isAllChats ? tasks : tasks.filter(isMine)
    const openTasks = shown.filter(t => t.status === 'open')
    const settled = shown.filter(t => t.status !== 'open').sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))

    // Open tasks grouped by the chat that handed them over last: this chat first ("New"), then the most recent.
    const groups = new Map<string, { chat: string; at: number; tasks: Task[] }>()
    for (const task of openTasks) {
      const ask = lastAsk(task)
      if (!ask) continue
      const group = groups.get(ask.sessionId) ?? { chat: ask.chat, at: 0, tasks: [] }
      if (ask.at >= group.at) Object.assign(group, { chat: ask.chat, at: ask.at })
      group.tasks.push(task)
      groups.set(ask.sessionId, group)
    }
    const ordered = [...groups.entries()].sort(([a, ga], [b, gb]) => (a === sessionId ? -1 : b === sessionId ? 1 : gb.at - ga.at))
    const isAllExpanded = shown.length > 0 && shown.every(t => open[t.id])

    const section = (id: string, label: string, count: number, isFolded: boolean) => (
      <Box key={`head-${id}`} flexDirection="row" marginTop="sm">
        {hit(
          id,
          [
            { text: isFolded ? '⏵' : '⏷', color: INK.count, keep: true },
            { text: `  ${label}`, color: INK.section },
            { text: `  ${count}`, color: INK.count, keep: true },
          ],
          [],
          false,
          INK.white,
        )}
      </Box>
    )

    const row = (task: Task, chatName?: string) => {
      const isOpen = task.status === 'open'
      const isExpanded = open[task.id] === true
      const ask = lastAsk(task)
      const when = shortAgo(isOpen ? (ask?.at ?? task.createdAt) : (task.doneAt ?? task.createdAt), now)
      const meta = [
        chatName ? `from ${chatName}` : '',
        !isOpen ? `${task.status === 'dropped' ? 'skipped' : 'finished'} by ${task.doneBy ?? 'you'}` : '',
        task.note ? `“${task.note}”` : '',
      ].filter(Boolean)
      return (
        <Box
          key={`task-${task.id}`}
          flexDirection="column"
          padding="xs"
          marginTop="sm"
          borderStyle="round"
          borderColor={isTerminal ? 'promptBorder' : INK.row}
          {...fill(INK.row)}
        >
          <Box
            key={`rowhead-${task.id}`}
            paddingX="md"
            paddingY="sm"
            {...(isTerminal
              ? {}
              : { borderStyle: 'round', borderColor: INK.row, hover: { backgroundColor: INK.rowHover, borderColor: INK.rowHover } })}
          >
          {hit(
            `row:${task.id}`,
            [
              { text: isExpanded ? '⏷' : '⏵', color: INK.chevron },
              { text: `   ${task.title}`, color: isOpen ? INK.title : INK.meta },
            ],
            [{ text: when, color: INK.meta, small: true }],
            true,
          )}
          </Box>
          {isExpanded && (
            <Box flexDirection="column" paddingLeft="xl" paddingRight="md" paddingBottom="sm" gap="sm">
              {task.command && <Code source={task.command} language="powershell" />}
              {task.detail && <Markdown text={asBullets(task.detail)} dimColor />}
              {meta.length > 0 && (
                <Text color={INK.meta} size="footnote" wrap="truncate-end">
                  {meta.join(' · ')}
                </Text>
              )}
              <Box flexDirection="row" gap="sm">
                {isOpen ? (
                  <Button key={`done-${task.id}`} variant="primary" label="Finish" onPress={() => void act($, `done:${task.id}`)} />
                ) : (
                  <Button key={`reopen-${task.id}`} label="Reopen" onPress={() => void act($, `reopen:${task.id}`)} />
                )}
                {isOpen && (
                  <Button key={`drop-${task.id}`} label="Skip" onPress={() => void act($, `drop:${task.id}`)}>
                    <Text color={INK.skip}>Skip</Text>
                  </Button>
                )}
                <Button key={`copy-${task.id}`} label="Copy" onPress={press => void copyTask($, task, press.surface)} />
              </Box>
            </Box>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" paddingX={1} {...fill(INK.pane)}>
        <Box flexDirection="row" alignItems="center" gap="md" paddingY="xs">
          {hit('scope', [{ text: isAllChats ? 'This chat' : 'All chats', color: INK.section, small: true }], [], false, INK.white)}
          {hit('refresh', [{ text: 'Refresh', color: INK.section, small: true }], [], false, INK.white)}
          <Box flexGrow={1} />
          {shown.length > 0 &&
            hit(isAllExpanded ? 'all:collapse' : 'all:expand', [{ text: isAllExpanded ? 'Collapse all' : 'Expand all', color: INK.section, small: true }], [], false, INK.white)}
          {openTasks.length > 0 && hit('all:check', [{ text: 'Check all', color: INK.section, small: true }], [], false, INK.white)}
          {openTasks.length > 0 && hit('all:drop', [{ text: 'Skip all', color: INK.section, small: true }], [], false, INK.white)}
          {openTasks.length === 0 && settled.length > 0 && hit('all:reopen', [{ text: 'Reopen all', color: INK.section, small: true }], [], false, INK.white)}
          {settled.length > 0 && !isConfirmingClear && hit('all:clear', [{ text: 'Clear done', color: INK.section, small: true }], [], false, INK.white)}
          {settled.length > 0 && isConfirmingClear && (
            <Text color={INK.meta} size="footnote">
              {`Delete ${settled.length} for good?`}
            </Text>
          )}
          {settled.length > 0 && isConfirmingClear && hit('clear:confirm', [{ text: 'Delete', color: INK.skip, small: true, bold: true }], [], false, INK.white)}
          {settled.length > 0 && isConfirmingClear && hit('clear:cancel', [{ text: 'Cancel', color: INK.section, small: true }], [], false, INK.white)}
        </Box>
        {isRefreshing && (
          <Box paddingX="md" paddingY="sm">
            <Text color={INK.meta} size="footnote">
              Refreshing…
            </Text>
          </Box>
        )}
        {/* Nothing at all to show: the native empty state, an icon and one line in the middle of the pane. */}
        {!isRefreshing && shown.length === 0 && (
          <Box flexDirection="column" height={emptyRows} alignItems="center" justifyContent="center" gap="sm">
            {Svg ? (
              <Svg source={EMPTY_ICON} alt="Human tasks" width={21} height={15} />
            ) : (
              <Text color={INK.section}>◇</Text>
            )}
            <Text color={INK.title}>Human tasks appear here</Text>
            <Text color={INK.meta} size="footnote">
              {isAllChats ? 'No chat of this project has handed you a task' : 'Agents add one whenever they hand you something to do'}
            </Text>
          </Box>
        )}
        {!isRefreshing && shown.length > 0 && openTasks.length === 0 && (
          <Box paddingY="xs">
            <Text color={INK.meta} size="footnote">
              No open tasks in this chat.
            </Text>
          </Box>
        )}
        {!isRefreshing && ordered.map(([id, group]) => {
          const isFolded = folded[id] === true
          return (
            <Box key={`chat-${id}`} flexDirection="column">
              {section(`chat:${id}`, id === sessionId ? 'New' : group.chat, group.tasks.length, isFolded)}
              {!isFolded && group.tasks.sort((a, b) => (lastAsk(b)?.at ?? 0) - (lastAsk(a)?.at ?? 0)).map(t => row(t))}
            </Box>
          )
        })}
        {!isRefreshing && settled.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            {section('section:done', 'Done', settled.length, !isDoneOpen)}
            {isDoneOpen && settled.slice(0, DONE_SHOWN).map(t => row(t, lastAsk(t)?.chat))}
          </Box>
        )}
      </Box>
    )
  })
}
