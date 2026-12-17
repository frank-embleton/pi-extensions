# Pi Extensions

Personal Pi extension package.

## Extensions

- `btw` — side-channel assistant overlay
- `doppelclaude` — Claude Agent SDK provider with one standalone system prompt; Claude Code's prompt preset, settings files, and Pi instructions are not forwarded ([upstream reference, not current configuration](extensions/doppelclaude/README.upstream.md))
- `mode-presets` — switch model/thinking presets
- `persistent-reasoning` — opt-in Codex-style task deadlines for GPT-6.3 Astra
- `subagents` — background Pi worker agents

## Persistent reasoning

Select `openai-codex/gpt-6.3-astra` and set a per-task budget before sending a task.
Use `/persistent 30m`, `/persistent 2h`, or `/persistent 1h30m` (1 minute to 24 hours).
`/persistent on` sets 24 hours. Change the budget while idle; it applies to each new task.
Use `/persistent status` to check the mode and `/persistent off` to restore the
configured thinking level. Switching models or reloading resets the mode. If you
restrict tools with `--tools`, include `persistent_clock`.

Each task gets a fixed UTC deadline, shared across tool calls and retries.
The footer shows the remaining time. This uses Codex-style developer instructions,
local time reminders and a clock tool, not the public API's hosted persistent mode.
The deadline guides the model; it does not kill a running tool or guarantee 24 hours
of work. Keep Pi running. Long tasks can consume more of your subscription quota.

## Doppelclaude models omitted by discovery

Claude Code's SDK discovery can omit models that work when selected explicitly.
Add those models under `providers.doppelclaude` in `~/.pi/agent/models.json`:

```json
{
  "providers": {
    "doppelclaude": {
      "baseUrl": "claude-code://local",
      "api": "doppelclaude",
      "models": [{
        "id": "claude-fable-5-2",
        "name": "Claude Fable 5.2",
        "reasoning": true,
        "input": ["text", "image"],
        "contextWindow": 1000000,
        "maxTokens": 128000
      }]
    }
  }
}
```

Merge this into existing settings rather than replacing the file. Only stable IDs
such as `claude-fable-5-2` are accepted; the bridge adds `[1m]` for context windows
over 200k. Claude Code enforces model access and minimum CLI versions at request
time. Supply `cost` metadata if you need Pi's cost estimates; omitted prices default
to zero. These explicit models supplement automatic discovery.

Run the model validation tests with `node --test extensions/doppelclaude/models.test.mjs`
(Node.js 22.13+).

## Skills

Includes the personal skills under `skills/`.

- `clickup-ticket` — start or finish work on a ClickUp task. Run `/skill:clickup-ticket start <task url>` to read the ticket (including screenshots); it then proposes starting a timer and setting the status to Development; run `/skill:clickup-ticket end [@person] [status]` to post a short comment, hand off, set the status (default review) and stop the timer.
- `unslop-anything` — opt-in UI and UX review. Run `/skill:unslop-anything review [screens]`. Reviews leave the UI unchanged and save a report under `.unslop-anything/visits/` by default. No edit hook is installed.

## Install on a new machine

This repository is a Pi package. Install it globally from GitHub:

```bash
pi install https://github.com/frank-embleton/pi-extensions
pi list
```

Pi loads the extensions and skills declared in `package.json`. To also use the shared global instructions and mode presets, run this once on each machine after installing:

```bash
node ~/.pi/agent/git/github.com/frank-embleton/pi-extensions/scripts/link-config.mjs
```

Then restart Pi, or run `/reload` in an existing session.

If you are giving this README to Pi on another machine, ask it:

> Install the Pi package from `https://github.com/frank-embleton/pi-extensions` globally, run its `scripts/link-config.mjs` script from the installed package directory, verify it with `pi list`, and tell me whether I need to restart or reload Pi.

## Shared global configuration

- `config/AGENTS.md` contains the shared global instructions.
- `config/mode-presets.json` contains the shared model/thinking presets.
- `scripts/link-config.mjs` symlinks these files into `~/.pi/agent/` (or `PI_CODING_AGENT_DIR` when set).

The script backs up existing regular files under the agent directory's `backups/shared-config-*` directory. Rerunning it leaves correct links alone and refuses to replace unexpected symlinks or directories. It does not touch credentials, device IDs, settings, or `mode-presets-selection.json`; those remain machine-local.

Run the script from Pi's managed package checkout so package updates refresh the linked files. Edit shared files in your development checkout, commit and push them, then update the package on each machine. Do not edit the linked files through `~/.pi/agent/`: those writes would modify the managed checkout and be lost on update.

To stop sharing a file, remove its symlink and copy the desired file from the backup directory into its place.

Test the setup script with:

```bash
node --test scripts/link-config.test.mjs
```

## Updating

Pi checks unpinned packages for updates during interactive startup. After changes are committed and pushed to this repository, update with:

```bash
pi update --extensions
```

Then restart Pi or run `/reload`. Do not edit Pi's managed clone under `~/.pi/agent/git/`, because package updates reset and clean that checkout.

## License

Original content in this repository is available under the [MIT License](LICENSE). Copied and vendored components retain their original MIT notices; see [Third-party notices](THIRD_PARTY_NOTICES.md).
