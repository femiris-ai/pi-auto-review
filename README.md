# pi-auto-review

Permission modes and automatic reviews for [`@gotgenes/pi-permission-system`](https://github.com/gotgenes/pi-packages/tree/main/packages/pi-permission-system). `/permission` picks how much the agent may do without asking you.

## Modes

| Mode        | `/permission …` | What happens to an ask                                                                 |
| ----------- | --------------- | -------------------------------------------------------------------------------------- |
| Read only   | `read-only`     | File edits are refused, anything else asks you                                         |
| Ask me      | `ask`           | Everything asks you, no model looks at it                                              |
| Accept edits | `edits`        | File edits in the project run, anything else asks you                                  |
| Auto-review | `auto`          | A reviewer model judges everything, and what it blocks goes to you (the default)       |
| Full access | `full`          | Everything runs, unchecked                                                             |

A mode decides only what your rules leave on `ask`: `allow` and `deny` rules hold in all of them, so a tool your rules allow also runs in Read only. Shell commands can change files too, and those are asked about rather than refused.

`/permission` alone opens a panel with three pages, which Tab turns:

- **Mode** picks the mode of this session, and the one new sessions start in.
- **Rules** shows what runs, asks or is blocked, and changes it (also `/permission rules`). See [Rules](#rules).
- **Auto-review** changes the reviewer model, its reasoning, how long questions wait, who decides for subagents, and whether the status line counts the results.

Hosts without Pi's terminal UI get a plain list of the modes; the other settings are in the [config file](#configuration).

- pi-permission-system's own commands stay out of the slash menu, where they would crowd out `/permission`. They still work, and typing `/permission-` lists them.
- The status line names the mode in a colour: red for Full access, yellow for Accept edits, green for Auto-review, blue for Read only and grey for Ask me. Your theme sets the exact shades. pi-zentui recolours other extensions' statuses unless its settings show this one in its original colours.
- A mode lasts until the session ends or reloads. New sessions cannot start in Full access.
- Accept edits still asks about `.git`, `.pi` and Pi's agent directory, where an edit could run code or loosen permissions.
- Full access turns on pi-permission-system's own auto-approve while it lasts. An agent's change to pi-permission-system's policy files still asks you.
- Subagents' asks follow the mode of the session they are forwarded to.

## Rules

The Rules page lists each kind of action with what normally happens to it, such as `Run commands  asks · 2 exceptions`. Open one to change that, or to add, change and remove exceptions such as `git push *`. A change is saved at once and holds from the next action on.

- MCP servers, their tools, skills and the tools of other extensions are picked from a searchable list. A rule for a whole server gives way to one for a single tool. Servers that are off are not listed, but their names can be typed.
- **Protected files** guards files from every tool and command, such as `*.env`. It only takes the files you name, since a rule for all of them would leave the agent unable to open anything.
- **Try a command** says what the rules do with a command, and which one decides, without running it.
- A new exception holds everywhere or only in this project, which Pi has to trust. It is placed so that narrower exceptions keep winning over wider ones. One that a later rule makes useless says `no effect`, and why.
- Changes go to the file a rule is already in. New ones go to pi-permission-system's global config, or to the project's `config.local.json`, which is not meant to be committed. Comments and other settings in them stay.
- **Allowed for now** opens pi-permission-system's own list, where what you allowed for the session can be taken back.
- Files outside the project and protected files always ask you, whatever the reviewer says, since pi-permission-system takes no one else's answer about them. Its own prompt asks then, with a line above it that says why.
- Rules in agent files are not shown.

## Auto-review

- **A block asks you at once**, in a dialog that shows the whole action, why it was stopped (in the language you write in) and what the agent said about it. There is no denial count to reach first.
- **A subagent's block goes to the main model first**, since it handed out the task. It gets the full command and the reason, the subagent asks it through `contact_supervisor` from [`pi-subagents`](https://www.npmjs.com/package/pi-subagents), and an approval covers exactly that command, once. This holds only for deletions, exposed local services and skipped safety checks; every other rule, and anything you ruled out, comes to you.
- **You can say no with a message**, which the agent gets right away.
- **The reviewer learns your answer.** An approval counts as consent to that same action on the same target, and a denial as a rejection.
- **A failed review** (timeout, provider error) also asks, and says why.
- **More choices…** opens pi-permission-system's own prompt, to allow something for the session or save a rule. Path rules and its own policy files always use that prompt, since it lets no reviewer approve them; the explanation then shows above it.
- **Without a UI** (`pi -p`), a block is denied and the agent gets the reason.

## Install

It registers under the name `auto-review`, the same as `@mzwing/pi-permission-auto-review`, so remove that one first:

```bash
pi remove npm:@mzwing/pi-permission-auto-review
pi install git:github.com/femiriss/pi-auto-review
```

pi-permission-system's config has to name it, or no mode has any effect:

```json
{ "authorizerChain": ["auto-review"] }
```

## Configuration

The settings of the `/permission` panel live in `extensions/pi-auto-review/config.json` under Pi's agent directory. After editing it by hand, run `/reload`.

| Field        | Default             | Description                                      |
| ------------ | ------------------- | ------------------------------------------------ |
| `mode`       | `auto`              | Mode a session starts in: `read-only`, `ask`, `edits` or `auto` |
| `provider`   | `openai-codex`      | Pi provider id of the reviewer                   |
| `model`      | `codex-auto-review` | Reviewer model id                                |
| `reasoning`  | `medium`            | Reasoning level of the second pass               |
| `timeoutMs`  | `90000`             | Total budget of one review, retries included     |
| `maxRetries` | `2`                 | Retries after a transient error or a bad reply   |
| `askTimeoutMs` | none              | How long a question waits before it counts as a no |
| `subagentBlocks` | `main-model`    | Who decides a subagent's block: `main-model` or `user` |
| `showCounts` | `true`              | Whether the status line counts what the reviews came to |
| `autoMode`   | built-in rules      | `environment`, `allow`, `soft_deny`, `hard_deny` |

Each `autoMode` list replaces the built-in rules unless it contains `"$defaults"`:

```json
{
  "autoMode": {
    "allow": ["$defaults", "Build Output: deleting `build`, `dist` and `target` inside the project"]
  }
}
```

The provider receives the session transcript (without tool output), the pending action and the trusted context files (AGENTS.md).

## Unattended runs

A blocked action waits for you. To have it denied when nobody answers, set `askTimeoutMs` here, and `promptTimeoutMs` in pi-permission-system's config for its own prompt.

## Development

```bash
npm install --ignore-scripts
npm run typecheck
npm test
```

## Credits

The review policy, transcript and conversation code are adapted from [`@mzwing/pi-permission-auto-review`](https://github.com/mzwing/pi-packages/tree/master/packages/pi-permission-auto-review) (MIT, see [LICENSE](LICENSE)).
