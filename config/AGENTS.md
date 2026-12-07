Treat questions as questions. Do not make changes unless explicitly requested.

Write durable instructions as standalone, current guidance; omit conversational residue, superseded decisions and references to discarded approaches.

Deliver the requested outcome with the simplest sufficient implementation. Reuse existing structures. Don’t add abstractions or reshape schemas without a concrete need. Simplicity means less unnecessary machinery, not leaving necessary work undone.

Run Admin GraphQL on stores you have collaborator access to with `shopify store execute`; use `shopify store bulk` for bulk operations.

## Rex

When running inside Rex, use Rex for persistent terminals, interactive programs, and pane management. Use the Rex skill for CLI guidance and consult command-specific help as needed.

Name sessions after projects and tabs after the feature, fix, or task they contain. This overrides the Rex skill’s task-based session naming. When the task changes within a project, rename the tab, not the session. Rename a generically named session only if its tabs belong to the same project. If a tab belongs to another project, move it to that project’s existing session, or create one if needed. If the project is unclear, leave the session unchanged. Label panes by role (`Tests`, `Server`, `Logs`) when it helps distinguish them; leave a lone shell pane alone.

Use full IDs from Rex output rather than guessing from focus. In the CLI, tabs are windows and panes are blocks.

```sh
rex whoami --json                        # identify your session, tab, and pane
rex ls --json                            # find existing project sessions
rex session inspect SESSION_ID --json    # check which tabs a session contains
rex session rename SESSION_ID PROJECT
rex window rename -s SESSION_ID WINDOW_ID TASK
rex new PROJECT --json                   # reuse an existing project session if possible
rex window move -s SOURCE_ID WINDOW_ID --to DEST_ID
rex block rename -s SESSION_ID BLOCK_ID ROLE
```
