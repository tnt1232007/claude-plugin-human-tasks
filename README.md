# Human Tasks

A Claude Code mod: a checklist per chat of the manual tasks agents hand you (run a command, deploy, change a setting they cannot reach).

- **Agents record them.** The tools `task_add`, `task_list` and `task_update` tell every agent to record a task whenever it asks you to do something, to read the list before asking whether you did it, and to tick one off only when you say so. Each prompt you type also carries a one-line reminder, since a long hand-off can forget the tool description.
- **You tick them off.** The **Human tasks** pane (`/human-tasks`) lists the tasks this chat handed you, under **New**; **All chats** shows every chat of the project, grouped by chat. Expand a row for its command (with a copy button), short notes, **Finish** or **Skip**, and **Copy** (title, command and notes to the clipboard, since pane text can't be selected). Finished and skipped tasks wait under **Done**, where **Reopen** brings them back.
- **Repeats stay separate.** Handing over the same deploy twice gives two tasks, each with its own time.

## Where tasks live

One JSON file per task in `~/.claude/human-tasks/` (`%USERPROFILE%\.claude\human-tasks\` on Windows), each naming the chat that handed it over. A chat shows and lists only its own tasks; **All chats** (and `task_list` with `scope: "project"`) shows every chat of the same project. Chats poll the folder every 10 seconds, so a change made in one shows in another's All chats view.

## Cleanup

- **Automatic:** when a chat starts, finished and skipped tasks settled more than 30 days ago are deleted, in every project. Open tasks are never deleted, however old.
- **By hand:** **Clear done** in the toolbar deletes the finished and skipped tasks the pane shows (this chat's, or every chat's with **All chats** on) after you confirm. Unlike **Skip**, it cannot be undone.

## Install

```
claude plugin marketplace add <path to this folder>
claude plugin install human-tasks@human-tasks
```

The marketplace is this folder itself, so an edit here loads after `/reload-plugins`.

## Develop

```
claude plugin validate .
claude plugin test .
```
