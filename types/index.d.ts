export type TaskStatus = 'open' | 'done' | 'dropped'

// One time an agent handed the task over: which chat, under what name, when.
export type TaskAsk = { sessionId: string; chat: string; at: number }

export type Task = {
  id: string
  title: string
  detail?: string
  // Why the step is needed, so it reads without the chat that handed it over (and travels with Ask).
  why?: string
  // The exact shell line, when the task is one: shown as a code block with a copy button.
  command?: string
  // The project the chat ran in; a chat only ever sees its own project's tasks.
  root: string
  // The chat that handed the task over. A repeat is a new task, so this holds one entry.
  asks: TaskAsk[]
  createdAt: number
  status: TaskStatus
  doneAt?: number
  doneBy?: 'you' | 'agent'
  note?: string
}

declare module 'claude-code' {
  interface PluginState {
    'human-tasks': {
      tasks: Shaped<Task[]>
      showDone: boolean
      // When the folder was last read: every refresh writes it, so the ages redraw.
      tick: number
      // On: every chat of the project, grouped by chat. Off: this chat only.
      allChats: boolean
      // True for the blink while Refresh clears and repopulates the list.
      refreshing: boolean
      // True while the toolbar asks to confirm Clear done.
      confirmingClear: boolean
      // ⓘ open per task id.
      expanded: Shaped<Record<string, boolean>>
      // Folded chat groups, by session id.
      collapsed: Shaped<Record<string, boolean>>
    }
  }
}
