# Guide

How to use SITREP, one task at a time.

- [Try it in two minutes](#try-it-in-two-minutes)
- [Set up the server](#set-up-the-server)
- [Add a machine](#add-a-machine)
- [See what every agent is doing](#see-what-every-agent-is-doing)
- [Answer a question, permission or plan](#answer-a-question-permission-or-plan)
- [Look into one session](#look-into-one-session)
- [Answer from your phone and get notified](#answer-from-your-phone-and-get-notified)
- [Track spend and plan limits](#track-spend-and-plan-limits)
- [Find what keeps failing](#find-what-keeps-failing)
- [Look back, compare and export](#look-back-compare-and-export)
- [Let your agents read the board](#let-your-agents-read-the-board)
- [Trace your own apps](#trace-your-own-apps)
- [Keep a screen on it](#keep-a-screen-on-it)
- [Set it up your way](#set-it-up-your-way)
- [The filter](#the-filter) and [Keys](#keys)

## Try it in two minutes

You need git and Node 24. A simulator stands in for the agents. In a clone of SITREP:

```sh
npm ci
npm run dev                                   # the server on :7487, the dashboard on http://localhost:5173
```

In a second terminal, in the same folder:

```sh
npx tsx scripts/sim.ts --sessions 12 --codex 0.5 --machines 3 --seed 7
```

Add `--chaos` to make some sessions stall, fail or go silent, so every state shows up. Simulated sessions are shown, not
answered: their message box reads "Answer in its terminal".

Reading needs no sign-in. To answer, rename, leave feedback or change settings, sign in (top right) with a name and the
server's admin secret. Under `npm run dev` there is one only if a `.env` file at the repository root sets
`SITREP_TOKEN`, and then the simulator needs the same variable in its environment. Without one there is nothing to sign
in to, and what needs a sign-in is not offered.

The dashboard is a desktop page, laid out for a window 1,440 px wide or more. A phone has
[a page of its own](#answer-from-your-phone-and-get-notified).

## Set up the server

On a machine that stays on:

```sh
curl -fsSL https://raw.githubusercontent.com/IluvatarLabs/sitrep/main/scripts/get.sh | sh -s -- --server --bind 0.0.0.0
```

It clones SITREP to `~/sitrep` and builds it, then shows its plan and applies it when you type `y`: an admin secret in
`~/.sitrep/server.env`, and the server started as a user service. Then:

1. Open `http://<server IP>:7487`.
2. Sign in (top right) with any name and the admin secret. On the server,
   `sed -n 's/^SITREP_TOKEN=//p' ~/.sitrep/server.env` prints it; Settings → About gives the same command.

The name you sign in with shows on what you answer, claim, close or leave feedback on. Everyone signs in with the same
secret, so a name proves nothing. [Deploy the server](OPERATIONS.md#deploy-the-server) covers the rest: keeping it
running after you log out, the firewall, and host names.

## Add a machine

1. Press **+** beside Machines in the sidebar, or **Add a machine** on Machines.
2. Pick the machine's OS and the harnesses it runs: Claude Code, Codex, OpenCode, Antigravity, Pi.
3. **Copy** the line and run it on that machine. It asks for the admin secret (not shown as you type), shows its plan,
   and applies it when you type `y`.
4. Do what the sheet lists under the line for the harnesses you picked, such as quitting each Claude Code session
   already open and resuming it (`claude --resume`), so it sends its usage.

"Waiting for the first report…" turns into `✓ <name> reported` when the machine reports. Run the same line again to
update the machine.

![Add a machine](tutorial/09-add-a-machine.png)

Machines lists each machine with its state (reporting, quiet, silent, or not seen since a restart), its sessions, its
versions and whether its Codex hooks run. A row opens to what the server refused from it ("N refused": reports and
telemetry exports) and the commands that fix them. **Remove** and **Remove silent** take machines off the dashboard.

![Machines](tutorial/08-machines.png)

Hermes sessions come from a sidecar container that reads Hermes's store ([hermes-reporter](../hermes-reporter/README.md)).
[Add a machine](OPERATIONS.md#add-a-machine) says what the line does, and how to pipe the secret from the server.

## See what every agent is doing

The Fleet is the home view: every live session on every machine.

- **The states.** A chip per state sits at the top; press one to show only those sessions. A state has one word, mark
  and colour everywhere: green working, amber needs you, blue idle, orange stuck, red failed
  ([what each means](HOW-IT-WORKS.md#a-session)). Headless runs and sessions nobody is attached to sit behind a chip
  that counts them (**Headless**, **Detached**), shown when the fleet has any.
- **Attention**, under the chips, holds **Needs you** (every open question, permission or plan, longest wait first,
  answerable in the row) and **Problems** (failed or stuck sessions, stuck agents, files two sessions both edit), each
  in a box that scrolls. It stays shut until you open it; its counts show either way.
- **The layouts.** Cards, List or Graph: the same sessions three ways, grouped by machine or project (**Group**) and in
  the order you pick (**Sort**). The choice is remembered in this browser. Pin a session to keep its place.

![The Fleet as Cards](tutorial/01-fleet-cards.png)

**Cards**: a card per session.

![List](tutorial/02-fleet-list.png)

**List**: one row per session. A row opens into its line of agents beside its plan; **Expand all** opens every row.

![Graph](tutorial/03-fleet-graph.png)

**Graph**: each machine or project as a hub, its sessions around it, their live agents around them. Press a machine's
hub to show only that machine. Zooming in shows the names and second lines left out for room. Once you zoom or pan, the
view stays where you left it until you press Fit.

**The sidebar** opens with four links: Fleet, History, Plans and Machines. Under Machines is every machine with live
sessions, with its projects and sessions. Press a machine to narrow the page you are on to its sessions; press it again,
or **× Show all machines**, to show them all. **Details**, at the foot, is off by default. On, it adds two lines to
each sidebar row (the model with its effort word and bars on the second, and the context bar, plan progress and agents
running on the third), and a line and a small chart to each card. Each List row gets its parts: who it delegates to,
notes, messages, shared files and tool calls, and the next step.

**Activity**, on the right, lists what happened across the fleet, newest first; on a session's page, that session's
own. The top bar's Activity button shows or hides it.

![Plans](tutorial/04-plans.png)

**Plans**: every session's plan steps on a board, a column per state (Pending, In progress, Review, Blocked, Done), each
card in its session's state colour. Review holds a step whose session waits on you. A card opens its session. Sessions
without a plan are not on the board.

## Answer a question, permission or plan

Sign in first (top right). Then:

1. Open **Attention**, or press **N need you** in the top bar, which opens the longest wait in the answer panel.
2. Answer in the Needs you row where one press does it: **Allow once** or **Deny** for a permission, an option for a
   question. **Answer**, or **Other…**, opens the answer panel with the whole ask.
3. In the panel:
   - **A permission:** Allow once, or Deny. A Deny can carry a reason where the harness takes one, and the panel says
     what a Deny does. "Always allow" changes the session's rules, so it is only in the terminal.
   - **A question:** pick an option or type your own answer. **Next** leads to Review, where **Submit answers** sends
     them.
   - **A plan:** pick how the session goes on and press **Approve plan**; or pick **No, keep planning**, say what to
     change, and press **Send feedback**.

   The box at the panel's foot sends a message instead of an answer.
4. The panel moves on to the session's next ask. Its arrows step between the sessions that need you.

You can still answer in the terminal. The first answer wins, and the panel says what became of yours. While one ask of
a session waits, its others read "Queued".

Claude Code sessions can be answered, Codex sessions in Codex's managed daemon, and OpenCode's permissions and
questions. Others read "Answer in its terminal", "Answer in the Codex app", or, for an Antigravity session, "Answer in
Antigravity" ("Answer in the app that started it" for one an app started with `agy acp`)
([How answering works](HOW-IT-WORKS.md#answering)).

**To send a message,** use the box at the foot of a session's page: type, and press Enter (Shift+Enter starts a new
line). Type `/` for the two commands it takes, `/compact` and `/clear`; `/clear` asks before it goes. Claude Code and
Codex sessions take messages and `/compact`, and Claude Code sessions `/clear` too. OpenCode sessions take none of them
from here.

## Look into one session

Press a session's name anywhere it shows: a card or row, the sidebar, Needs you, Plans or History.

![A session's page](tutorial/07-session.png)

At the top are its state and name (**Rename** gives it another); machine, model and effort, path, repo and git state;
and Resume, Fork and the session id to copy. Then its facts (cost, tokens, time, context, the last minute's trends, checks), its
plan as a checklist, and its agents, shown by the switch above them:

- **Timeline**: each loop on a line over time. **Hide done** takes the done agents off it.
- **Agents**: the tree of agents, with their files.
- **Turns**: the session's record, newest turn first.

**Checks** says how the newest known test or check command ended, by its exit code, and how many file edits came after it:
"npm test passed · 5 edits since". One whose last run failed comes first. One whose own exit code is not known, as when it was
piped, or joined by `&&` to a command that may have failed instead, reads "result unknown"; hover for every check. A Turns
line names the checks its command ran.

At the foot is the message box. An open question, permission or plan shows first, with its answer.

![A session's turns](tutorial/12-session-turns.png)

Each turn opens to its model requests and tool calls in order: when, how long, which model and how many tokens, how
each call ended. A kept prompt that reads as frustration, or as a correction after the session's first turn, is marked
so, with the words that matched. A row opens to its detail and its feedback, and a failed call links to its issue. On a
machine set to full capture a row also has its text, shown signed in ([The record](OPERATIONS.md#the-record)).

Signed in, **Add feedback** puts a tag, a score or a value, and a comment on the session, or on one row of its Turns.
History groups and filters by it. While a session needs someone, **Claim** tells everyone "Claimed by" and your name; it
restricts nothing.

## Answer from your phone and get notified

The phone page, `/phone/` on the server (`http://localhost:5173/phone/` under `npm run dev`), lists every open question, permission and
plan, longest wait first. Tap one to see it and answer it, as in the answer panel. Signed in, **Notifications** sends the
phone a notice when a session starts needing you: "Needs you", the session's name, its project and its machine. Tapping
it opens the ask.

A phone reaches the page over HTTPS:

1. Put HTTPS in front of the server, on a name the phone trusts. [From a phone](OPERATIONS.md#from-a-phone) does it with
   Tailscale.
2. On the phone, open `/phone/` at that name.
3. On an iPhone, Share → Add to Home Screen, then open SITREP from its icon. On Android, use Chrome.
4. Sign in on the page and turn **Notifications** on.

On a desktop the page works too, and its switch turns these notices on for that browser.

## Track spend and plan limits

- **Today.** At the end of the state chips are today's estimated spend and each provider's plan window nearest its
  limit. Press them for the usage panel: spend by model for today, the last 7 days or all time (ended sessions
  included), cost per minute and output tokens per second. It stays open or closed as you leave it.
- **Each machine** heads its sessions in the Fleet with its spend today, its share of the day's spend, and its plan
  windows with their resets. A window that would run out before its reset, at its average pace so far, says when instead
  ("runs out ~14:30"): a rough time, which a burst of work brings nearer.
- **Each session** shows its cost on its card or row and in its facts. **Sort** by Spend to compare them.
- **Prices**, in Settings, shows what each model costs, long-context and fast-mode lines included.

Every cost is an estimate, marked "est."; a value a harness does not report shows as "—".
[Usage and cost](HOW-IT-WORKS.md#usage-and-cost) says where each figure comes from. A browser notification can tell you
when a plan window reaches 90 % ([Set it up your way](#set-it-up-your-way)).

## Find what keeps failing

Open History, then **Issues**. The same error failing a tool call in two or more sessions is one issue, listed with its
tool, its sessions and calls, and when it was first and last seen. The open ones come first; **Show closed** adds the
closed ones, and **Show seen in one session** those seen in a single session.

![Issues](tutorial/15-issues.png)

An issue opens to its newest kept input and output, where you may read kept text, and its occurrences, each a link to
the failing call. Signed in:

- **Claim** it, so everyone sees who is on it.
- **Close as resolved**, or **Incorrectly flagged**, with a reason if you like. One closed as resolved opens again by
  itself if the error comes back.
- **Reopen** one that is closed.
- **Copy brief** copies the issue as Markdown, to hand to an agent.

## Look back, compare and export

History lists ended sessions by day. ← and → go to the day before or after, `t` to today, and the date picks any day;
set the second date for a range of days. Each session has its id to copy, its turns, tool calls and failed calls, how it
ended and your feedback. Each opens read-only, and **Delete** removes one.

![History](tutorial/11-history.png)

**Group by** turns the list into one row a group (day, week, model, harness version, project, machine, feedback or agent
type) with its sessions, their total est. cost and its share of the whole, a typical session's duration, cost, turns and
tool calls, and the share of calls that failed. Except by day and week, the costliest group comes first. Only ended
sessions count, each whole on the day it ended.

By **Model**, the total is what the model itself cost, in agents too. By **Agent type**, there is a row for the main loop
and one for each type of agent, each with what it used itself; sessions whose harness did not report an agent's usage
have a row of their own, **Main loop + unreported agents**.

![History grouped by model](tutorial/13-history-group-by-model.png)

**Compare:** tick two or more sessions and press **Compare**. They are set side by side, the first ticked as the
baseline, each other one with its difference from it.

![Compare](tutorial/14-compare.png)

**Search:** the top bar's filter narrows the list, and its plain words search each session's name, its Activity, its
agents' prompts, answers and failures and, signed in, its kept text. A match outside the name shows under it, and one in
kept text opens the session at that row. Its prefixes narrow by model, tool, end and feedback ([The filter](#the-filter)).

**Export**, signed in, downloads every session in the range and filter, with its record and feedback, as JSONL.

How long History is kept is a setting (Settings → Keep); [The record](OPERATIONS.md#the-record) says what it holds.

## Let your agents read the board

The server offers two read-only MCP tools, `fleet_status` and `session_detail`, so an agent in Claude Code or Codex can
see what the fleet is doing and look into one session. They cannot answer, message or change a session.

- **Claude Code** sessions get them with the plugin. Restart a session that was open before the install to load them.
- **Codex** needs them added once: Add a machine gives the command when Codex is picked.

[Agent tools](OPERATIONS.md#agent-tools) says what they return and who may call them.

## Trace your own apps

Any app — or coding agent with built-in OpenTelemetry, such as GitHub Copilot, Goose or Qwen Code — that sends
OpenTelemetry traces shows its model and tool calls as sessions, beside your agents.
[OpenTelemetry traces](OPERATIONS.md#opentelemetry-traces) says how to set it up.

## Keep a screen on it

Display mode fills a screen with the fleet, for a monitor left on: what needs you on top, then problems, then the working
and idle sessions, with today's spend, the plan windows and every machine's state around them.

- Turn it on with the display mode button in the top bar, which also makes the window full screen, or with `w`, which
  does not. `Esc` or **Exit** leaves it.
- It has two layouts, **Sections** and **Columns**. `l` switches between them, and each browser keeps its own.
- The arrow keys move between sessions, and Enter opens one. Display mode itself never answers.

## Set it up your way

Settings is the last icon in the top bar.

![Settings](tutorial/10-settings.png)

- **Server** (signed in to change; a change applies at once): Answering, the Activity feed, Keep a record of turns and calls,
  Require sign-in to view, how long a running model may stay silent before it reads stuck, the timers, and how long
  charts, activity and History are kept. [Settings](OPERATIONS.md#settings) says what each one does.
- **Prices**: what each model costs.
- **This browser**: the theme, animation, notifications, how often the page redraws, and the keys.
- **About**: the server's version and address; the commands to read or rotate the admin secret, restart the server,
  read its log, open a tunnel and check a machine, each with Copy; and **Download backup**.

**The theme** follows the system unless you pick Light or Dark, here or with the theme button in the top bar.

![The light theme](tutorial/05-fleet-light.png)

**Notifications** in this browser come when a session starts needing you, gets stuck or fails, and when a plan window
reaches 90 %. Browsers allow them only over HTTPS or on `localhost`, so reach the dashboard through an SSH tunnel
([Off the LAN](OPERATIONS.md#off-the-lan)); Settings shows the tunnel's command beside the switch. The tab's title and
icon count the sessions that need you, notifications or not.

`[`, `]` and `\` hide or show the sidebar, Activity and the top bar. Your name, top right, signs you out here or
everywhere.

## The filter

The filter in the top bar narrows the Fleet, Plans and History. Its plain words match a session's name, project, branch
and machine, and on History search more ([Look back](#look-back-compare-and-export)). A prefix narrows one field:

| Prefix | Narrows by | Where |
|---|---|---|
| `s:` | State | Fleet, Plans |
| `m:` | Machine | Fleet, Plans, History |
| `p:` | Project | Fleet, Plans, History |
| `h:` | Harness | Fleet, Plans, History |
| `model:` | Model | History |
| `tool:` | A tool the session called | History |
| `end:` | How the session ended | History |
| `fb:` | A feedback tag | History |

## Keys

| Key | What it does |
|---|---|
| `w` | Display mode on or off |
| `Esc` | Leave display mode |
| `l` | In display mode: the other layout |
| Arrows, `Enter` | In display mode: move between sessions, open one |
| `[` `]` `\` | Show or hide the sidebar, Activity, the top bar |
| `←` `→` | In History: the day before or after |
| `t` | In History: today |
