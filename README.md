# Human Tasks

A Claude Code mod: a checklist per chat of the manual tasks agents hand you (run a command, deploy, change a setting they cannot reach).

- **Agents record them.** The tools `task_add`, `task_list` and `task_update` tell every agent to record a task whenever it asks you to do something, to read the list before asking whether you did it, and to tick one off only when you say so. Each prompt you type also carries a one-line reminder, since a long hand-off can forget the tool description.
- **You tick them off.** The **Human tasks** pane (`/human-tasks`) lists the tasks this chat handed you, under **New**; **All chats** shows every chat of the project, grouped by chat. Expand a row for its command, short notes, and **Done** or **Skip**; the command, each value in backticks in the notes (a path, a URL, a setting) and any fenced block get a code block with a copy button. A new hand-off opens on its first step, steps listed in the order the agent gave them, and Done or Skip folds the row and opens the next. Finished and skipped tasks wait under **Done**, where **Reopen** brings them back. **Ask** drafts a `/btw` side question about the task in the prompt box (after anything you already typed): its title, why it's needed, command and notes, and the chat that handed it over, so you type your question and press Enter.
- **What you did stays done.** `task_list` shows the tasks settled in the last 7 days under the open ones, so an agent sees what you already did before it hands work over again. An agent can't drop or reopen a task you ticked off unless you ask it to, and `task_add`'s `replaces` drops only open tasks: a superseded task you already finished stays finished, and the agent is told to hand over only what changed since.
- **Repeats stay separate.** Handing over the same deploy twice gives two tasks, each with its own time.

## Where tasks live

One JSON file per task in `~/.claude/human-tasks/` (`%USERPROFILE%\.claude\human-tasks\` on Windows), each naming the chat that handed it over. A chat shows and lists only its own tasks; **All chats** (and `task_list` with `scope: "project"`) shows every chat of the same project. Chats poll the folder every 10 seconds, so a change made in one shows in another's All chats view.

## Cleanup

- **Automatic:** when a chat starts, finished and skipped tasks settled more than 30 days ago are deleted, in every project. Open tasks are never deleted, however old.
- **By hand:** **Clear done** in the toolbar deletes the finished and skipped tasks the pane shows (this chat's, or every chat's with **All chats** on) after you confirm. Unlike **Skip**, it cannot be undone.

## Install

At the prompt of a terminal session:

```
/plugin install human-tasks --marketplace tnt1232007/claude-plugin-human-tasks
```

From a shell:

```
claude plugin install human-tasks --marketplace tnt1232007/claude-plugin-human-tasks
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `tnt1232007/claude-plugin-human-tasks`, then Add plugin.

For development, add a local clone as the marketplace instead, so an edit loads after `/reload-plugins`:

```
claude plugin marketplace add <path to this folder>
claude plugin install human-tasks@human-tasks
```

## Develop

```
claude plugin validate .
claude plugin test .
```
