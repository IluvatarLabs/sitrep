<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
  <img src="docs/logo-light.svg" alt="" width="96" height="96">
</picture>

# SITREP

**See, answer and trace your coding agents and your own LLM apps, on every machine, in one live view.**

[Try it](#try-it-in-two-minutes) · [Install](#install) · [Guide](docs/TUTORIAL.md) · [How it works](docs/HOW-IT-WORKS.md) ·
[Operations](docs/OPERATIONS.md) · [Docs site](https://iluvatarlabs.github.io/sitrep/)

[![MIT license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/IluvatarLabs/sitrep/blob/main/LICENSE)
![Node 24](https://img.shields.io/badge/node-24-339933?logo=nodedotjs&logoColor=white)
![macOS and Linux](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey)

</div>

> *“Who will guard the guards themselves?”*
>
> — Juvenal, *Satires*

![SITREP](docs/demo.gif)

You run coding agents on a laptop, a workstation and a server, and LLM apps of your own. SITREP shows all of them at
once: which are working, which are waiting on you, which are stuck or have failed. It traces every turn, model request
and tool call as it happens, with its tokens and cost, gathers the failures that recur into issues, and keeps every
session to search, group, compare and export. Answer the agents that are waiting from the dashboard, without hunting
for their terminal. It sends a session only your own answers, messages and commands,
never controls a terminal, never starts, stops or restarts a session, and runs on a machine you own.

| The clearest picture of a fleet of agents there is | The fastest way to unblock an agent | The fullest trace of every agent, with no code to add |
|---|---|---|
| Every session on every machine as cards, a list or a graph, each with its plan and current step, its agents, model and effort, context fill, git state, cost, and what failed. | Every permission, question and plan that is waiting sits at the top, longest wait first; answer it there or in the terminal, and the first answer wins. | Every turn, model request and tool call of every session, with its tokens and cost, read from the harness itself while it runs and after it ends; your own apps the same way through OpenTelemetry; the same failure across sessions is one issue you can hand to an agent; sessions grouped, searched, compared side by side and exported; no transcript kept unless you turn that on for a machine. |

## Try it in two minutes

You need git and Node 24. A simulator stands in for the agents.

```sh
git clone https://github.com/IluvatarLabs/sitrep ~/sitrep && cd ~/sitrep
npm ci
npm run dev        # the server on :7487, the dashboard on http://localhost:5173
```

In a second terminal:

```sh
cd ~/sitrep
npx tsx scripts/sim.ts --sessions 8 --codex 0.4 --machines 3 --chaos
```

This trial server has no admin secret, so there is nothing to sign in to: everything can be read, and what needs a
sign-in (answering, feedback, claims, closing an issue, the export) is not offered.
[The guide](docs/TUTORIAL.md#try-it-in-two-minutes) says how to give it one.

## Install

> [!WARNING]
> SITREP is built for one person on a trusted LAN. It speaks plain HTTP: anyone who can reach port 7487 can read every
> session, and answering needs a sign-in with the admin secret.
> [Security](docs/OPERATIONS.md#security-one-owner-one-secret) says how to narrow that.

### The server

On a machine that stays on:

```sh
curl -fsSL https://raw.githubusercontent.com/IluvatarLabs/sitrep/main/scripts/get.sh | sh -s -- --server --bind 0.0.0.0
```

It checks for git and Node, clones SITREP to `~/sitrep` and builds it, shows the installer's plan (every file it writes
and every command it runs), and applies it when you type `y`. The installer writes an admin secret to
`~/.sitrep/server.env` and starts the server as a user service. Open `http://<server IP>:7487`. Use the IP address: a
host name has to be listed in `SITREP_ALLOWED_HOSTS` first ([Deploy the server](docs/OPERATIONS.md#deploy-the-server),
step 6).

### Add a machine

On each machine that runs sessions:

```sh
curl -fsSL https://raw.githubusercontent.com/IluvatarLabs/sitrep/main/scripts/get.sh | sh -s -- --claude --codex --url http://<server IP>:7487
```

Name the harnesses the machine has: `--claude`, `--codex`, `--opencode`, `--antigravity`, `--pi`. The line asks for the admin secret
(not shown as you type; Settings → About shows how to read it), shows its plan, and applies it on `y`. In the dashboard,
Machines → Add a machine gives this line with your server's address filled in.
[Add a machine](docs/OPERATIONS.md#add-a-machine) has the form that pipes the secret from the server.

Run the same line again to update. `cd ~/sitrep && npx tsx scripts/doctor.ts` checks a machine and prints the fix for
anything wrong. The line with `--uninstall` before the harnesses (`… | sh -s -- --uninstall --claude --codex`) removes
them, after the same plan and `y` ([Uninstall](docs/OPERATIONS.md#uninstall)). Your own hooks are never touched.

## What it looks like

| | |
|---|---|
| ![Graph](docs/tutorial/03-fleet-graph.png) | ![A session's turns](docs/tutorial/12-session-turns.png) |
| ![Issues](docs/tutorial/15-issues.png) | ![Compare](docs/tutorial/14-compare.png) |
| ![Plans](docs/tutorial/04-plans.png) | ![The light theme](docs/tutorial/05-fleet-light.png) |

## What it does

- **One board for every machine:** cards, a list or a graph, grouped by machine or project, filtered by state, machine,
  project or harness. [See what every agent is doing](docs/TUTORIAL.md#see-what-every-agent-is-doing)
- **Needs you, and Problems:** what is waiting on you, and what is stuck, failed or colliding on a file.
  [What a state means](docs/HOW-IT-WORKS.md#a-session)
- **Answering:** permissions, questions and plans, plus a message, `/compact` or `/clear`.
  [How answering works](docs/HOW-IT-WORKS.md#answering)
- **From your phone:** a notification when a session starts needing you; tap it to see the question, permission or plan
  and answer it. The phone page installs on the home screen and is reached over your own private network with HTTPS.
  [From a phone](docs/OPERATIONS.md#from-a-phone)
- **Tracing:** every session's turns, model requests and tool calls as they happen and after they end: when, how long,
  which model, how many tokens, how each call went. No text is kept unless you turn full capture on for a machine.
  [The record](docs/OPERATIONS.md#the-record)
- **Your own LLM apps, through OpenTelemetry:** point any app's standard OpenTelemetry exporter at the server, and its
  model and tool calls become sessions like your agents': traced, priced, and in Issues, History, Compare and Export.
  [OpenTelemetry traces](docs/OPERATIONS.md#opentelemetry-traces)
- **Cost and limits:** estimated spend by session, model and machine, each Codex request at the tier it ran in (fast,
  flex or ultrafast), and each provider's plan window before it runs out.
  [Usage and cost](docs/HOW-IT-WORKS.md#usage-and-cost)
- **History:** ended sessions by day or a range of days, with model, duration, cost and how they ended; grouped by
  model, harness version, project, machine or your own feedback; two or more side by side; searched; exported as JSONL.
  [Look back, compare and export](docs/TUTORIAL.md#look-back-compare-and-export)
- **Issues and feedback:** the same failure across sessions is one issue, which you can claim, close with a reason,
  and hand to an agent as a brief; one closed as resolved reopens by itself if it comes back. Your own feedback goes on a session or on
  one call. [Find what keeps failing](docs/TUTORIAL.md#find-what-keeps-failing)
- **A wall view** for a screen left on, and browser notifications when a session needs you, is stuck or fails, or a plan
  window reaches 90 %. [Keep a screen on it](docs/TUTORIAL.md#keep-a-screen-on-it)
- **Tools for your agents:** two read-only MCP tools, `fleet_status` and `session_detail`, so an agent in Claude Code or
  Codex reads the board. [Agent tools](docs/OPERATIONS.md#agent-tools)
- **Claude Code, Codex, OpenCode, Antigravity CLI, Hermes Agent and Pi.** OpenCode sessions are answered for their
  permissions and questions; Antigravity sessions (`agy` in a terminal, `agy -p`, and `agy acp` as an app starts it), Hermes
  and Pi sessions are shown, not answered. A value a harness does not report shows as "—", never as a
  guess, and every cost is marked "est.". [The pieces](docs/HOW-IT-WORKS.md#the-pieces)

## What you need

- macOS or Linux, with git. On Windows, run SITREP inside WSL ([Operations, WSL](docs/OPERATIONS.md#wsl)); native
  Windows is not supported yet.
- Node 24 on the server; Node 22.15 or later on every other machine (`npm ci` warns there that the repository asks for
  24, and installs anyway).
- Claude Code 2.1.287 or later.
- Codex 0.162 or later. Answering Codex sessions also needs Codex's managed daemon on that machine.
- OpenCode 2.4.1 or later (sessions of its background service).
- Antigravity CLI 1.5.24 or later, on macOS (with `lsof`) or Linux, with `ps`; any other system is refused (the Antigravity
  app and IDE are not read).
- Pi 1.6.1 or later.
- Docker, for Hermes: its reporter is a sidecar container.
- A desktop browser for the dashboard, which is laid out for a window 1,440 px wide or more. A phone has a page of its
  own, which needs HTTPS ([From a phone](docs/OPERATIONS.md#from-a-phone)).

## Docs

- [Docs site](https://iluvatarlabs.github.io/sitrep/): these documents as a website.
- [Guide](docs/TUTORIAL.md): how to use each feature, one task at a time.
- [How it works](docs/HOW-IT-WORKS.md): the pieces, what a session's state means, answering, cost, what is stored.
- [Operations](docs/OPERATIONS.md): deploying, the phone, agent tools, settings, security, backup, upgrades,
  troubleshooting.
- [Hermes](hermes-reporter/README.md): the sidecar.
- [Pi](docs/OPERATIONS.md#pi): the extension.

## License

[MIT](https://github.com/IluvatarLabs/sitrep/blob/main/LICENSE). Third-party material keeps its own license:
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), and [frontend/THIRD_PARTY_NOTICES.md](frontend/THIRD_PARTY_NOTICES.md)
for the logos.
