import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'human-tasks',
  component: 'Pane',
  requestId: 'human-tasks',
  props: {
    title: 'Tasks',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 80 },
    view: {},
  },
} as const

const NOW = Date.parse('2026-11-04T10:00:00.000Z')
const DIR = 'C:/Users/me/.claude/human-tasks'
type On = Parameters<Parameters<typeof test>[1]>[1]

// The task folder in memory, shared by "chats" the way the real folder is.
function world(on: On, files: Map<string, string>, sessionId = 'chat-a', runs: { argv: string[]; stdin?: string }[] = [], surfaces: ('desktop' | 'terminal')[] = ['desktop'], opened: string[] = []) {
  let tick = 1
  const mtimes = new Map<string, number>()
  on('session.root', () => ({ value: 'D:/Workspace/docker' }))
  on('session.id', () => ({ value: sessionId }))
  on('env.get', (_, e) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/me' : undefined }))
  on('fs.list', () => ({
    value: [...files.keys()].map(name => ({ name, kind: 'file' as const, size: 1, mtimeMs: mtimes.get(name) ?? 0, isLink: false })),
  }))
  on('fs.read', (_, e) => ({ value: files.get(e.path.slice(DIR.length + 1)) ?? '' }))
  on('fs.write', (_, e) => {
    const name = e.path.slice(DIR.length + 1)
    files.set(name, e.text)
    mtimes.set(name, tick++)
    return { value: undefined }
  })
  // The delete command (rm here, since OS is not Windows_NT): drop each named file.
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    runs.push({ argv, stdin: e.init?.stdin })
    if (argv[0] === 'rm') for (const path of argv.slice(3)) files.delete(path.slice(DIR.length + 1))
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.register', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'human-tasks' } }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('session.surfaces', () => ({ value: surfaces }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
}

const text = (r: unknown) => String((r as { result?: unknown }).result ?? '')
const saved = (files: Map<string, string>) => [...files.values()].map(t => JSON.parse(t))
const idOf = (files: Map<string, string>, title: string) => saved(files).find(t => t.title === title).id as string

test('an agent records tasks; a repeat is its own task with its own time', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })

  const first = await $.tool.call({
    tool: 'mcp__human-tasks__task_add',
    chat: 'Gatus alert tuning',
    tasks: [
      { title: 'Deploy gatus', command: 'dcd gatus -Deploy', detail: 'Wait for the container to restart. Then open the status page.' },
      { title: 'Enable DNS rebind protection on the UDR7' },
    ],
  })
  expect(text(first)).toContain('Deploy gatus')
  await clock.advance(5 * 60_000)
  const again = await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'Gatus alert tuning', tasks: [{ title: 'Deploy gatus', command: 'dcd gatus -Deploy' }] })
  expect(text(again)).not.toContain('already open')
  const deploys = saved(files).filter(t => t.title === 'Deploy gatus')
  expect(deploys.length).toBe(2)
  expect(deploys[1].createdAt - deploys[0].createdAt).toBe(5 * 60_000)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // This chat's section is "New"; no chat tag, no task id, no repeat counter.
    const id = idOf(files, 'Deploy gatus')
    expect((await ui.find({ type: 'Text', text: /New$/, in: 'hit-chat:chat-a' }))?.text).toBe('  New')
    expect(await ui.find({ type: 'Text', text: /this chat|Gatus alert tuning/, in: 'hit-chat:chat-a' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /t-[0-9a-z]{5}|asked|×/, in: 'hit-row:' + id })).toBeUndefined()
    // Each deploy row carries its own age.
    expect((await ui.find({ type: 'Text', text: /^[0-9]+[smhd]$/, in: 'hit-row:' + deploys[0].id }))?.text).toBe('5m')
    expect((await ui.find({ type: 'Text', text: /^[0-9]+[smhd]$/, in: 'hit-row:' + deploys[1].id }))?.text).toBe('0s')
    // Each hand-over opens on its first step, both deploys here; a header folds and unfolds its row.
    const newest = deploys[1].id
    expect((await ui.findAll({ type: 'Code' })).map(c => c.text)).toEqual(['dcd gatus -Deploy', 'dcd gatus -Deploy'])
    await ui.post({ press: `row:${newest}` }, { in: `hit-row:${newest}` })
    expect((await ui.findAll({ type: 'Code' })).length).toBe(1)
    await ui.post({ press: `row:${newest}` }, { in: `hit-row:${newest}` })
    await ui.unmount()
  }
})

test('a click anywhere in a row folds and unfolds it, and prose details read as bullets', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({
    tool: 'mcp__human-tasks__task_add',
    chat: 'Gatus',
    tasks: [{ title: 'Deploy gatus', detail: 'Wait for the restart. Then check the status page.' }],
  })
  const id = idOf(files, 'Deploy gatus')

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The only open task opens expanded; a click far right of the region, nowhere near the words, folds it.
  await ui.pointer({ type: 'down', x: 50, y: 0, button: 'left', in: `hit-row:${id}` })
  expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
  await ui.pointer({ type: 'down', x: 50, y: 0, button: 'left', in: `hit-row:${id}` })
  const md = await ui.find({ type: 'Markdown' })
  expect(md?.text).toBe('- Wait for the restart.\n- Then check the status page.')
  await ui.unmount()
})

test('ticking a task off saves it as done by you; Done reopens it', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'Deploys', tasks: [{ title: 'Deploy wud', command: 'dcd wud -Deploy' }] })
  const id = idOf(files, 'Deploy wud')

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: `done-${id}` })
  expect(saved(files)[0].status).toBe('done')
  expect(saved(files)[0].doneBy).toBe('you')
  expect(await ui.find({ type: 'Text', text: /No open tasks/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /Done$/, in: 'hit-section:done' }))?.text).toBe('  Done')

  await ui.post({ press: 'section:done' }, { in: 'hit-section:done' })
  // Done folded it; unfold it under Done to reopen it.
  await ui.post({ press: `row:${id}` }, { in: `hit-row:${id}` })
  await ui.press({ key: `reopen-${id}` })
  expect(saved(files)[0].status).toBe('open')
  await ui.unmount()
})

test('the bulk actions check, expand and drop every open task', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({
    tool: 'mcp__human-tasks__task_add',
    chat: 'Bulk',
    tasks: [
      { title: 'One', command: 'echo one' },
      { title: 'Two', command: 'echo two' },
    ],
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.post({ press: 'all:expand' }, { in: 'hit-all:expand' })
  expect((await ui.findAll({ type: 'Code' })).length).toBe(2)
  await ui.post({ press: 'all:collapse' }, { in: 'hit-all:collapse' })
  expect((await ui.findAll({ type: 'Code' })).length).toBe(0)
  await ui.post({ press: 'all:drop' }, { in: 'hit-all:drop' })
  expect(saved(files).map(t => t.status)).toEqual(['dropped', 'dropped'])
  await ui.unmount()
})

test('collapse all stays first, and reopen all appears once everything is settled', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'Bulk', tasks: [{ title: 'One' }, { title: 'Two' }] })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const toolbar = async () => (await ui.findAll({ type: 'Client' })).map(c => c.key).filter(k => /^hit-(refresh|all:)/.test(k ?? ''))
  expect(await toolbar()).toEqual(['hit-refresh', 'hit-all:expand', 'hit-all:check', 'hit-all:drop'])

  await ui.post({ press: 'all:expand' }, { in: 'hit-all:expand' })
  await ui.post({ press: 'all:check' }, { in: 'hit-all:check' })
  // Everything settled: collapse still there, check and skip gone, reopen all offered.
  expect(await toolbar()).toEqual(['hit-refresh', 'hit-all:collapse', 'hit-all:reopen', 'hit-all:clear'])
  await ui.post({ press: 'all:reopen' }, { in: 'hit-all:reopen' })
  expect(saved(files).map(t => t.status)).toEqual(['open', 'open'])
  await ui.unmount()
})

test('refresh rereads the folder and redraws the ages', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'Ages', tasks: [{ title: 'Deploy ntfy' }] })
  const id = idOf(files, 'Deploy ntfy')

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^[0-9]+[smhd]$/, in: `hit-row:${id}` }))?.text).toBe('0s')
  await clock.set(NOW + 25 * 60_000)
  const pressed = ui.post({ press: 'refresh' }, { in: 'hit-refresh' })
  await clock.advance(0)
  // While it blinks the list is cleared, then it comes back with the new ages.
  expect((await ui.find({ type: 'Text', text: /Refreshing/ }))?.text).toBe('Refreshing…')
  await clock.advance(400)
  await pressed
  expect(await ui.find({ type: 'Text', text: /Refreshing/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^[0-9]+[smhd]$/, in: `hit-row:${id}` }))?.text).toBe('25m')
  await ui.unmount()
})

test('agents read the list and mark a task done when told', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'Pocket ID', tasks: [{ title: 'Add the callback URL in Pocket ID' }] })
  const id = idOf(files, 'Add the callback URL in Pocket ID')

  const listed = text(await $.tool.call({ tool: 'mcp__human-tasks__task_list' }))
  expect(listed).toContain(`[ ] ${id}  Add the callback URL in Pocket ID`)
  expect(listed).toContain('chat "Pocket ID" (this chat)')

  const updated = text(await $.tool.call({ tool: 'mcp__human-tasks__task_update', ids: [id, 't-nope'], status: 'done', note: 'user confirmed' }))
  expect(updated).toContain(`[x] ${id}`)
  expect(updated).toContain('done by agent')
  expect(updated).toContain('Unknown ids: t-nope')
  // The default list keeps what was just settled in sight, under the open ones.
  const after = text(await $.tool.call({ tool: 'mcp__human-tasks__task_list' }))
  expect(after).toContain('No open tasks from this chat.')
  expect(after).toContain("Settled in the last 7 days, newest first (don't hand these over again):")
  expect(after).toContain(`[x] ${id}  Add the callback URL in Pocket ID`)
  expect(text(await $.tool.call({ tool: 'mcp__human-tasks__task_list', status: 'open' }))).toBe('No open tasks from this chat.')
})

test('what the user settled stays settled: agents see it, cannot undo it, and replace only open tasks', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'FileFlows port', tasks: [{ title: 'Paste the 4 scripts' }, { title: 'Rewire the flows' }] })
  const paste = idOf(files, 'Paste the 4 scripts')
  const rewire = idOf(files, 'Rewire the flows')

  // The user ticks the paste off in the pane (a new hand-over opens on its first step).
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: `done-${paste}` })
  await ui.unmount()
  expect(JSON.parse(files.get(`${paste}.json`)!).doneBy).toBe('you')

  // An agent reading the default list still sees it, as done by the user.
  expect(text(await $.tool.call({ tool: 'mcp__human-tasks__task_list' }))).toContain(`[x] ${paste}  Paste the 4 scripts`)

  // It cannot drop or reopen it without force.
  const refused = text(await $.tool.call({ tool: 'mcp__human-tasks__task_update', ids: [paste], status: 'dropped', note: 'replaced' }))
  expect(refused).toContain('Refused, the user settled these themselves:')
  expect(JSON.parse(files.get(`${paste}.json`)!).status).toBe('done')

  // Replacing both: the open one is dropped, the settled one is kept and reported.
  const added = text(
    await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'FileFlows port', tasks: [{ title: 'Rewire the flows, new order' }], replaces: [rewire, paste] }),
  )
  expect(added).toContain(`Replaced (dropped): ${rewire}`)
  expect(added).toContain('Not replaced, the user already settled them:')
  const dropped = JSON.parse(files.get(`${rewire}.json`)!)
  expect(dropped.status).toBe('dropped')
  expect(dropped.note).toContain('Replaced by')
  expect(JSON.parse(files.get(`${paste}.json`)!).status).toBe('done')

  // With force (the user asked), it can reopen.
  expect(text(await $.tool.call({ tool: 'mcp__human-tasks__task_update', ids: [paste], status: 'open', force: true }))).toContain(`[ ] ${paste}`)
})

test('each chat sees its own tasks; All chats groups every chat, this one first as New', async ($, on) => {
  mock.clock(on, { now: NOW })
  const other = {
    id: 't-other1',
    title: 'Reboot the EzViz camera',
    root: 'D:/Workspace/docker',
    asks: [{ sessionId: 'chat-b', chat: 'Frigate camera down', at: NOW - 3_600_000 }],
    createdAt: NOW - 3_600_000,
    status: 'open',
  }
  const files = new Map<string, string>([['t-other1.json', JSON.stringify(other)]])
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'Traefik routers', tasks: [{ title: 'Deploy traefik' }] })

  // The agent's list is this chat's unless it asks for the project.
  expect(text(await $.tool.call({ tool: 'mcp__human-tasks__task_list' }))).not.toContain('EzViz')
  expect(text(await $.tool.call({ tool: 'mcp__human-tasks__task_list', scope: 'project' }))).toContain('EzViz')

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const sections = async () => (await ui.findAll({ type: 'Client' })).map(c => c.key).filter(k => k?.startsWith('hit-chat:'))
  expect(await sections()).toEqual(['hit-chat:chat-a'])

  await ui.post({ press: 'scope' }, { in: 'hit-scope' })
  expect(await sections()).toEqual(['hit-chat:chat-a', 'hit-chat:chat-b'])
  expect((await ui.find({ type: 'Text', text: /Frigate/, in: 'hit-chat:chat-b' }))?.text).toBe('  Frigate camera down')
  await ui.unmount()
})

const DAY = 24 * 3_600_000
const stored = (id: string, extra: Record<string, unknown>) => [
  `${id}.json`,
  JSON.stringify({ id, title: id, root: 'D:/Workspace/docker', asks: [{ sessionId: 'chat-a', chat: 'Old', at: NOW - 90 * DAY }], createdAt: NOW - 90 * DAY, ...extra }),
] as [string, string]

test('a chat start deletes tasks settled over 30 days ago, in any project, never an open one', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>([
    stored('t-old1', { status: 'done', doneAt: NOW - 31 * DAY }),
    stored('t-new1', { status: 'done', doneAt: NOW - 29 * DAY }),
    stored('t-open1', { status: 'open' }),
    stored('t-oth1', { status: 'dropped', doneAt: NOW - 40 * DAY, root: 'D:/Workspace/elsewhere' }),
  ])
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  expect([...files.keys()].sort()).toEqual(['t-new1.json', 't-open1.json'])
})

test('Clear done deletes the settled tasks after an inline Delete, and keeps them on Cancel', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'Clear', tasks: [{ title: 'One' }, { title: 'Two' }, { title: 'Three' }] })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const one = idOf(files, 'One')
  const two = idOf(files, 'Two')
  await ui.press({ key: `done-${one}` })
  await ui.press({ key: `drop-${two}` })

  // Clear done asks inline in the toolbar, never through a dialog.
  await ui.post({ press: 'all:clear' }, { in: 'hit-all:clear' })
  await ui.post({ press: 'clear:cancel' }, { in: 'hit-clear:cancel' })
  expect(saved(files).length).toBe(3)
  expect(await ui.find({ type: 'Client', key: 'hit-clear:confirm' })).toBeUndefined()
  await ui.post({ press: 'all:clear' }, { in: 'hit-all:clear' })
  await ui.post({ press: 'clear:confirm' }, { in: 'hit-clear:confirm' })
  expect(saved(files).map(t => t.title)).toEqual(['Three'])
  expect(await ui.find({ type: 'Client', key: 'hit-all:clear' })).toBeUndefined()
  await ui.unmount()
})

test('each typed prompt carries the task_add reminder', async ($, on) => {
  mock.clock(on, { now: NOW })
  world(on, new Map())
  const seen: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    seen.push(e.context)
    return { text: e.text, context: e.context }
  })
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'scaffold seav' })
  expect(seen[0]?.some(c => c.includes('mcp__human-tasks__task_add'))).toBe(true)
})

test('a skill, typed as a slash command or loaded by the Skill tool, ends with the task_add reminder', async ($, on) => {
  mock.clock(on, { now: NOW })
  world(on, new Map())
  // The engine's own expansion, beneath the plugin: the skill's text as computed.
  on('skill.prompt', (_, e) => ({ text: e.text }))
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  const r = await $.skill.prompt({ skill: 'docker-new', text: 'Scaffold the service, then hand off.' })
  expect(r.text.startsWith('Scaffold the service, then hand off.')).toBe(true)
  expect(r.text).toContain('mcp__human-tasks__task_add')
})

test('with no surface attached, a recorded task opens no pane and raises no notice', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  const opened: string[] = []
  world(on, files, 'chat-a', [], [], opened)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  const r = await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'Headless', tasks: [{ title: 'Deploy seav' }] })
  expect(text(r)).toContain('Deploy seav')
  expect(opened).toEqual([])
})

test('the first open task opens expanded, and Done or Skip moves to the next step', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({
    tool: 'mcp__human-tasks__task_add',
    chat: 'Steps',
    tasks: [{ title: 'One', command: 'echo one' }, { title: 'Two', command: 'echo two' }, { title: 'Three', command: 'echo three' }],
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const [one, two, three] = ['One', 'Two', 'Three'].map(t => idOf(files, t))
  expect(await ui.find({ type: 'Button', key: `done-${one}` })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: `done-${two}` })).toBeUndefined()
  await ui.press({ key: `done-${one}` })
  expect(await ui.find({ type: 'Button', key: `done-${two}` })).toBeDefined()
  await ui.press({ key: `drop-${two}` })
  expect(await ui.find({ type: 'Button', key: `done-${three}` })).toBeDefined()
  await ui.unmount()
})

test('values in backticks and fenced blocks in a detail get code blocks of their own', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  const detail = ['- Library: directory `/hiv/V/J`, watch off', '- Category `VJ`', '', '```powershell', 'ssh vm-media "ls"', '```'].join('\n')
  await $.tool.call({ tool: 'mcp__human-tasks__task_add', chat: 'Values', tasks: [{ title: 'Fill Settings', detail }] })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const id = idOf(files, 'Fill Settings')
  expect(id).toMatch(/^t-/)
  expect((await ui.findAll({ type: 'Code' })).map(c => c.text)).toEqual(['/hiv/V/J', 'ssh vm-media "ls"'])
  expect((await ui.findAll({ type: 'Markdown' })).map(m => m.text)).toEqual(['- Library: directory `/hiv/V/J`, watch off', '- Category `VJ`'])
  await ui.unmount()
})

test('Ask drafts a /btw side question about the task, keeping what is already typed', async ($, on) => {
  mock.clock(on, { now: NOW })
  const files = new Map<string, string>()
  world(on, files)
  const fills: { text: string; mode?: string }[] = []
  let draft = ''
  on('prompt.read', () => ({ value: { text: draft, cursor: draft.length } }))
  on('prompt.fill', (_, e) => {
    fills.push({ text: e.text, mode: e.mode })
    return { isFilled: true } as never
  })
  await $.session.start({ cwd: 'D:/Workspace/docker', surface: 'desktop', isInteractive: true })
  await $.tool.call({
    tool: 'mcp__human-tasks__task_add',
    chat: 'Deploys',
    tasks: [{ title: 'Deploy wud', why: 'The new WUD labels only apply after a redeploy.', command: 'dcd wud -Deploy', detail: '- Check the WUD UI after' }],
  })
  const id = idOf(files, 'Deploy wud')
  expect(saved(files)[0].why).toBe('The new WUD labels only apply after a redeploy.')

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: `ask-${id}` })
  expect(fills[0]!.mode).toBe('replace')
  expect(fills[0]!.text.startsWith('/btw About the task "Deploy wud" from chat "Deploys" (this chat):')).toBe(true)
  expect(fills[0]!.text).toContain('Why: The new WUD labels only apply after a redeploy.')
  expect(fills[0]!.text).toContain('Command: dcd wud -Deploy')
  expect(fills[0]!.text).toContain('- Check the WUD UI after')

  // Something already typed stays: the draft goes after it.
  draft = 'half a thought'
  await ui.press({ key: `ask-${id}` })
  expect(fills[1]!.mode).toBe('append')

  await ui.unmount()
})
