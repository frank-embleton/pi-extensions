---
name: clickup-ticket
description: Start or finish work on a ClickUp task. Start reads the ticket and proposes a timer and Development status; end posts a short comment, hands off, and stops the timer.
argument-hint: "start <task url> | end [@person] [status]"
disable-model-invocation: true
---

# ClickUp ticket

Use the ClickUp MCP tools (`clickup_*`; find them with `searchTools("clickup")` in codemode). Parse the first argument as `start` or `end`. If missing, infer it: a task URL means `start`; otherwise `end` for the task this session worked on.

## start <task url>

1. Get the task ID from the URL: `/t/<workspace_id>/<task_id>` or `/t/<task_id>`. Chat-thread URLs (`/v/cn/…/t/…`, `/chat/r/…/t/…`) are messages, not tasks.
2. Read it with `clickup_get_task` including `description`, `attachments`, `checklists`, `custom_fields`, `subtasks`, `linked_tasks` and `dependencies`. Also read its comments.
3. Look at image attachments. For each one, call `clickup_download_task_attachment` and fetch its URL right away, once only (the URL is single-use). Save into a new empty directory under the OS temp dir. Skip duplicates (same hash), then view the images.
4. Reply briefly: title, status, assignees, due date (say if overdue), linked ticket URL, what the attachments show, and what the problem is in one or two sentences.
5. End the reply by proposing to start a timer and set the status to Development. Do not do either until the user agrees. Do not change the task in any other way.
6. If the user agrees: check `clickup_get_current_time_entry`. If a timer is running on another task, ask before stopping it. Start the timer with `clickup_start_time_tracking`. Set the status with `clickup_update_task`, using the list's Development status (check the exact name with `expand_statuses: true`).

## end [@person] [status]

1. Post one short comment with `clickup_create_comment`: what was wrong, what was done (with counts), and open items. Use at most four lines, no headings, and no local paths or secrets. If a person is given, mention them as `[@Name](#user_mention#<numeric id>)`; get the ID from `clickup_resolve_assignees`, or from the task's people fields.
2. If a person is given, make them the only assignee with `clickup_update_task`.
3. Set the status (default: the list's review status). Check the name against `clickup_get_task` with `expand_statuses: true`.
4. Stop the timer with `clickup_stop_time_tracking` if it is running on this task.
5. Re-read the task. Report the status, assignee, comment text and tracked time.
