import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, ThemeKey } from 'claude-code'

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
const REMINDER = `human-tasks: if your answer asks the user to do anything themselves (run a command, deploy, change a setting or UI, a physical step), call ${qualified(TOOL.add)} in this turn with one task per step, before the final answer. Before handing over again or replacing tasks, read ${qualified(TOOL.list)}: what the user already did is listed there, so hand over only what changed since.`
// Settled tasks task_list shows by default, so an agent sees what the user already did.
const RECENT_MS = 7 * 24 * 3_600_000
const RECENT_SHOWN = 15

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
          why: {
            type: 'string',
            description:
              '1-2 sentences: why this step is needed and what it unblocks or risks, so the user (or a side question in another chat) understands it without this conversation. Fill it whenever the reason is not obvious from the title.',
          },
          command: { type: 'string', description: 'The exact shell command(s) to paste, when the task is one; several lines allowed. Shown as a code block with a copy button.' },
          detail: {
            type: 'string',
            description:
              'Optional: 2-4 short markdown bullets ("- ..."), each one concrete step or check. No paragraphs. Put each value the user will paste (path, URL, setting value) in backticks: each gets its own code block with a copy button.',
          },
        },
        required: ['title'],
      },
    },
    replaces: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional: ids of open tasks these new ones supersede (same work, new details); they are dropped with a note pointing here. A task the user already settled is never replaced: hand over only what changed since it.',
    },
  },
  required: ['chat', 'tasks'],
}
const LIST_SCHEMA = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['open', 'done', 'all'],
      description: 'Default: open tasks, followed by the ones settled in the last 7 days. open: open only. done: settled only. all: everything.',
    },
    scope: { type: 'string', enum: ['chat', 'project'], description: 'This chat only (default), or every chat of this project.' },
  },
}
const UPDATE_SCHEMA = {
  type: 'object',
  properties: {
    ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
    status: { type: 'string', enum: ['done', 'open', 'dropped'] },
    note: { type: 'string', description: 'Optional: how it was settled.' },
    force: {
      type: 'boolean',
      description: 'Change a task the user settled themselves. Only when the user asked for that change in their own words; never to replace a task.',
    },
  },
  required: ['ids', 'status'],
}

type AddInput = {
  chat?: string
  tasks?: { title?: string; why?: string; command?: string; detail?: string }[]
  replaces?: string[]
}
type ListInput = { status?: 'open' | 'done' | 'all'; scope?: 'chat' | 'project' }
type UpdateInput = { ids?: string[]; status?: TaskStatus; note?: string; force?: boolean }

// Settled by the person (from the pane, or an agent told to): an agent never undoes that by itself.
const settledByUser = (task: Task) => task.status !== 'open' && (task.doneBy ?? 'you') === 'you'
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

// Nothing to open on with no surface attached (a -p run, a background agent, the desktop app not yet
// joined): skip quietly rather than raise the engine's no-surface notice.
async function openPane($: EngineInterface) {
  await expandFirst($)
  if ((await $.session.surfaces().catch(() => [])).length === 0) return
  await $.ui.open({ id: PANE, title: TITLE }).catch(() => undefined)
}

// Done, Done & continue or Skip from a row: settle it, fold it, and unfold the open task after it
// (else the first left). Done & continue also wakes the chat that handed it over.
async function settleAndAdvance($: EngineInterface, id: string, status: 'done' | 'dropped', isContinue = false) {
  const before = openInOrder(await shownTasks($))
  const at = before.findIndex(t => t.id === id)
  const changed = await setStatus($, [id], status, 'you')
  if (isContinue) await notifyAskers($, changed)
  const rest = before.filter(t => t.id !== id)
  const next = rest[Math.max(0, at)] ?? rest[rest.length - 1]
  await update($, expanded, x => ({ ...(x ?? {}), [id]: false, ...(next ? { [next.id]: true } : {}) }))
}

// $.fs has no delete, so the host's own command removes the files: `del` on Windows, `rm` elsewhere.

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

// The person pressed Done & continue: wake each chat that handed the task over, so its agent carries
// on without being told "done". One message per chat; a chat that is gone is skipped.
async function notifyAskers($: EngineInterface, settled: Task[]) {
  const byChat = new Map<string, Task[]>()
  for (const task of settled) {
    for (const ask of task.asks) byChat.set(ask.sessionId, [...(byChat.get(ask.sessionId) ?? []), task])
  }
  for (const [to, tasks] of byChat) {
    const lines = tasks.map(t => `- ${t.id} ${t.status === 'dropped' ? 'skipped' : 'done'}: ${t.title}${t.command ? ` (\`${t.command}\`)` : ''}`)
    const text = `Human tasks settled by the user in the checklist:\n${lines.join('\n')}\nCarry on with what these unblock.`
    try {
      // A session can't message itself: its own tasks start a turn here instead.
      if (to === sessionId) {
        void $.prompt.submit({ text })
        continue
      }
      const sent = await $.session.send({ to: { sessionId: to }, text })
      if (!sent.isDelivered) $.ui.toast(`Couldn't tell the other chat: ${sent.reason}`)
    } catch (error) {
      // The chat is closed or unknown: the checklist still shows the change.
      $.ui.toast(`Couldn't tell the other chat: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

// Settled within RECENT_MS, newest settled first, at most RECENT_SHOWN.
function recentSettled(tasks: Task[], now: number) {
  return tasks
    .filter(t => t.status !== 'open' && now - (t.doneAt ?? t.createdAt) <= RECENT_MS)
    .sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))
    .slice(0, RECENT_SHOWN)
}

function describe(task: Task, now: number) {
  const box = task.status === 'done' ? '[x]' : task.status === 'dropped' ? '[-]' : '[ ]'
  const chat = lastAsk(task)
  const where = chat ? ` · chat "${chat.chat}"${chat.sessionId === sessionId ? ' (this chat)' : ''}` : ''
  const settled = task.status !== 'open' && task.doneAt ? ` · ${task.status} by ${task.doneBy ?? 'you'} ${ago(task.doneAt, now)}` : ''
  const command = task.command ? ` — \`${task.command}\`` : ''
  return `- ${box} ${task.id}  ${task.title}${command}${where}${settled}${task.note ? ` · note: ${task.note}` : ''}`
}

// Within a chat: the newest hand-over first, its steps in the order the agent gave them.
const stepOrder = (a: Task, b: Task) =>
  (lastAsk(b)?.at ?? 0) - (lastAsk(a)?.at ?? 0) || a.createdAt - b.createdAt || a.id.localeCompare(b.id)

// The open tasks as the pane lists them: this chat's group first, then the other chats, newest first.
function openInOrder(shown: Task[]) {
  const groups = new Map<string, { at: number; tasks: Task[] }>()
  for (const task of shown.filter(t => t.status === 'open')) {
    const ask = lastAsk(task)
    if (!ask) continue
    const group = groups.get(ask.sessionId) ?? { at: 0, tasks: [] }
    group.at = Math.max(group.at, ask.at)
    group.tasks.push(task)
    groups.set(ask.sessionId, group)
  }
  return [...groups.entries()]
    .sort(([a, ga], [b, gb]) => (a === sessionId ? -1 : b === sessionId ? 1 : gb.at - ga.at))
    .flatMap(([, g]) => g.tasks.sort(stepOrder))
}

async function shownTasks($: EngineInterface) {
  const all = await read($, tasksAtom)
  return (await read($, allChats)) ? all : all.filter(isMine)
}

// With no open task expanded, the first one is, so the pane opens on what to do next.
async function expandFirst($: EngineInterface) {
  const order = openInOrder(await shownTasks($))
  const open = await read($, expanded)
  if (order.length === 0 || order.some(t => open[t.id])) return
  await update($, expanded, x => ({ ...(x ?? {}), [order[0]!.id]: true }))
}

// A detail split into runs of bullets, each bullet with an inline value (`...`) followed by that
// value as a code block, which carries the surface's copy button; fenced blocks stay code blocks.
type DetailPart = { kind: 'text'; text: string } | { kind: 'code'; source: string; language: string }
function detailParts(detail: string, command?: string): DetailPart[] {
  const parts: DetailPart[] = []
  let prose: string[] = []
  const flush = () => {
    if (prose.length) parts.push({ kind: 'text', text: prose.join('\n') })
    prose = []
  }
  const fence = /```([\w-]*)\n([\s\S]*?)```/g
  let at = 0
  for (const m of [...detail.matchAll(fence), null]) {
    const text = detail.slice(at, m ? m.index : undefined).trim()
    for (const line of text ? asBullets(text).split('\n') : []) {
      prose.push(line)
      const values = [...line.matchAll(/`([^`\n]+)`/g)].map(v => v[1]!.trim()).filter(v => v.length >= 3 && v !== command)
      if (values.length === 0) continue
      flush()
      for (const source of values) parts.push({ kind: 'code', source, language: 'text' })
    }
    if (!m) break
    flush()
    parts.push({ kind: 'code', source: m[2]!.replace(/\n$/, ''), language: m[1] || 'text' })
    at = m.index + m[0].length
  }
  flush()
  return parts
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

// Ask: a /btw side question about the task, drafted in the prompt box for the person to finish.
// /btw answers from this chat's transcript, so a task from another chat carries its own why.
async function askAbout($: EngineInterface, task: Task) {
  const ask = lastAsk(task)
  const isHere = ask?.sessionId === sessionId
  // /btw is built in everywhere the pane runs, yet the desktop app leaves it out of $.command.list.
  const lines = [
    `/btw About the task "${task.title}"${ask ? ` from chat "${ask.chat}"${isHere ? ' (this chat)' : ''}` : ''}:`,
    task.why ? `Why: ${task.why}` : '',
    task.command ? `Command: ${task.command}` : '',
    task.detail ? asBullets(task.detail) : '',
    ask && !isHere ? `It was handed over in chat "${ask.chat}", which has the full context.` : '',
    'Question: ',
  ].filter(Boolean)
  const draft = lines.join('\n')
  const box = await $.prompt.read()
  const filled = box.text.trim()
    ? await $.prompt.fill({ text: `\n${draft}`, mode: 'append' })
    : await $.prompt.fill({ text: draft, mode: 'replace' })
  if (!filled.isFilled) $.ui.toast("Couldn't fill the prompt box: close the dialog and press Ask again.")
  else $.ui.toast('Drafted a /btw question below; type it and press Enter.')
}

// Every pane action, by id: `row:`, `check:`, `done:`, `continue:`, `drop:`, `reopen:`, `ask:` take a task id,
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
  } else if (kind === 'done') await settleAndAdvance($, arg, 'done')
  else if (kind === 'continue') await settleAndAdvance($, arg, 'done', true)
  else if (kind === 'drop') await settleAndAdvance($, arg, 'dropped')
  else if (kind === 'reopen') await setStatus($, [arg], 'open', 'you')
  else if (kind === 'ask') {
    const task = all.find(t => t.id === arg)
    if (task) await askAbout($, task)
  } else if (action === 'all:check') await setStatus($, openIds, 'done', 'you')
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
          'Call this in the same turn whenever you ask the user to do something themselves (run or re-run a command, deploy, change a setting or UI you cannot reach, a physical step): it records each task on this chat’s checklist. A repeat (the same deploy again) is recorded again as its own task, with its own time. When your work changed what an earlier task asks, check task_list first: if the user already did it, add a task for only what changed since (e.g. "re-paste the 2 scripts that changed"), never the whole step again; if it is still open, pass its id in `replaces`. Returns the task ids, and what the user already finished in this chat.',
        inputSchema: ADD_SCHEMA,
        isDeferred: false,
      }),
      $.tool.register({
        name: TOOL.list,
        description:
          "Read the user's manual-task checklist (this chat by default; scope project for every chat of this project): open tasks, then the ones settled in the last 7 days, with ids, titles, commands, which chat gave them, and who settled them when. Read it before asking whether something was done, before handing over a step again or replacing tasks, and when the user mentions earlier tasks. A task missing from the open list may be one the user already finished: look at the settled section before assuming anything.",
        inputSchema: LIST_SCHEMA,
        isDeferred: false,
      }),
      $.tool.register({
        name: TOOL.update,
        description:
          'Mark checklist tasks done (finished), dropped (skipped) or open again, by id. Only when the user says so or you verified it yourself. A task the user settled is refused unless force is set (the user asked for it); to supersede an open task use task_add `replaces` instead.',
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

  // A slash command skips the reminder above, yet skills (/docker-new, /docker-archive) are where most
  // hand-offs are written: every skill's text, typed or loaded by the Skill tool, ends with it instead.
  on('skill.prompt', async ($, e, next) => {
    const { text } = await next(e)
    return { text: `${text}\n\n${REMINDER}` }
  })

  on('command.run', { command: 'human-tasks' }, async $ => {
    const tasks = await refresh($)
    await expandFirst($)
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
        ...(item.why?.trim() ? { why: item.why.trim() } : {}),
        ...(item.detail?.trim() ? { detail: item.detail.trim() } : {}),
        root,
        asks: [{ sessionId, chat, at: now }],
        // One millisecond apart, so the steps keep the order the agent gave them.
        createdAt: now + lines.length,
        status: 'open',
      }
      await save($, task)
      tasks.push(task)
      lines.push(`${task.id}  ${title}`)
    }
    // Superseded open tasks go; one the user already settled stays as it is, and the agent is told.
    const newIds = lines.map(l => l.split(' ')[0]!)
    const replaced: string[] = []
    const kept: Task[] = []
    for (const id of input.replaces ?? []) {
      const old = tasks.find(t => t.id === id)
      if (!old || newIds.includes(id)) continue
      if (old.status !== 'open') kept.push(old)
      else {
        await save($, { ...old, status: 'dropped', doneAt: now, doneBy: 'agent', note: `Replaced by ${newIds.join(', ')}` })
        replaced.push(id)
      }
    }
    const fresh = await refresh($)
    // A new hand-over opens on its first step.
    await update($, expanded, x => ({ ...(x ?? {}), [newIds[0]!]: true }))
    void openPane($)
    const finished = recentSettled(fresh.filter(t => isMine(t) && !newIds.includes(t.id) && !replaced.includes(t.id)), now)
    return {
      result: [
        `Recorded on the user's checklist:\n${lines.join('\n')}`,
        replaced.length ? `Replaced (dropped): ${replaced.join(', ')}` : '',
        kept.length
          ? `Not replaced, the user already settled them:\n${kept.map(t => describe(t, now)).join('\n')}\nIf a new task repeats one of these, drop it and add one for only what changed since.`
          : '',
        finished.length ? `Already settled in this chat (don't hand these over again):\n${finished.map(t => describe(t, now)).join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    }
  }).catch(($, e, next) => (next.called ? next(e) : { result: `human-tasks failed: ${String(e.tool)}`, isError: true as const }))

  on('tool.call', { tool: /^mcp__human-tasks__task_list$/ }, async ($, e) => {
    const input = e as unknown as ListInput
    const now = await $.clock.now()
    const scoped = (await refresh($))
      .filter(t => input.scope === 'project' || isMine(t))
      .sort((a, b) => (lastAsk(b)?.at ?? 0) - (lastAsk(a)?.at ?? 0))
    const where = input.scope === 'project' ? '' : ' from this chat'
    if (!input.status) {
      // The default: what is left to do, and what the user already did lately.
      const open = scoped.filter(t => t.status === 'open')
      const settled = recentSettled(scoped, now)
      if (open.length === 0 && settled.length === 0) return { result: `No open or recently settled tasks${where}.` }
      return {
        result: [
          open.length ? `${open.length} open task(s), newest first:\n${open.map(t => describe(t, now)).join('\n')}` : `No open tasks${where}.`,
          settled.length ? `Settled in the last 7 days, newest first (don't hand these over again):\n${settled.map(t => describe(t, now)).join('\n')}` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      }
    }
    const status = input.status
    const tasks = scoped.filter(t => (status === 'all' ? true : status === 'open' ? t.status === 'open' : t.status !== 'open'))
    if (tasks.length === 0) return { result: `No ${status === 'all' ? '' : `${status} `}tasks${where}.` }
    return { result: [`${tasks.length} task(s), newest first:`, ...tasks.map(t => describe(t, now))].join('\n') }
  }).catch(($, e, next) => (next.called ? next(e) : { result: `human-tasks failed: ${String(e.tool)}`, isError: true as const }))

  on('tool.call', { tool: /^mcp__human-tasks__task_update$/ }, async ($, e) => {
    const input = e as unknown as UpdateInput
    const status = input.status
    if (!status || !['done', 'open', 'dropped'].includes(status)) return { result: 'status must be done, open or dropped.', isError: true as const }
    const now = await $.clock.now()
    const known = await load($)
    // What the user settled stays settled unless they asked for the change themselves.
    const guarded = input.force
      ? []
      : known.filter(t => (input.ids ?? []).includes(t.id) && settledByUser(t) && t.status !== status)
    const ids = (input.ids ?? []).filter(id => !guarded.some(t => t.id === id))
    const changed = await setStatus($, ids, status, 'agent', input.note?.trim() || undefined)
    const missing = ids.filter(id => !changed.some(t => t.id === id))
    return {
      ...(guarded.length && changed.length === 0 ? { isError: true as const } : {}),
      result: [
        changed.length ? `Updated:\n${changed.map(t => describe(t, now)).join('\n')}` : 'Nothing updated.',
        guarded.length
          ? `Refused, the user settled these themselves:\n${guarded.map(t => describe(t, now)).join('\n')}\nIf your work changed what one asks, add a task for only what changed since. Pass force: true only when the user asked for this change.`
          : '',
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
              {task.why && <Markdown text={task.why} dimColor />}
              {task.command && <Code source={task.command} language="powershell" />}
              {task.detail &&
                detailParts(task.detail, task.command).map((part, i) =>
                  part.kind === 'text' ? (
                    <Markdown key={`detail-${task.id}-${i}`} text={part.text} dimColor />
                  ) : (
                    <Code key={`value-${task.id}-${i}`} source={part.source} language={part.language} />
                  ),
                )}
              {meta.length > 0 && (
                <Text color={INK.meta} size="footnote" wrap="truncate-end">
                  {meta.join(' · ')}
                </Text>
              )}
              <Box flexDirection="row" gap="sm">
                {isOpen && (
                  <Button key={`continue-${task.id}`} variant="primary" label="Done & continue" onPress={() => void act($, `continue:${task.id}`)} />
                )}
                {isOpen ? (
                  <Button key={`done-${task.id}`} label="Done" onPress={() => void act($, `done:${task.id}`)} />
                ) : (
                  <Button key={`reopen-${task.id}`} label="Reopen" onPress={() => void act($, `reopen:${task.id}`)} />
                )}
                {isOpen && (
                  <Button key={`drop-${task.id}`} label="Skip" onPress={() => void act($, `drop:${task.id}`)}>
                    <Text color={INK.skip}>Skip</Text>
                  </Button>
                )}
                <Button key={`ask-${task.id}`} label="Ask" onPress={() => void act($, `ask:${task.id}`)} />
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
              {!isFolded && group.tasks.sort(stepOrder).map(t => row(t))}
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
