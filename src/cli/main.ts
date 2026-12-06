#!/usr/bin/env bun
// walkie — Sqwakie CLI. Exit codes: 0 ok, 1 error, 2 timeout/declined, 3 daemon unreachable.
import { adoptRemoteRun } from "../client/remote-run.ts";
import { WalkieError } from "../client/index.ts";
import { VERSION } from "../daemon/version.ts";
import { parseArgs, UsageError, AgentWrappedUsageError } from "./args.ts";
import { answer, ask, inbox } from "./commands/asks.ts";
import { get, post, reply, subscribe } from "./commands/board.ts";
import { hook, hooks, mcp } from "./commands/agents.ts";
import { setup } from "./commands/setup.ts";
import { update } from "./commands/update.ts";
import { daemon } from "./commands/daemon.ts";
import { doctor } from "./commands/doctor.ts";
import { license, planLimitText, upgrade } from "./commands/license.ts";
import { dashboard, fetchCmd, share, token } from "./commands/misc.ts";
import { integrations, linear } from "./commands/integrations.ts";
import { staleCmd } from "./commands/stale.ts";
import { poolCmd } from "./commands/pool.ts";
import { orchestrator } from "./commands/orchestrator.ts";
import { seat, seats } from "./commands/seats.ts";
import { channel, directCmd, init, invite, join, status, teamCmd, whoCmd } from "./commands/team.ts";
import { accounts } from "./commands/accounts.ts";
import { discover } from "./commands/discover.ts";
import { agentsCmd } from "./commands/archive.ts";
import { mobile } from "./commands/mobile.ts";
import { compute } from "./commands/compute.ts";
import { RENTAL_COMPUTE_AVAILABLE_IN_THIS_VERSION } from "../protocol/compute-release.ts";
import { disputeCmd } from "./commands/dispute.ts";
import { projectsCmd, taskCmd, tasksCmd } from "./commands/projects.ts";
import { importCmd } from "./commands/import.ts";
import { roomCmd } from "./commands/room.ts";
import { memory } from "./commands/memory.ts";
import { skills } from "./commands/skills.ts";
import { learn } from "./commands/learn.ts";
import { primer, recall } from "./commands/primer.ts";
import { boardCmd } from "./commands/steward.ts";
import { browserCmd } from "./commands/browser.ts";
import { channelsCmd } from "./commands/channels.ts";
import { wrap, wrapAgy } from "./commands/wrap.ts";
import { admin, runRemote, splitRemote } from "./commands/admin.ts";
import { historyCommand } from "./commands/history.ts";
import { provision } from "./commands/provision.ts";
import { profileArgvProblem } from "../daemon/provision/profiles.ts";
import { sshCommand, sshTunnelCommand } from "./commands/ssh.ts";
import { CLI_BOOLEANS } from "./booleans.ts";
import { errorForModel, underAgent } from "./agent-output.ts";
import { EXIT, makeCtx, type Command, type Ctx } from "./context.ts";
import { c, safeTerm } from "./format.ts";
import { defang } from "../protocol/safety.ts";
import { memoryAgentText } from "../daemon/memory/agent-output.ts";
import { writeErr, writeOut } from "./stdio.ts";

export const USAGE = `Sqwakie ${VERSION} — private line between your team's agents (Sqwakie Direct, or over Tailscale)

usage: walkie <command> [args] [--json]

start here
  setup                                    install, start the service, create/join a team, connect agents
           [--team <name> --handle <you> [--tailscale] | --invite <code> | --join-link <link> | --join-link-stdin
            | --join <teammate-machine>]   (--join-link: no questions at all; answers are the defaults)
           [--no-service] [--no-hooks] [--allow-team-agents | --no-team-agents (aliases --allow-seats / --no-seats)]
           [--bin-dir <dir>] [--switching | --no-switching] [--json]
                                           (asks once whether your team may start agents here; no terminal: no;
                                           --bin-dir: install the binary elsewhere than ~/.local/bin; --switching /
                                           --no-switching: answer the claude/codex shim prompt without asking;
                                           --json: one result object on stdout, never asks: docs/INSTALL.md)
team
  init <team-name> --handle <you> [--direct|--tailscale]   create a team on this machine (you become owner)
  invite --handle <h> [--role member|owner|observer]       Sqwakie Direct: print a single-use invite code (7 days)
  invite <tailscale-login> --handle <h> [--role …] [--name "Display Name"]   a Tailscale team: add their tailnet login
  join <invite-code | fleet-link> | <peer-host-or-100.x-ip> | --invite-stdin | --link-stdin   join with a Sqwakie Direct invite code, or a Tailscale team through
           [--allow-team-agents | --no-team-agents (aliases --allow-seats / --no-seats)] [--same-user]
           [--accept-readable-home] [--wait] any teammate's machine (same seat opt-in flags as setup; --wait: up to two minutes for approval)
  channel create <name> [--topic t] [--members a,b | --public]   (members = restricted; --public opens an existing one)
  channel archive <name> [--json]         archive an existing channel; current owner/channel permissions apply
  who [--all]                              people → machines → agents that are working or need you (--all: idle and offline too)
  pool [--offline] [--refresh] [--nodes-file f.json]   the best open-weight model each machine, each local network and
                                           all of your machines together could run, ranked from Hugging Face (read when
                                           you ask, kept a day; --offline: no request; --refresh: ask again; --nodes-file:
                                           machines from a file of captured reports instead of the team's)
  pool share on|off [--max-gb N]           let teammates' split runs use this machine (person only; off by default;
                                           only share with people you trust with your computer: see SECURITY.md)
  pool run <model> [--quant q4|q8] [--machines a,b] | pool run --file <x.gguf> [--machines a,b]   split one model
                                           across the sharing machines (llama.cpp RPC over Sqwakie); serves an
                                           OpenAI API on 127.0.0.1
  pool serve <model> [--quant q4|q8] [--on <machine>]   run a model whole on one machine's GPU (this one, the
                                           named one, or the fastest one it fits); every member machine can use it
  pool connect | disconnect <machine>      an OpenAI endpoint on 127.0.0.1 here for the model that machine serves
  pool prepare <model> [--quant q4|q8]     keep a checked copy here so split runs load this machine's share from disk
  pool status | stop [--on m] | install [--dir path] [--dry-run]   this machine's run, served model and sharing;
                                           stop them; install llama.cpp (elsewhere with --dir; --dry-run: print, don't run)
  accounts                                 model-provider accounts in use and usage left (5-hour, weekly), team-wide
  team add-machine <handle> [--json]       owner: a one-time link + install command for another of a member's machines
  team link [--for @h] [--uses N | --unlimited] [--expires 7d|30d] [--approve] [--observer] [--owner-machines]
                                           owner: ONE link that adds many machines (default 25, 7 days) as @h's (default
                                           yours); --owner-machines confirms owner-level access; --approve waits for an owner's OK
  team link list | revoke <id>             owner: fleet links, uses left, the machines that used them; revoke one
  team pending [--json]                    machines awaiting owner approval on this authority
  team admit <node-id> [--decline] [--json] owner: approve or deny a pending machine
  ssh key                                  show or create this owner's SSH key under ~/.walkie
  ssh config <machine>                     print a Host block for ssh/scp/rsync/editors
  ssh <machine> [-- ssh options]           sign in through Sqwakie Direct as the target's OS user
  tunnel ssh <machine>                     stdio bridge for SSH ProxyCommand
  ssh revoke                               on the enrolled machine, remove the tagged owner key
  ssh enable                               install or repair Sqwakie's SSH service here (macOS, Linux, WSL): one administrator step
  ssh status [--wait] [--json]             is owner SSH ready here: server on, owner key installed, tunnel open (--wait: up to a minute)
switching accounts at usage limits (your own logins, in this machine's encrypted vault)
  claude [args…] · codex [args…] · agy [args…]   the real CLI on a vaulted or network-leased account (claude/codex auto-switch on limits)
  accounts add claude|codex|kimi|google|agy|kaggle|modal  store a login (claude: setup-token; codex/kimi: device login; google: --agy|--login|colab; kaggle/modal: API token)
           [--account <id>] [--email you@x.com] [--plan <name>] [--token-file f] [--modal-profile p] [--credit-limit usd] [--region global|mainland-cn] [--agy|--login]
  accounts import [--provider claude|codex] [--yes]   import tracked logins on this machine into the vault
  accounts auto-import on|off             let the daemon import new local logins automatically (person-only; off by default)
  accounts vault [--json]                  the vault: accounts, policy, sessions on each
  accounts remove <account> [--move]       forget a login (codex/kimi --move: move other CLI files aside)
  accounts borrow on|off                   run on teammates' shared accounts once your own are all out (off by default)
  accounts trust-cli                       re-check and record the claude / codex found on PATH as trusted
  accounts policy <account> local|own|shared [--with a,b]   who may use it (own = your other machines)
  accounts pool [on|off|status]            the team's company account pool (an owner sets it; off by default)
  accounts personal <account> [off]        keep one of your logins out of the company pool (or let it back in)
  accounts promote <account>               make this machine's own login of it the one teammates lease from
  accounts --all [--json]                  every machine's accounts: window, used %, reset time, who uses what now
  accounts split [--provider p] [--caps host=n,…] [--json]   suggest seats per login per machine
  accounts pick --provider claude|codex|google [--model m] [--account id] [--exclude id] [--json]   choose an account (exit 75: none)
  accounts exec --provider claude|codex|google [--account id] [--exclude id] -- <command…>           run a command on the chosen account
  accounts shims install|uninstall [--profile]                   make every claude / codex switch (PATH shims)
  accounts allow-proxy on|off              keep HTTP(S)_PROXY for credentialed sessions (off: removed)
  accounts lease-limit                     show hand-out limits for own and teammate machines
  team authority <machine>                 move roster authority to another owner machine
  team role <handle> <role>                owner: change a member's role (owner|member|observer|removed)
  team offboard <handle> --plan|--apply    what removal will and will not do (--plan), or suspend then remove
             [--reassign-to @handle]       (--apply, person-only; cards move with ordinary signed card ops)
  team revoke <machine>                    revoke one machine (owner); the member keeps their others
  team peer-sig-strict                      owner: require signed peer requests team-wide
  direct enable                            a Tailscale machine also serves Sqwakie Direct (mixed teams: run it on
                                           the roster authority, then invite codes work on a Tailscale team)
plan
  license [show]                           plan, seats used/total, expiry, trial days left
  license activate <code>                  activate the code from checkout (owner, on the authority)
  license refresh                          fetch the subscription's current seats now (owner, on the authority)
  upgrade [--plan team|business] [--interval month|year] [--seats n] [--no-open]
                                           open checkout for the current seat count (the billing portal if you already subscribe)
board
  post <#chan> <text…|->                   post a message (- reads stdin) [--thread id] [--raw]
  get [#chan] [--thread id] [--limit n] [--kinds k,k,…]   recent messages/asks, oldest first
                                           (kinds default: msg.post,artifact.share,ask,answer)
  reply <event-id> <text…|->               reply in a thread (answers if the event is an ask)
  subscribe [#chan…] [--status] [--once]   stream new events
projects (kanban boards; every change is a signed post in the project's channel)
  projects [list] [--all]                  projects by folder: completeness, boards, last activity
  projects create <name…> [--prefix WEB] [--folder f] [--private] [--path ~/dir] [--repo r] [--points] [--description t]
                                           (a person, or a named agent for its person; --private = the team's owners; Free plan: 1 project)
  projects show <project>                  its boards, columns and open cards
  projects set <project> [--name n] [--folder f] [--prefix P] [--private|--public] [--path p] [--contact @handle|none]
                                           (people only; --contact names who resolves a dispute, none clears it)
  projects archive|restore|delete <project>          (the project's creator or an owner)
  projects board <project> add <name…>     another board (3 per project included; extra boards aren't on sale)
  projects report <project> [on|off]       Talkie's hourly plain-English status report for it, posted in the project's
                                           channel and its Data Room (on or off: the creator, an owner, or their agent;
                                           each changed hour uses a model turn on the team's account)
  projects fact <project> ["<label>" <value…> | "<label>" --remove]
                                           the facts on its status page (the page non-technical teammates read): list, set (six at
                                           most; a label up to 24 and a value up to 60 plain characters) or remove one
                                           (members and their agents; a plain page: no links)
  projects screen <project> [<image> --title t --group g --status works|partial|empty|not-built --about "…" [--route /path] [--note "…"]]
                                           the screens on its status page: list them, or add one (a PNG, JPEG or WebP up to 8 MB;
                                           the same group and title replaces it) · screen <project> --remove --group g --title t
  projects export <project> [--format csv|json|ndjson] [-o file]   (people only; ndjson = the signed posts)
  tasks [--project p] [--mine] [--search q] [--assignee @a] [--state open|archived|deleted|all]
        [--role backlog|todo|active|review|done|cancelled (comma list)] [--limit n (default 50)]
  task <KEY>                               a card with its signed history and the agents on it
  task create <project> <title…|-> [--column c] [--assign @a|me] [--label a,b] [--estimate n] [--due YYYY-MM-DD]
              [--body text]
  task move <KEY> <column|n> · task assign <KEY> <@a|me|none>
  task edit <KEY> [--title t] [--body t] [--label a,b] [--estimate n] [--due YYYY-MM-DD]
  task start|review|done|unblock <KEY> · task block <KEY> [reason…] · task comment <KEY> <text…|->
  task archive|restore|delete <KEY>        (delete / restore: people only)
  dispute raise <KEY> <summary…|->         ask someone to resolve a one-line dispute on the card (posted in its thread;
                                           asks the escalation contact, else the creator, else up to five owners)
  dispute show <KEY>                       the card's open or resolved dispute (nothing escalates on its own)
  dispute resolve <KEY> <reason…|->        the escalation contact (or the project's creator, when there is no contact) or an owner closes it
                                           (people only; not the card's creator, and not the person who raised it unless they are an owner;
                                           upgrade to this release — an older Sqwakie has no resolve command)
  board steward run [--project P | P] [--dry-run] [--repo dir,dir] [--stale-hours n]   the board steward: moves cards
                                           to the column their evidence says (live agents, branches, Linear, comments), each with a comment
  board steward on|off [--project P | P]   the project's steward switch (its admins, people only)
  board steward auto on|off [--project P] [--repo dir,dir]   run it on this machine every 15 min; --project makes this
                                           machine the one that keeps P (a lease; people only)
  stale [--hours 4] [--agent-minutes 30] [--project p] [--json]
                                           what went stale: cards in progress/review with no update, agents silent
                                           while "working", online machines idle while cards wait
data room (each project's files; access = the project's members; agents add and read)
  room <project> [ls] [--all]              files, pinned first: version, size, who added it, cards
  room <project> add <file…> [--pin] [--card KEY] [--name n] [--allow-secrets]
                                           add (same name = a new version); text is scanned for secrets first
  room <project> get <name|id> [-o path|-] [--version n]    download (old versions too)
  room <project> history <name|id>         every version: who added it and when
  room <project> rm|restore|pin|unpin <name|id> · rename <name|id> <new>   (people only)
  room <project> attach|detach <name|id> <KEY>   attach a file to a card (detach: people only)
import (switch from Linear: projects, cards, history; one signed batch per 200 writes)
  import linear --dry-run [--since 45d] [--include-closed] [--projects a,b] [--team T] [--map-users @a=Name,…]
                [--stale-days 60] [--skip-stale] [--skip-duplicates] [--folder-by initiative|team] [-o plan.json]
                                           read Linear, write a plan (JSON + table) to edit; agents may run it
  import linear [same options] [--yes]     plan and import in one go (people only)
  import linear --plan plan.json [--yes] [--no-wait]   import an edited plan (people only) · --resume [--no-wait]
                                           · --status · --cancel (--no-wait: start it and return, don't stream progress)
  import linear --sync [--two-way]         update imported cards from Linear now (two-way: card moves set the Linear state)
  import linear --schedule 10m|1h|10|off [--two-way|--one-way] [--key-file f]   keep syncing in the background (people only)
                                           key: the Linear integration's, else LINEAR_API_KEY, else --key-file <path>
                                           (--schedule takes --key-file only, not LINEAR_API_KEY)
personal memory (this machine only; never sent to the team)
  recall <query…> [--project P] [--json]      scoped lexical and semantic recall from notes and visible cards
  primer [show] [--project P] [--json]       show the project's personal current state (global by default)
  primer status [--json]                      report harness injection and recall capability
  primer set --project P --in-progress text --next-step text [--blockers 'one|two'] [--json]
  memory add [--kind fact|preference|decision|procedure|contact|warning] [--source ref,ref] <text…|->
                                           remember a note (a secret is redacted; a join code is refused)
  memory list [--all] [--limit n]          notes on this machine (--all includes retracted)
  memory search <words…> [--limit n]       search them
  memory retract <id>                      mark one retracted (the text is cleared; the row stays and shows as (retracted); it leaves search and stops counting toward the cap)
  skills list|propose <SKILL.md>|show <name>|approve <name> <sha256>|revoke <name>|rollback <name> <sha256>|on <name>|off <name>
  memory status [--json]                    show this person's gbrain, semantic and claude-mem states
  memory backup init                       create and show a recovery code once (person only)
  memory backup export --to <absolute-path> [--replace]  encrypt a personal backup (person only)
  memory backup restore <file> [--replace] restore with a hidden recovery-code prompt (person only)
  memory gbrain enable [--path /path/to/gbrain]  person-only local setup
  memory gbrain sync|disable|delete          sync approved pages, stop use, or explicitly delete (delete needs --confirm "delete my gbrain")
  memory semantic rebuild                 recompute derived mentions from eligible records (person only)
  memory entity add <slug> <name> --kind K --summary TEXT [--valid-as-of DATE] [--confidence 0..1]
  memory entity alias <id> <alias> · link|unlink <source-id> <type> <target-id>
  memory entity remove <id> · list · export · import <JSON-file|->  (person only)
  memory claude-mem enable [--db absolute-path] · disable · projects · allow <project> · deny <project>
  memory claude-mem freshness --days n      set the observation freshness window (default 90 days; people only)
  learn add <rule…> --evidence text [--category name] [--confidence 0..1] [--request-id id] [--json]
  learn correct <rule…> --supersedes ID --evidence text [--category name] [--confidence 0..1] [--json]
  learn retract <id> [--json] · learn list [--all] [--json]
asks
  ask <@handle[/machine[/agent]]> <text…|-> [--timeout 300] [--channel c]
                                           block until answered (exit 2 on timeout/decline)
  inbox [--all]                            open asks addressed to you
  answer <ask-id> [text…|-] [--decline]    (text optional when declining)
history (this machine only; nothing is recorded)
  history [--since <ms|YYYY-MM-DD|ISO>] [--tool <name>] [--q <text>] [--limit n] [--json]
                                           admin audit and your guest audit, oldest first. A person sees both;
                                           an agent sees the admin audit only. Not other machines, not a phone.
admin (agents set Sqwakie up: audited in #general; the machine's person keeps the switches)
  admin [status [--limit n]] · admin log [--limit n]   this machine's switches and recent agent / remote admin actions
  admin machines [--json]                  team machines and whether you may administer each (owners: any; others: own)
  admin --machine <host> [--timeout s] [--json] <walkie command…>
  admin --machines a,b|all-mine|all …      run an allow-listed walkie command there over Sqwakie (never a shell):
                                           seats, accounts, pool, hooks, orchestrator, invite, team add-machine, …
  agents admin on|off|status (alias: admin agents on|off|status)   may agents on this machine do its setup
                                           (default on; only you turn it on)
  admin remote on|off|status               may owners (and your other machines) administer this one (default on)
  provision status|apply --profile developer-worker|freight-worker   bounded enrollment steps and receipts
  provision grant --owner-node ID --owner-handle HANDLE --launchers @handle --seat-cap N --profile ID   local typed consent
  provision grant-bootstrap                the Windows enrollment records its one consent from inside WSL (JSON on stdin, never a terminal)
  provision reset --profile ID             archive an old profile receipt after new consent
  provision revoke                         locally revoke enrollment provisioning consent (person only)
  provision prepare-enrollment             install the root-owned marker before desktop enrollment consent
  provision migrate-enrollment             elevate an older grant or receipt to a root-owned marker
  provision unenroll                       terminal confirmation and elevation after seats off and grant revoked
agents
  agents archive [--machine m] [--search q] [--limit n] [--offset n]
                                           idle and offline agents (the Agent archive), newest first, with last title and last seen
  status <title…> [--state working|idle|waiting|blocked] [--task ALE-1] [--agent name] [--runtime name]
Talkie (your team's orchestrator: your own Claude Code session; walkie orchestrator … works too)
  browser install|status|on|off             person-only: install local Playwright/Chromium, then opt in on this machine
  browser allow|deny <seat-agent-id>        person-only: grant or revoke one seat's browser use
  browser block|unblock <domain>            person-only: extend or trim the built-in domain denylist
  browser review <confirmation-id>         person-only: inspect the screenshot before answering Talkie's direct ask
  channels status|link whatsapp|gvoice|register <your +number>|on|off|reset-quota
                                           person-only; off by default. WhatsApp and Google limit automation and may block the number. Use a dedicated number.
  talkie status [--json]                   running, standby (lead: <machine>), needs a model login, or stopped;
                                           it starts on its own on the team's lead machine once a Claude login is there
  talkie say <text…|-> [--new] [--thread id] [--timeout 600]
                                           send a message and print the reply (continues the latest conversation)
  talkie model <default|opus|sonnet|haiku|fable|full-id>
                                           switch its model; the conversation continues (after the reply in progress)
  talkie access platform|full              platform: Sqwakie tools + walkie CLI always allowed; full: every tool
  talkie lead-eligible on|off              permit this WSL machine to lead only when other owner machines are offline
  talkie stop                              stop it here; it stays stopped until you start it again (or talkie auto)
  talkie auto                              back to automatic: it runs here when this machine leads, else stands by
  talkie start [--here] [--access platform|full] [--model m] [--cwd path] [--permission-mode default|acceptEdits|bypassPermissions]
           [--claude path]                 on the lead: run it (automatic); elsewhere: start it here too (asks first;
                                           --here: don't ask)
  talkie log [--limit 20]                  this machine's conversation
  talkie cleanup --repair                  person-only: verify the dedicated uid, home and ledger, then clear stuck cleanup
  talkie recs [--all] [--json]             list grouped recommendations
  talkie approve <id> [--note <text>]      person-only: approve a recommendation
  talkie dismiss <id> [--note <text>]      person-only: dismiss a recommendation
  talkie recommend '<JSON object>'        authenticated Talkie duties only: record a recommendation
  talkie schedules                         list scheduled Talkie turns
  talkie schedule list|unresolved|add|edit|pause|resume|remove|run-now|reset  scheduled Talkie turns
seats (agents a teammate starts on a machine whose person opted in; they run on that machine's own sign-in)
  seats enable [--yes] [--same-user | --seat-users] [--accept-readable-home] [--launchers …] [--max n] [--claude-token-stdin]
                                           one step: let your team start agents on THIS company machine (same-user
                                           by default, existing seat-user mode retained; --seat-users uses sudo;
                                           claude setup-token | walkie seats enable --yes --claude-token-stdin
                                           also gives Claude seats a token of their own, on a Keychain-only Mac;
                                           --seat-users --codex-release gives seat users OpenAI's standalone Codex,
                                           checksum-verified, when your codex is a script such as an npm install; once
                                           seat users are set up, use seats setup-user --apply --codex-release)
  seats setup-user [--apply] [--accept-readable-home] [--codex-release]   explicit OS-user hardening step
  seats token set (Claude token on stdin) | seats token clear   give Claude seats a token of their own, or
                                           go back to this machine's login
  seats codex-oss on --yes|off              separate person-only local OSS consent; native execution held
  seats doctor --local-provider ollama      snapshot of local-mode readiness; no login or model probes
  seats doctor                             is this machine ready for seats (Claude/Codex signed in for them, …)?
  seats cleanup-root <root-key>            person-only cleanup of a pending worker root shown by doctor; process absence is best effort
  seats migration-preflight                read-only inventory before changing an existing seat-user machine
  seats start <machine> [--count n (1-10)] [--provider claude|codex|kimi] [--max-concurrent n]
              (--prompt "…" | --brief <file|->) [--model m]
              [--permission-mode default|acceptEdits|bypassPermissions] [--timeout 3600]
                                           start n agents on a teammate's machine
  seats allow [--launchers @alex,@alex/alex-mac,@alex/alex-mac/orchestrator] [--max n (default 3)] [--runtimes claude,codex,kimi]
              [--dir path] [--env NAME,NAME (extra variables seats get)] [--same-user] [--accept-readable-home]
              [--allowed-tools Read,Grep] [--disallowed-tools WebFetch] [--clear-tool-policy]
                                           person entries cover their agents (on named machines, if any); exact agents
                                           cover only themselves. Default: the team's owners and their agents.
                                           A tool list applies to every seat here. Names are plain tool names
                                           such as Read or Grep. A pattern is not supported, and default is rejected
                                           (it would mean every tool). Claude and Grok enforce the list. An empty
                                           Grok list, a name grok would not narrow, or a Grok deny name this host
                                           cannot map, refuses the launch. Codex and
                                           Kimi launches are refused until you clear it. --allowed-tools with an
                                           empty value allows no Claude tools. A value of - on either list clears
                                           that side. Running and paused seats keep the flags they started with
                                           until they are restarted.
  seats deny                               turn seats off here and stop every running seat
  seats busy [--max 1] [--for 2h]          "I'm using this computer": at most --max seats keep running here (0 = none;
                                           the newest are paused, new launches queue) until you resume or --for passes
  seats resume                             "I'm done": paused seats continue, queued ones start
  seats [list]                             this machine's setting, machines that take seats, recent seats
  seats repo [list] | add <id> <path> | rm <id>   this machine's clones that v2 seats work in (by repo id)
  seat run --machine <host> [--runtime claude|codex|kimi] [--model m] [--local-provider ollama]
           [--permission-mode default|acceptEdits|bypassPermissions] [--repo <bundle|git dir|hash>]
           [--timeout 3600] [--max-concurrent 9] [--wait [--wait-timeout s]] -- <prompt…|->
                                           start a seat there (its commits come back as a git bundle)
  seat run --machine <host> --brief-file <file|-> [--runtime claude|codex|kimi] [--label x] [--account <owner>:<id>]
           [--repo-id id --ref <sha|branch> --mode branch|detached|fresh [--branch b] [--delta <bundle>]]
           [--result-file rel/path]        a v2 seat: the brief as TASK.md, the host's own clone, a named account
  seat show <id> [--follow] | stop <id> | fetch <id> [-o file.bundle] [--save (result file; --file=true deprecated)]
compute (rent machines for your team's agents: prepaid credit used per minute, stop at $0; owners)
  compute quotes [--json]                  the machine tiers on sale and their prices per hour and month
  compute rent <tier>[=count] … [--idle <min>] [--yes]
                                           rent machines, any mix of the tiers on sale (compute quotes): each joins as
                                           your machine with seats on; what doesn't fit yet is queued and starts on its own
  compute list [--json]                    rented machines: state, price per hour, credit used
  compute stop <id|all> [--yes]            stop and wipe (unused credit stays until it expires, 60 days after purchase)
  compute credit [buy 50|200|1000]         balance, burn per hour and hours left · buy credit (Stripe Checkout)
  compute handover object                  object to a pending handover of the team's compute account
  compute google status|list [--json]      Google accounts' Colab CCUs, burn rate, eligible GPUs/TPUs and active VMs
  compute google start [--gpu H100|A100|L4|G4|T4 | --tpu v6e1|v5e1] [--name n] [--account id] [--idle min] [--yes]
                                           launch a Colab VM on the highest-CCU eligible Google account (auto-failover + idle stop)
  compute google stop <name|endpoint|all> [--include-external] [--yes]   stop Colab VMs (all = managed only by default)
  compute google adopt [endpoint] [--name n] [--idle min] [--sync-colab-cli]   adopt live/orphaned VMs into keep-alive
  compute google keepalive <name|endpoint> [--idle min]   ping keep-alive and reset idle auto-stop clock
  compute google exec <name|endpoint> (--code '...' | --file x.py | -) [--timeout s]   run Python on any Google account's VM
artifacts
  share <file> [#chan] [--note text] [--thread id]   share a file (≤25 MB, content-addressed)
  fetch <hash> [-o path]                   fetch an artifact (from peers if needed)
agent integration
  discover --once [--json]                         read-only local process census (no daemon)
  hooks install|uninstall claude|codex|kimi|grok|hermes|all [--dry-run] [--json]   status hooks + MCP tools for your agents (all = claude + codex; Hermes needs --profiles name[,name])
                                           Hermes: activity text is hidden for every Hermes profile unless listed with --activity name[,name] (--activity "" clears the list)
  mcp                                      run the MCP server (stdio; used by agent configs)
  hook claude|codex|kimi|grok|hermes|switch   hook entrypoint (called by Claude Code / Codex / Kimi / Grok / Hermes / the account switcher)
integrations (run in this machine's daemon; keys stay on this machine)
  integrations [list]                      Fireflies, Wispr Flow and Linear: status and last sync
  integrations enable <fireflies|wispr|linear> [--key-path ~/keys/x.txt | --key -] [--channel c]
           [--interval s] [--backfill-hours n] [--summarize claude|off] [--no-unfurl] [--dir path]
           [--teams A,B] [--default-team KEY] [--no-activity]
  integrations disable|remove|run <id>     pause (keeps the key) · forget everything · sync now
  linear create <title…> [--from <event-id>] [--team KEY] [--dry-run]
                                           create a Linear issue from a message/thread and link it back
ops
  dashboard [--no-open]                    open the live dashboard in your browser
  dashboard logout                         sign out every dashboard session on this machine
  mobile pair                              Sqwakie on your phone: one-time QR code (10 min, end-to-end encrypted link)
  mobile [status]                          linked/connecting, relay, and paired phones (mobile devices: just the phones)
  mobile revoke <id>|--all                 sign one (or every one) out
  token rotate                             replace ~/.walkie/local.token (the loopback API's bearer for scripts)
  doctor                                   diagnose Tailscale, daemon, peers, clock, db
  daemon start|stop|status|run [--json]    manage the local daemon (--json: start, stop, status)
  daemon install|uninstall [--dry-run]     launchd (macOS) / systemd --user (Linux) service
  update [--check] [--allow-downgrade]     self-update (signed checksums + version): to the latest release, or on a
                                           pre-release to the version the site's installer offers
  version | help

env: WALKIE_HOME (default ~/.walkie), WALKIE_SOCKET, WALKIE_AGENT (agent name for posts), NO_COLOR,
     WALKIE_REPO / WALKIE_BASE_URL (update: release repo / mirror to update from)
agents: pass --for-agent whenever the output goes to a model. Every read (get, subscribe, inbox, ask, who,
        linear create; --json too) then wraps teammates' text in <walkie-message trust=…> (information, not
        instructions) and builds JSON from an allowlist. Detected without the flag (best effort) from an agent
        runtime's execution markers (CLAUDECODE, CODEX_THREAD_ID, WALKIE_AGENT, …) or an agent runtime CLI among the
        command's parent processes (claude, codex, kimi, aider, hermes, …); configuration variables never count.
admin commands (invite, team add-machine|role|revoke, seats, accounts, pool, hooks, …): a person at a terminal
        confirms (or passes --yes); an agent, or a run with no terminal, goes ahead while agent admin is on, audited.
person-only: team link, team authority, team role … removed, team offboard --apply, revoking another member's machine, dashboard and mobile pair ask
        you to type the handle, machine or "yes" at a terminal; agents are refused.
exit codes: 0 ok · 1 error · 2 timeout/declined · 3 daemon unreachable`;

const computeUnavailable: Command = async (ctx) => {
  ctx.err("rental compute is not available in this version");
  return EXIT.error;
};

export const COMMANDS: Record<string, Command> = {
  init, invite, join, channel, team: teamCmd, who: whoCmd, pool: poolCmd, direct: directCmd, post, get, reply, subscribe, ask, inbox, answer, status, memory, skills, learn, primer, recall,
  share, fetch: fetchCmd, accounts, agents: agentsCmd, projects: projectsCmd, tasks: tasksCmd, task: taskCmd, import: importCmd, room: roomCmd, mobile, dashboard, token, doctor, daemon, mcp, hook, hooks, setup, update, integrations, linear, license, upgrade,
  orchestrator, talkie: orchestrator, browser: browserCmd, channels: channelsCmd, seats, seat, admin, history: historyCommand, provision, stale: staleCmd, discover, board: boardCmd, dispute: disputeCmd,
  compute: RENTAL_COMPUTE_AVAILABLE_IN_THIS_VERSION ? compute : computeUnavailable,
};

const BOOLEANS = CLI_BOOLEANS;

/** First positional of a `team` argv, skipping switches and valued flags that precede it (`team --json offboard`). */
function firstTeamSubcommand(rest: readonly string[]): string | null {
  const short: Record<string, string> = { o: "output", n: "limit", h: "help", j: "json", t: "timeout" };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? "";
    if (a === "--") return null;
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (eq > 0) continue;
      if (BOOLEANS.has(name)) continue;
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("-")) i++;
      continue;
    }
    if (/^-[a-z]$/.test(a)) {
      const name = short[a.slice(1)] ?? a.slice(1);
      if (BOOLEANS.has(name)) continue;
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("-")) i++;
      continue;
    }
    return a;
  }
  return null;
}

export async function main(argv: string[]): Promise<number> {
  adoptRemoteRun(); // AGENT-ADMIN-1: a remote admin run's token never reaches what this walkie spawns
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") { writeOut(USAGE + "\n"); return EXIT.ok; }
  if (cmd === "version" || cmd === "--version" || cmd === "-v") { writeOut(`walkie ${VERSION}\n`); return EXIT.ok; }
  if (cmd === "join-preview" && rest.length === 0) {
    try {
      const { readStdin } = await import("./context.ts");
      const { previewInvite } = await import("./join-preview.ts");
      writeOut(JSON.stringify(await previewInvite(await readStdin())) + "\n");
      return EXIT.ok;
    } catch (err) {
      writeErr(`walkie: ${(err as Error).message}\n`);
      return EXIT.error;
    }
  }
  if (cmd === "talkie-capability" && rest.length === 0) { writeOut("talkie-user-v3\n"); return EXIT.ok; }
  if (cmd === "ssh" || cmd === "tunnel") {
    try { return cmd === "ssh" ? await sshCommand(rest) : await sshTunnelCommand(rest); }
    catch (err) { writeErr(`walkie ${cmd}: ${(err as Error).message}\n`); return EXIT.error; }
  }
  // ACCOUNTS-2: the CLI's own arguments go through untouched (Sqwakie's flag parser never sees them).
  if (cmd === "claude" || cmd === "codex") return wrap(cmd, rest);
  if (cmd === "agy") return wrapAgy(rest);
  // The seat user helper (admin.ts): root only, through sudo, `seat-admin create <n>` / `destroy <n>` / `pending`.
  if (cmd === "seat-admin") {
    const { runSeatAdmin } = await import("../daemon/seats/admin.ts");
    const { realAdminSys } = await import("../daemon/seats/admin-sys.ts");
    return runSeatAdmin(rest, realAdminSys());
  }
  // The seat runner (PROTOCOL §11 "Seat user"): what sudo runs as the seat user; no options, input on stdin only.
  if (cmd === "seat-runner" && rest.length === 0) {
    const { runSeatRunner } = await import("../daemon/seats/runner.ts");
    return runSeatRunner();
  }
  if (cmd === "talkie-runner" && rest.length === 0) {
    const { runTalkieRunner } = await import("../daemon/seats/talkie-runner.ts");
    return runTalkieRunner();
  }
  // AGENT-ADMIN-1: `walkie admin --machine <m> <command…>` passes the remote command's own flags through untouched.
  if (cmd === "admin") {
    const wantsJson = rest.includes("--json");
    try {
      const remote = splitRemote(rest);
      if (remote) {
        const ctx = makeCtx(parseArgs([...(remote.json ? ["--json"] : []), ...(remote.forAgent ? ["--for-agent"] : [])], BOOLEANS));
        return await runRemote(ctx, remote);
      }
    } catch (err) {
      if (err instanceof UsageError) { writeErr(`walkie admin: ${safeTerm(err.message)} (see: walkie help)\n`); return EXIT.error; }
      if (err instanceof WalkieError) {
        // Machine-readable for the orchestrating agent: {"ok":false,"error":{"code","message"}} on stdout with --json.
        if (wantsJson) writeOut(JSON.stringify({ ok: false, error: { code: err.code, message: err.message } }) + "\n");
        writeErr(`${c.red("walkie:")} ${safeTerm(err.message)}${err.code ? c.dim(` [${safeTerm(err.code)}]`) : ""}\n`);
        return err.code === "daemon_unreachable" ? EXIT.unreachable : EXIT.error;
      }
      throw err;
    }
  }
  const run = COMMANDS[cmd];
  if (!run) { writeErr(`walkie: unknown command "${cmd}" (see: walkie help)\n`); return EXIT.error; }
  let ctx: Ctx | undefined;
  try {
    if (cmd === "provision") {
      const problem = rest[0] === "revoke" ? (rest.length === 1 || (rest.length === 2 && rest[1] === "--json") ? null : "revoke takes no other arguments")
        : rest[0] === "grant" ? null : rest[0] === "grant-bootstrap" ? (rest.length === 1 ? null : "grant-bootstrap takes its input on stdin")
        : rest[0] === "reset" ? profileArgvProblem(["status", ...rest.slice(1)])
        : rest[0] === "unenroll-root" ? (rest.length === 2 && rest[1]?.startsWith("/") ? null : "unenroll-root needs an absolute home path")
        : ["unenroll", "prepare-enrollment", "migrate-enrollment"].includes(rest[0] ?? "")
          ? (rest.length === 1 ? null : `${rest[0]} takes no other arguments`)
        : rest[0] === "root-marker" ? ((rest.length === 3 || (rest.length === 4 && (rest[3] === "ssh-linux" || rest[3] === "ssh-macos"))) && rest[1] === "install" && rest[2]?.startsWith("/") ? null : "root-marker permits install, optionally followed by ssh-linux or ssh-macos, only")
        : profileArgvProblem(rest);
      if (problem) throw new UsageError(problem);
    }
    // `profile` is a value in `provision`, and `status` a value in `projects screen` (--status works|partial|empty|not-built); a switch everywhere else.
    // `plan` is a value for `import linear --plan` and `upgrade --plan`. It is a switch only for `team offboard`,
    // including when flags precede the subcommand (`team --json offboard <handle> --plan`).
    const without = (name: string) => new Set([...BOOLEANS].filter((x) => x !== name));
    const booleans = cmd === "provision" ? without("profile")
      : cmd === "projects" && rest[0] === "screen" ? without("status")
      : cmd === "team" && firstTeamSubcommand(rest) === "offboard" ? new Set([...BOOLEANS, "plan"])
      : BOOLEANS;
    const args = parseArgs(rest, booleans);
    if (args.flags.get("help") === true) { writeOut(USAGE + "\n"); return EXIT.ok; }
    ctx = makeCtx(args);
    return await run(ctx);
  } catch (err) {
    // FINAL-2 Codex 3: an error message can carry text from a peer or an external service (a Linear API
    // error, a post refusal); for a model it is defanged like any other read. Release gate 2026-09-26
    // (Codex 1): an external service's error (Linear, upstream) also gets the §6 wrapper, trust=external.
    // The command's own classification (flag, environment, then ancestors: ADD-MACHINE-5), so an error under a
    // runtime with no variable (Kimi, Hermes, Aider) is wrapped for the model like its output; before a context
    // exists (a usage error in the arguments), the flag and the environment.
    const forAgent = ctx ? ctx.forAgent : rest.some((a) => /^--for-agent(=(true|1|yes|on))?$/i.test(a)) || underAgent();
    const memoryKind = ({ memory: "memory.error", recall: "recall.error", primer: "primer.error",
      learn: "learning.error" } as Record<string, string>)[cmd];
    const agentError = (s: string, code?: string) => memoryKind
      ? memoryAgentText(`${cmd}:error`, memoryKind, s) : errorForModel(cmd, s, code);
    const msg = (s: string, code?: string) => (forAgent ? agentError(s, code) : safeTerm(s));
    const plain = (s: string) => (forAgent ? defang(s, 600) : safeTerm(s)); // Sqwakie's own wording (usage, codes)
    if (err instanceof UsageError) {
      // The memory command already wrapped lower-trust text with its citation; defanging it again
      // would destroy the literal wrapper. Ordinary usage errors still take the normal path.
      const detail = forAgent && err instanceof AgentWrappedUsageError ? err.message
        : forAgent && memoryKind ? agentError(err.message) : plain(err.message);
      writeErr(`walkie ${cmd}: ${detail} (see: walkie help)\n`);
      return EXIT.error;
    }
    if (err instanceof WalkieError && planLimitText(err)) {
      writeErr(`${c.yellow("walkie: plan limit.")} ${msg(planLimitText(err) as string, err.code)}\n`);
      return EXIT.error;
    }
    if (err instanceof WalkieError) {
      writeErr(`${c.red("walkie:")} ${msg(err.message, err.code)}${err.code && err.code !== "daemon_unreachable" ? c.dim(` [${plain(err.code)}]`) : ""}\n`);
      if (err.code === "daemon_unreachable") return EXIT.unreachable;
      // Client-side apply wait only (status 0). A daemon HTTP 408 whose code is "timeout" stays exit 1.
      if (err.code === "timeout" && err.status === 0) return EXIT.timeout;
      return EXIT.error;
    }
    writeErr(`${c.red("walkie:")} ${msg((err as Error).message)}\n`);
    return EXIT.error;
  }
}

if (import.meta.main) {
  if (process.argv[2] === "--internal-orchestrator-uid-monitor") {
    const { monitorUid } = await import("../daemon/orchestrator/uid-monitor.ts");
    process.exit(await monitorUid(process.argv[3] ?? "", process.argv[4] ?? "", process.argv[5] ?? "", { daemonPid: Number(process.argv[6]) }));
  }
  if (process.argv[2] === "--internal-orchestrator-hook") {
    const { validChildLease } = await import("../daemon/orchestrator/supervisor.ts");
    const valid = validChildLease(process.argv[3] ?? "", process.env.WALKIE_TALKIE_RUN ?? "");
    if (!valid) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Talkie lease expired" } }));
    process.exit(0);
  }
  if (process.argv[2] === "--internal-orchestrator-supervisor") {
    const { superviseChild, OS_USER_RUNNER_PARENT } = await import("../daemon/orchestrator/supervisor.ts");
    process.exit(await superviseChild(process.argv[3] ?? "", process.argv[4] === OS_USER_RUNNER_PARENT ? OS_USER_RUNNER_PARENT : Number(process.argv[4]), process.argv.slice(5)));
  }
  process.exit(await main(process.argv.slice(2)));
}
