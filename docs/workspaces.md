<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Workspaces and parallel work

A **workspace** is a Firefox source tree with its build, at a fixed place on disk. Commands build, run and test in it. This page is about working in several sessions at once, and about what FireForge keeps on your computer, the **host**.

- In **source mode** the workspaces form a **pool** that every project on the host shares. A command takes one, brings it to the source of your checkout, works in it and gives it back. That is a **lease**.
- In **patch mode** the project's `engine/` is its one workspace. One command at a time changes it. `check`, `lint`, `status` and `verify` only read it and can run side by side; a `check` that has components to deploy waits for the others first. The project has no pool and leases nothing, so it is one session at a time.

| You want to                              | Read                                                            |
| ---------------------------------------- | --------------------------------------------------------------- |
| work on two things at once               | [Parallel sessions](#parallel-sessions)                         |
| add, repair or remove a workspace        | [The pool](#the-pool)                                           |
| know why a command waits                 | [Waiting](#waiting), [Host locks](#host-locks)                  |
| clean up after a move to another Firefox | [Renewing after a Firefox move](#renewing-after-a-firefox-move) |
| remove worktrees that have landed        | [Clearing landed worktrees](#clearing-landed-worktrees)         |
| free disk space                          | [Disk use](#disk-use)                                           |

## Parallel sessions

Each line of work gets a checkout of its own, made with `git worktree`. Each worktree has its own branch, its own `src/` and its own `.fireforge/` state. They share the repository's refs, so they agree on the verified commit. Run FireForge inside the worktree you work in. A new worktree holds only what git tracks, so install the project's packages there first.

This sets up two sessions on one host with two workspaces:

```sh
cd ~/mybrowser
npx fireforge build                    # creates and builds w1, once the source is downloaded
npx fireforge workspace add w2         # a second workspace, not built yet
git worktree add ../mybrowser-sidebar -b sidebar
git worktree add ../mybrowser-toolbar -b toolbar
```

Terminal 1:

```sh
cd ~/mybrowser-sidebar
npm ci                                 # a new worktree has no node_modules
npx fireforge override browser/base/content/browser-sidebar.js
$EDITOR src/browser/base/content/browser-sidebar.js
npx fireforge build --ui               # leases w1, which is built
npx fireforge test --headed browser/base/content/test/sidebar/
```

Terminal 2, at the same time:

```sh
cd ~/mybrowser-toolbar
npm ci
$EDITOR src/browser/themes/shared/mybrowser-toolbar.css
npx fireforge build --ui               # leases w2, whose first build is a full one
npx fireforge run                      # waits for the display while terminal 1's test holds it
```

The first build in `w2` is a full build and holds the build slot. The UI build in `w1` takes none and runs beside it. Two full builds would take turns with `buildSlots` at 1. From then on each worktree returns to the workspace it used last, so its builds stay small. A `check` or `typecheck` in either worktree uses a [static workspace](#static-workspaces) and waits for neither. A third worktree's build waits until a workspace is free, or you add `w3`.

When both branches are merged, the merge driver handles an upstream file that both touched for the first time ([source-workflow.md](source-workflow.md#the-merge-driver)).

## The pool

```sh
npx fireforge workspace list           # works in any directory
```

```
s1  firefox-esr-140.9.0esr  static  free  last used by /Users/me/mybrowser-toolbar
w1  firefox-esr-140.9.0esr  built  leased by PID 41822  last used by /Users/me/mybrowser-sidebar
w2  firefox-esr-140.9.0esr  built  free  last used by /Users/me/mybrowser-toolbar
```

A workspace is `~/.fireforge/workspaces/<name>/`. In it, `engine/` is the Firefox source with the build in `obj-fireforge/`, and `workspace.json` is FireForge's record. Tests and gates that run [from a copy](testing.md#runs-from-a-copy) of a build follow as a row such as `w1 (copy)  PID 41822  test  <checkout>`, and commands that wait for a workspace as `waiting <n>` rows. A lease whose holder left no readable record shows as `1 unidentified`.

The first command that needs a workspace creates `w1`. You add further ones yourself, because each takes tens of gigabytes once built:

```sh
npx fireforge workspace add w2                             # build it later
npx fireforge workspace add w3 --build                     # build it now
npx fireforge workspace add w4 --build --for sidebar-work  # note who asked for it
npx fireforge workspace repair w2
npx fireforge workspace remove w3
npx fireforge workspace remove --for sidebar-work
```

**`workspace add <name>`** creates a workspace on the project's Firefox, which `fireforge download` must have fetched. A name has up to 40 lowercase letters, digits, `.`, `_` and `-`.

- `--build` runs the full build at once. It refuses before it creates anything when a [limit](#limits) forbids it. When the build fails, the workspace stays, and the message names the commands to build or remove it.
- `--for <label>` records who asked. `workspace list` shows the label.
- `--from <name>` clones the source of another workspace instead of checking it out. The clone takes no space until it differs. It needs a file system with copy-on-write clones: APFS on macOS, Btrfs or XFS with reflinks on Linux. While a command uses the other workspace, `workspace add` waits, up to `--wait-lock`, and other commands can add workspaces meanwhile. The build is not copied ([A build stays where it was configured](#a-build-stays-where-it-was-configured)). A workspace in which a killed command left a change is refused (`workspace-interrupted`); run a command in it first, or repair it.
- `--static` creates a workspace that is never built.

**`workspace repair <name>`** puts the engine back to the original Firefox source and forgets what was recorded about it. The build and the release build stay, and the next command brings the engine to your source again. It writes every file of yours anew, and make goes by a file's time: when your source holds widely included C++ headers, the next full build takes more than half as long as a first one. The workspace's test logs are deleted, and [setup steps](#workspace-setup) run again.

**`workspace remove <name>`** deletes the workspace with its build. With `--for <label>` it deletes every workspace added for that label that nobody uses, and names those it had to leave. It exits 0 also when there is none. What a killed `add` or `remove` left on disk is deleted by the next one.

Repair and remove refuse a leased workspace. `remove` also refuses while a program started from the workspace still runs, such as a browser you left open.

### Static workspaces

A static workspace holds the source and never a build. `check`, `typecheck` and other commands that only read the source use it. They then wait for no build, and they do not change the source under a built workspace, which would make its next build larger.

FireForge makes them by itself. When such a command could only take a built workspace, it clones that one into `s1`, `s2` and so on. This takes a few minutes and happens once. It is done only when:

- the file system makes copy-on-write clones;
- there are fewer static workspaces of this Firefox than `staticWorkspaces` in `host.json` allows (2, unless you change it);
- the volume has at least `minFreeGb` free;
- no other command is creating a workspace.

Otherwise the command works in the built workspace. A command that needs a build refuses a static workspace named with `--workspace` (`workspace-static`).

### Limits

Three keys of `~/.fireforge/host.json` bound the pool ([configuration.md](configuration.md#host-configuration)):

| Key                | Bounds                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `maxWorkspaces`    | How many workspaces of one Firefox can be built. A further `workspace add` is refused (`workspace-limit`) |
| `minFreeGb`        | The free space to keep, 10 unless you change it. `workspace add --build` is refused below it (`disk-low`) |
| `staticWorkspaces` | How many static workspaces FireForge makes by itself                                                      |

Static workspaces do not count for `maxWorkspaces`. Without that key there is no limit. For `minFreeGb`, a build counts as large as the largest one of the same Firefox, or as 20 GB when there is none yet.

### A build stays where it was configured

A build belongs to the path it was made at: many files in it name that path. FireForge never copies or moves one. To get a build in another place, add a workspace and build it there.

When `fireforge build` finds a build made for another path, it warns, deletes that build and starts from nothing. This happens after you move or rename a project directory or change `FIREFORGE_HOME`. Move the directory back before you build to keep the build.

### Renewing after a Firefox move

When a project moves to another Firefox, its workspaces on the earlier one stay on disk, and no command of the project uses them. `workspace list` marks them as old:

```
s1  firefox-esr-140.9.0esr  static  free  last used by /Users/me/mybrowser  old: no checkout builds on its Firefox and nothing uses it; "fireforge workspace renew" removes it
w1  firefox-esr-140.9.0esr  built  free  last used by /Users/me/mybrowser  old, kept: the checkout /Users/me/mybrowser-sidebar still builds on it
```

```sh
npx fireforge workspace renew --dry-run    # say what would happen
npx fireforge workspace renew
```

`workspace renew` removes the old workspaces. For each built one it removed, it then creates and builds a new one under the same name, one after another, within the [limits](#limits). A replacement that a limit forbids is named, and the rest goes on. `--no-build` leaves the builds for later. A static one is only removed. Run `fireforge download` first; without the new Firefox the command refuses and removes nothing (`pristine-missing`). The dry run cannot judge the free space, since the old workspaces still take it. When nothing is old, the command says so and exits 0.

**What it never removes.** An old workspace stays, and is named with the reason, when one of these holds:

- A worktree of the repository still builds on its Firefox, or a worktree's `fireforge.json` cannot be read.
- A command leases it, or a program runs from it.
- It holds work that is not FireForge's: a file changed by hand or hidden from `git status` by a flag (`skip-worktree`, `assume-unchanged`), a commit, a staged change, a stash, a branch or another git worktree in its engine, or a change a killed command left. Save what you need, then use `workspace remove`.
- Nothing records that it served this repository. Another project on the host may use it.

**Source repositories.** The original source of each Firefox is kept in `~/.fireforge/pristine/`. `renew` removes the one that served a removed workspace when nothing needs it any more. One that nothing uses, but that served none of the removed workspaces, is only named, since it may belong to another project. `--prune-pristine` removes those too. `fireforge download` brings one back.

**Renewal by itself.** `workspace.renew` in `fireforge.json` decides what happens when a command needs a build and the pool has no built workspace on the project's Firefox:

| Value    | Effect                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------- |
| `auto`   | The default. The command removes the old workspaces first and says so. Its own build is then a full one |
| `manual` | The command only names `fireforge workspace renew`                                                      |

This applies to `build`, `run`, `test`, `package`, `gate`, `furnace apply` and `furnace status`, and not when you name a workspace with `--workspace`. Commands that only read the source never remove anything, and no command does while the host lacks the new Firefox. `run` and `package` still refuse a workspace that is not built, unless you pass `--build`.

## Leasing

A command that works in a workspace leases it for as long as it runs:

1. It takes a free workspace on the project's Firefox.
2. It writes your checkout's source into it and removes what another checkout left ([source-workflow.md](source-workflow.md#materialization)).
3. It runs the [setup steps](#workspace-setup) the workspace still owes.
4. It does its work and gives the workspace back. A longer run of `test` gives it back before its tests start and runs them [from a copy of the build](testing.md#runs-from-a-copy). A gate gives it back once only [lanes from a copy](gate.md#lanes-from-a-copy) are left. A command that is killed gives it back as well, once the build or the test harness it started has ended. The next command in the workspace first ends the browser and the servers such a harness left running.

Which workspace it takes depends on what it does:

| The command                                                                                 | Takes, in this order                                      |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| needs a build: `build`, `run`, `test`, `package`, `gate`, `furnace apply`, `furnace status` | a built workspace, then one not built. Never a static one |
| only reads the source: `check`, `typecheck`, `bootstrap`, `furnace validate`                | a static workspace, then one not built, then a built one  |

Among equal ones it returns to the workspace your checkout used last, then takes the one idle longest. `--workspace <name>` picks one yourself.

`status`, `verify`, `lint`, `export` and `furnace types` take no workspace.

A gate can hold several workspaces. It takes further built ones that are free for its lanes (`gate.laneWorkers`) and its negative controls (`gate.controlWorkers`), so a second built workspace makes a gate faster ([gate.md](gate.md#lanes-in-several-workspaces)). It does not wait for them unless you pass `--wait-workers`.

## Waiting

A command that finds no free workspace waits, and says for whom:

```
Waiting for a free workspace ("w1" by PID 41822 (checkout=/Users/me/mybrowser-sidebar, command=build)), 2nd of 3 waiting: 5s of up to 2h 00m.
```

The line is first come, first served. A command is passed only by one that can use a workspace it cannot, for example when a static one comes free and it needs a build. A process that is stopped, as with Ctrl+Z, is passed over after half a minute and has its place back when it runs again.

A wait for one of the [host locks](#host-locks) or for a gate's turn prints the same kind of line. Each wait lasts two hours at most. Change that for one command or for a shell:

```sh
npx fireforge build --wait-lock 600    # seconds
export FIREFORGE_WAIT_LOCK=0           # never wait
```

A wait that runs out ends with `lock-timeout` (exit 15), and the work has not started. Ctrl+C stops a wait.

A script reads the same from `npx fireforge workspace list --json`: who leases what, who waits, and who holds the host locks ([machine-output.md](machine-output.md#workspace)). Reading takes no lock. `npx fireforge doctor` prints who holds the host locks.

## Workspace setup

Some commands need tools inside the engine, such as an ESLint step that reads the engine's `node_modules`. Declare them in `fireforge.json`:

```json
{
  "workspace": {
    "setup": [
      {
        "name": "engine-npm",
        "command": ["npm", "ci"],
        "inputs": ["package-lock.json"]
      }
    ]
  }
}
```

Each step runs once per workspace, in the order declared, in the engine directory. It runs again when its `command` or the content of one of its `inputs` changes. `inputs` are files of the engine. `FIREFORGE_ENGINE` and `FIREFORGE_PROJECT_ROOT` are set for it. `timeout` is the seconds it may take, 1800 unless you say otherwise.

- A step that fails stops the command before its work (`workspace-setup-failed`, exit 14). The message names the step and the end of its output. The next command tries again.
- A clone of a workspace that is set up is set up too. `workspace repair` makes the steps run again.
- Each step is judged after the steps before it ran, so it may use what they wrote.
- Steps run before the components are deployed, so an input that a component writes does not work.
- Let a step write only what the engine's `.gitignore` covers, as `node_modules` is. Any other file counts as a change of the engine and makes the build out of date.

## Host locks

Four locks are shared by every project and checkout on the host, in both modes. Set the numbers in `~/.fireforge/host.json`:

```json
{ "buildSlots": 2, "browserSlots": 8 }
```

| Lock              | Who holds it                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Display**       | One visible browser at a time: `run`, `test --headed`, headed parts of a gate                                             |
| **Build slots**   | Every full build, and the linking of the native tests. `buildSlots` says how many may run at once, 1 unless you change it |
| **Browser slots** | Every test browser at work. `browserSlots` is the limit; without it there is none                                         |
| **Quiet**         | A gate lane that measures time and must not run beside a build                                                            |

**Build slots.** A UI build takes no slot, and waits neither for one nor for a quiet lane. When a full build of `build`, `run` or `test` has to wait, it gives its workspace back meanwhile, so that another command can use it. Afterwards it takes the workspace again and checks anew what must be built. Every other build keeps its workspace while it waits: that of a gate, of `package` or of `workspace add --build`, the linking of the native tests, and one that builds the mutation of a negative control.

**Browser slots.** `fireforge test`, a negative control and a gate lane hold one slot for each browser they have at work, and a native test run holds one. All xpcshell files of a run count as one browser. `fireforge run` and a smoke start of the gate take no slot. A run that waits for a slot keeps its workspace.

Slots above the fifth are kept for gates that can move the verified commit. Any other command starts a browser only while fewer than five are at work, `gate --lane` and a deep run of a commit that is already verified included. With five slots or fewer, all commands share them.

**Quiet.** A lane marked `"quiet": true` waits for the builds at work, and new full builds wait for it. It also takes every browser slot ([gate.md](gate.md#quiet-lanes)).

A gate that can move the verified commit goes first in the lines for the display, the build slots and the browser slots. In the line for a workspace it waits like any other command.

`host.json` has more keys, such as how long logs are kept and whether tests give way to a gate ([configuration.md](configuration.md#host-configuration)).

## When a workspace reports drift

A workspace belongs to FireForge. When something else changed a file in it, the next command stops and names the files:

```
error[materialize-drift]: Engine files changed outside FireForge; materialization would overwrite them:
  browser/base/content/browser.js
hint: Save anything you need from /Users/me/.fireforge/workspaces/w1/engine, then run "fireforge workspace repair w1" and retry.
```

Copy what you want to keep into `src/`. When only these files changed, copying them from `src/` back into the engine is enough. Otherwise run `npx fireforge workspace repair w1`, which costs a [longer build](#the-pool) afterwards. The same repair answers `journal-conflict` and `materialize-pin-mismatch`.

These are not drift, and need nothing from you:

- **What a killed command left**, such as the mutation of a negative control or half a deployment. The next command that takes the workspace undoes it. Only when one of those files was edited since does it stop with `journal-conflict`. The message then says how to undo that change alone.
- **An edited component file**, or an edited `toolkit/content/jar.mn` or `customElements.js` that your checkout does not hold. The next deployment writes it again ([furnace.md](furnace.md#deploying)).

## Landing parallel work

Every worktree shares `refs/fireforge/verified`, the last commit a gate has verified. A gate only moves it forward, unless you pass `--allow-rewrite`. Divide the work like this:

- **Builders** work in their own worktrees. They use `check`, `test` and `gate --lane <id>`, which never move the ref ([gate.md](gate.md#feedback-runs)).
- **One integrating session** merges the branches and runs the full `fireforge gate` on the result.

Two gates that can move the ref take turns, across all worktrees. The second is judged against where the first left the ref ([gate.md](gate.md#gates-in-several-worktrees)). `npx fireforge gate status` shows the gates of every worktree.

### Seeing every worktree

```sh
npx fireforge worktree list
```

```
  /Users/me/mybrowser          main     1f0c9a7d52e3  landed   clean  idle
* /Users/me/mybrowser-sidebar  sidebar  8b21e06f4c9a  2 ahead  dirty  running gate PID 41822 (w1, on lane:sidebar, 3 of 9)
  /Users/me/mybrowser-toolbar  toolbar  1f0c9a7d52e3  landed   clean  idle
```

- `*` marks the worktree you are in.
- **landed** means that the verified commit holds every commit of the worktree. Otherwise the row counts the commits it does not hold, or says `nothing verified` before the first gate has passed.
- **clean** or **dirty** compares the files with HEAD. `missing` means that the directory is gone.
- **running** names the FireForge commands at work there. For a gate it says what the gate is doing.

Look at it before you start a gate, to see whether one is running. A row that is `landed`, `clean` and `idle` holds nothing that is not verified. Files that git ignores are not looked at. The command changes nothing. `--json` gives the same as data ([machine-output.md](machine-output.md#worktree)).

### Clearing landed worktrees

```sh
npx fireforge worktree clear --dry-run    # say what would be removed
npx fireforge worktree clear
```

```
Removed worktree /Users/me/mybrowser-toolbar (toolbar, 1f0c9a7d52e3).
Deleted branch toolbar (1f0c9a7d52e3).
Deleted branch old-experiment (77c0e1b3a9d4).
Left worktree /Users/me/mybrowser (main): the main checkout.
Left worktree /Users/me/mybrowser-sidebar (sidebar): dirty, 2 ahead of main, used 3h ago.
Left branch main: the default branch.
Left branch sidebar: checked out in /Users/me/mybrowser-sidebar.
Removed 1 worktree(s) and 2 branch(es); left 2 worktree(s) and 2 branch(es).
```

This removes worktrees and local branches whose work is in the **default branch**: the one the remote `origin` names, else `main`, else `master`. `worktree list` measures against the verified commit instead, so a row it calls `landed` may still stay here. A repository without such a branch is refused (`worktree-no-default-branch`).

A worktree is removed only when all of this holds:

- It is not the main checkout, not the one you are in, and not the one that has the default branch checked out.
- A branch is checked out in it, and the default branch holds all its commits.
- It is clean: no changed, staged or untracked file. Files git ignores are deleted with the directory.
- No FireForge command runs from it, and no program names a path in it on its command line. On Windows FireForge cannot check the latter.
- No rebase, bisect, merge, cherry-pick or revert is under way in it.
- It was not used within the last 24 hours. `--idle-for 7d` changes that; the units are `s`, `m`, `h` and `d`. FireForge state written there, a lease, and git commands such as a commit or a `git status` all count as use. A worktree with no such record stays.
- It is not locked with `git worktree lock`, and no other worktree lies inside it.
- It holds no patch-mode `engine/`, whose edits git does not see.

Then the branches of the removed worktrees are deleted, and every other local branch that no worktree uses and that the default branch holds in full. The default branch and remote branches are never touched. Each item is checked again right before it is removed. Git is never forced: when it refuses, the item stays, is named with git's reason, and the rest goes on. The command exits 0 then as well.

`worktree.clear` in `fireforge.json` decides when this runs:

| Value        | Clears                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------- |
| `manual`     | The default: only when you run the command                                                                  |
| `after-gate` | Also after a full gate that ends `verified`. The gate prints what was removed. Its result stands either way |

## Host state

What FireForge keeps for the whole host lies in `~/.fireforge`, or in `$FIREFORGE_HOME` when that is set:

| Path           | Holds                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------- |
| `workspaces/`  | The pool                                                                                                      |
| `copies/`      | The [test copies](testing.md#runs-from-a-copy) of runs at work                                                |
| `pristine/`    | The original source of each Firefox, as a git repository with one commit                                      |
| `cache/`       | Downloaded source archives, the compiled [engine scanner](#the-engine-scanner), a helper module for `mach`    |
| `scenes/`      | Screenshots of the commits verified last, per repository, commit and lane ([gate.md](gate.md#the-baseline))   |
| `durations/`   | How long each test file took, one file per repository ([testing.md](testing.md#several-browsers-at-once))     |
| `builds.jsonl` | One line per finished build: time, checkout, workspace, kind and duration                                     |
| `locks/`       | The locks of this page, and the lines of the commands that wait for them                                      |
| `host.json`    | Your settings for the host ([configuration.md](configuration.md#host-configuration)). FireForge only reads it |

What belongs to one checkout lies in its `.fireforge/` and is never committed: gate results, control records and caches. The logs of tests that ran from a copy are there as well, and in patch mode all test logs and the record of the last build.

### Disk use

The pool is usually the largest thing on the disk. To free space:

- `npx fireforge workspace renew` replaces the workspaces on a Firefox you left.
- `npx fireforge workspace remove <name>` deletes one you do not need.
- `npx fireforge worktree clear` removes landed worktrees.
- A directory in `scenes/` can be deleted at any time. The lanes of that repository then have nothing to compare with until the next gate ends `verified`.
- The Firefox archives in `cache/` can be deleted. `fireforge download` fetches one again when it needs it.
- Each engine keeps an index of about 70 MB in its git directory (`.git/fireforge/`), and on macOS another 70 MB for the scanner. Both go with the workspace.

A static workspace that FireForge cloned takes little: only the files that differ from the workspace it came from. `npx fireforge doctor` says how much space is free.

### The engine scanner

Before a build or a test, FireForge must know which engine files changed. On macOS a small program does this in a few seconds; git takes several times as long. FireForge compiles the program once per host with the C compiler of the command line tools. Without it git does the work, with the same result. `npx fireforge doctor` says whether the scanner is there, and `xcode-select --install` brings the compiler.

### Several FireForge versions on one host

Each checkout runs the FireForge its own `package.json` names, and all of them share the host state. Use the same version everywhere. Where versions meet, they do not stop each other:

- **A workspace whose record this version cannot read** is left alone. `workspace list` shows it as `unreadable`, and `doctor` warns. A command that names it, or that finds no other, is refused (`workspace-unreadable`). `workspace remove <name>` deletes it.
- **A build record it cannot read** counts as no build. The next build is a full one. In the same way, setup steps and tests it has no readable record of run again.
- **An unknown key in `host.json`** is ignored with a warning. A known key with a wrong value is an error (`host-config-invalid`, exit 2).
- **A lock** whose holder cannot be read stays held. `doctor` names its directory. Delete it when no FireForge command runs.

### When the source does not meet the pin

A downloaded Firefox is used only when its archive matches `firefox.sha256`, or, without that key, when its checksum was verified. `firefox.allowUnverifiedDownload` lifts the second rule. Otherwise commands stop with `pristine-unsatisfied`. `npx fireforge download` checks the source again, from the cached archive when it is still there.
