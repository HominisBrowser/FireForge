<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Workspaces and parallel work

A **workspace** is a Firefox engine with its object directory (the build output), at a stable path, that commands build, run and test in. This page explains where workspaces live, how parallel sessions share a host, and what the host keeps under `~/.fireforge`.

- In **patch mode** the project's `engine/` is its one workspace. Commands that use it take the engine lock (`.fireforge/locks/engine`) exclusively; `check` and dry runs take it shared, so they overlap each other but not a writer. One patch-mode project is one session at a time.
- In **source mode** workspaces live in a per-host pool. A command leases one for its duration, brings it to its checkout's `src/` (materialization, see [source-workflow.md](source-workflow.md#materialization)) and gives it back when it ends. Parallel sessions are separate git worktrees, each leasing its own workspace.

The rest of this page is about source mode, except the host locks, which apply in both.

## Parallel sessions are git worktrees

A session is a checkout of the project. Make one per line of work with `git worktree`:

```sh
git worktree add ../mybrowser-sidebar -b sidebar
git worktree add ../mybrowser-toolbar -b toolbar
```

Each worktree has its own `src/`, its own `.fireforge/` state and its own branch, and shares the repository's refs and git config (so the merge driver and `refs/fireforge/verified` are shared). Run FireForge commands inside the worktree you are working in.

## The pool

```sh
npx fireforge workspace list
```

```
s1  firefox-esr-140.9.0esr  static  free  last used by /Users/me/mybrowser-toolbar
w1  firefox-esr-140.9.0esr  built  leased by PID 41822  last used by /Users/me/mybrowser-sidebar
w2  firefox-esr-140.9.0esr  built  free  last used by /Users/me/mybrowser-toolbar
```

A holder that left no readable record shows as `leased by 1 unidentified` (the `engine` row of a patch-mode project as `in use by 1 unidentified`), and counts as a lease.

Each workspace is `~/.fireforge/workspaces/<name>/`, holding `engine/` (a checkout of the pin's pristine commit with the object directory `obj-fireforge` inside) and `workspace.json` (the pin, the last lessee, the build baseline), plus what FireForge records about the engine's content: the materialization ledger, the component deployment record, test run logs.

The first command that needs a workspace for a pin creates one under the first free name `w1`, `w2`, ... of the host's pool (`w1` on an empty host). Further workspaces that can be built are your decision, because each costs tens of gigabytes once built:

```sh
npx fireforge workspace add w2
npx fireforge workspace add w3 --from w1
npx fireforge workspace add w4 --build --for sidebar-round
```

- `workspace add <name>` checks the pinned Firefox out of the pristine repository.
- `--from <name>` clones the engine of another workspace copy-on-write instead, with everything recorded about its content (the materialization ledger, the component deployment record), so the clone takes no disk space until it diverges. Its object directory and release build are not copied. Cloning needs a file system with copy-on-write clones (APFS on macOS, Btrfs or XFS with reflinks on Linux) and a source workspace that nobody leases. A source workspace that holds a change a killed command left unfinished (a journal beside `workspace.json` or under `journals/`, such as a negative control's mutation) is refused with `workspace-interrupted`: run a command in it first, which undoes the change, or repair it. No journal is ever copied into a clone, since a journal names the paths of the workspace it was written in.
- Either way the new workspace needs a full build before it is useful (see [A build stays where it was configured](#a-build-stays-where-it-was-configured)).
- `--build` runs that full build in the same command, holding the new workspace and a build slot while it does. It refuses before creating anything when the host's limits do not allow the workspace ([Limits](#limits)). When the build fails, the workspace stays, unbuilt, and the failure names the commands that build it later or remove it.
- `--for <label>` records who asked for the workspace, such as the name of a task or a round of parallel work. `workspace list` shows the label, and `workspace remove --for <label>` removes by it.
- `--static` creates a workspace that is never built ([Static workspaces](#static-workspaces)). It cannot be combined with `--build`.
- `workspace add` runs inside a project, since the project names the pin.

```sh
npx fireforge workspace repair w2
npx fireforge workspace remove w3
```

- `workspace repair <name>` restores every engine file to the pristine commit, removes added files, and forgets what was recorded about the engine's content, so the next lease materializes the checkout afresh. The object directory and the release build stay. It also makes a workspace another FireForge version wrote readable for this one ([Several FireForge versions on one host](#several-fireforge-versions-on-one-host)).
- `workspace remove <name>` deletes the workspace and its build. It refuses while a command leases it, or while a process started from inside it (a browser left running) is alive. The lease's lock under `~/.fireforge/locks/` stays, released, for whichever workspace takes the name next. A workspace directory whose `workspace.json` is gone, as a removal that was cut short leaves it, is removed the same way.
- `workspace remove --for <label>` deletes every workspace that was added for that label and that nobody uses, and names the ones it left because a command leases them or a process still runs from them. Run it again when those are free. A workspace that was removed, or added again under its name for another label, after the listing is skipped and named in neither list. It exits 0 also when no workspace carries the label.

Both refuse a workspace that is leased.

### Renewing after a Firefox move

When a project moves to another Firefox, the workspaces on the Firefox it left stay on disk, each with its build, and no command of the project leases them again. `workspace list` marks them:

```
s1  firefox-esr-140.9.0esr  static  free  last used by /Users/me/mybrowser  old: no checkout builds on its Firefox and nothing uses it; "fireforge workspace renew" replaces it
w1  firefox-esr-140.9.0esr  built  free  last used by /Users/me/mybrowser  old, kept: the checkout /Users/me/mybrowser-sidebar still builds on it
```

A workspace is **old** for a project when it holds another Firefox than the project's `fireforge.json` pins and it served this repository. Such a workspace is **renewable**, and only then removed, when all of these also hold:

- No checkout of the repository builds on its Firefox. Every git worktree is asked through its own `fireforge.json`, since another checkout may still be on the earlier version. A worktree whose `firefox` section cannot be read (no `fireforge.json`, damaged JSON, an invalid pin) may be on any Firefox, so it keeps every old workspace until it can be read or is removed.
- Nothing uses it: no command leases it, and no process runs from inside it.
- It holds nothing that is not FireForge's to delete: no unfinished change (a journal a command left in it) and no engine file changed outside what FireForge's records account for. The records are the materialization ledger and the component deployment of a source-mode project; a file whose bytes are what either wrote is accounted for, and any other difference from the pinned commit (a file edited by hand, a file added) is not. These are the files that materialization would refuse to overwrite and tell you to save before a repair. Work that `git status` does not show counts too: the engine's HEAD must be the pristine commit the workspace records (a commit made in the engine, or a checkout of another commit, keeps it); nothing may be staged against that commit (FireForge never stages in an engine, so a staged edit keeps the workspace even when the working tree holds the recorded bytes again); and the engine's repository must hold no stash and no branch that the pristine repository did not give it. Such a workspace stays as `edited`, named with the files or the reason, in the dry run too; save what you need, then `workspace remove <name>`.

The pool belongs to the host, and another project may build on the Firefox this one left. So a workspace counts as having served this repository only by a record: each lease writes the leasing checkout's repository into `workspace.json`, and a workspace without that record counts when git places its last lessee's directory in this repository (a repository cloned inside a checkout is another repository; a directory that is gone, or that git cannot place, leaves the owner unknown). A workspace another repository leased last is not listed as old at all. One that nothing ties to any repository (it was added and never leased) is listed as old and kept, with that reason; `workspace remove <name>` removes it. Each removal reads the workspace again under its exclusive lease, together with the pin of the checkout the command runs in (read from its `fireforge.json` again, so a checkout that returned to the old Firefox keeps its workspaces, and one whose pin cannot be read keeps them as `checkout-unread`), and removes it only if it is still the same workspace (same creation, Firefox and commit), still recorded as this repository's and still renewable; a workspace another repository used, or another renewal replaced under the same name, in the meantime stays and is reported.

```sh
npx fireforge workspace renew --dry-run
npx fireforge workspace renew
```

- `workspace renew` removes every renewable workspace first, so their space is free before anything is built. Then, for each **built** workspace it removed, it creates a workspace on the project's Firefox under the same name (with the same `--for` label) and runs its full build, one after another, the way `workspace add --build` does: within `maxWorkspaces` and `minFreeGb` ([Limits](#limits)), holding the new workspace and a build slot. A replacement the limits refuse is named with the refusal, and the rest goes on.
- A static workspace is only removed. The next command that reads the source clones a new one ([Static workspaces](#static-workspaces)).
- `--no-build` creates the replacements and leaves their builds to a later `fireforge build --workspace <name>`.
- `--dry-run` says what would be removed, left and created, and changes nothing. It applies `maxWorkspaces` to the replacements; the free space is judged only by the real run, after the old workspaces are gone.
- It also removes a pristine repository under `pristine/` that served a removed workspace and serves nothing that remains: no workspace left in the pool (of any project) holds its commit, and no worktree's pin resolves to it. A release's repository can serve a candidate pin of the same archive, so it is judged by the commit it holds and by what each worktree's pin resolves to, not by its name. None is removed while a workspace's record or a worktree's pin cannot be read. The references, the workspaces left in the pool and the pins of the checkouts (the one the command runs in read from its `fireforge.json` again), are read again under the pool lock that every workspace creation holds while it reads a pristine repository, so a creation under way keeps it. `workspace renew` waits for that lock as long as `--wait-lock` allows; when it is still held after that, the repository stays and the command names its directory, since a later renewal removes no workspace and does not name it again. A renewal that a build starts by itself holds the lock already. `fireforge download` imports a removed one again, from the cached archive when the host still has it.
- A pristine repository that served no removed workspace either, and that no workspace of the pool and no worktree's pin uses (its workspaces were removed by hand, or no pin ever built on it), is an orphan. `workspace renew` and `--dry-run` name every orphan, and a renewal leaves it unless `--prune-pristine` is given, which removes it under the same judgement and the same pool lock. It is a flag because a repository records no project, unlike a workspace, whose record says which repository it served: another project of the host may have imported it for a build it has not made yet, and a command that does not know whose a thing is does not delete it. `fireforge download` imports a removed one again. The renewal a build starts by itself never removes an orphan.
- Every old workspace that stays is named with what keeps it: a lease, a running process, the worktree that still builds on its Firefox, a worktree whose pin cannot be read, no record of whose it is, an unfinished change, or engine files FireForge did not write.
- It refuses before removing anything when a replacement is due and the host never downloaded the project's Firefox (`pristine-missing`, exit 3): run `fireforge download` first. When a replacement's build fails, the workspace stays, unbuilt, and the failure names the commands that build it and that add the replacements still missing.
- It exits 0 when nothing is old. It runs inside a source-mode project; a patch-mode project has no pool workspace to renew.

`workspace.renew` in `fireforge.json` says who renews:

| Value    | What happens when a command that needs a build finds no built workspace on the project's Firefox                                                                                                                                                    |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auto`   | The default. The command removes the renewable workspaces (and the pristine repositories nothing uses any more) before it leases, and says so in one line. It then goes on in a workspace on the project's Firefox, whose first build is a full one |
| `manual` | The command leaves them, names `fireforge workspace renew` in one line, and goes on the same way                                                                                                                                                    |

```
No workspace on firefox-esr-153.8.0esr is built. Removing the workspaces left on a Firefox no checkout builds on: "s1", "w1" (firefox-esr-140.9.0esr). A full build of about 20 minutes follows.
```

The automatic renewal removes exactly what `workspace renew` would remove and builds nothing by itself: the command's own build is the full build. It runs only for the commands that need a build (`build`, `run`, `test`, `watch`, `package`, `gate`, and `furnace` except `validate`), only when they name no workspace with `--workspace`, and only while the pool holds no built workspace on the project's Firefox. A command that reads only the source (`check`, `typecheck`, `bootstrap`, `furnace validate`), one that takes no workspace (`status`, `lint`), and `workspace list` never remove anything. A `run` or `package` without `--build` still stops at the unbuilt workspace with `build-stale`, as on a host that never built.

### Static workspaces

A static workspace holds an engine and never a build. The commands that only read the engine's source work in it, so they do not wait for a built workspace, and they do not bring a built workspace to another checkout's source, which would make that workspace's next build or test start with a rebuild.

FireForge makes static workspaces by itself. When a command that only reads the source would take a built workspace, it clones that workspace into a static one first (`s1`, `s2`, and so on) and works in the clone. It does so when all of these hold:

- the file system of the pool makes copy-on-write clones (APFS on macOS, Btrfs or XFS with reflinks on Linux), so the clone takes no space until it diverges;
- the pin has fewer static workspaces than `staticWorkspaces` in `~/.fireforge/host.json` (default 2; 0 makes none);
- the pool's volume has at least `minFreeGb` free;
- no other command is creating a workspace at that moment.

The command holds the built workspace's lease from before the copy until it holds the clone's. Before it copies, it undoes what a killed command left unfinished in the built workspace, as every lease does before its work; when that cannot be undone (a file of the change was edited since), it makes no clone and works in the built workspace, where the command stops with the repair to run.

Cloning a whole engine takes a few minutes the first time and is not repeated: the command says that it is cloning. A clone holds what the workspace it came from held, the engine's `node_modules` and the record of its [setup steps](#workspace-setup) included. When no static workspace can be made, the command works in the built workspace.

`workspace add <name> --static` creates one by hand, with or without `--from`. A command that needs a build refuses a static workspace named with `--workspace` (`workspace-static`).

### Limits

Three keys of `~/.fireforge/host.json` bound what the pool may take ([configuration.md](configuration.md#host-configuration)):

| Key                | Bounds                                                                                                                                                                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxWorkspaces`    | The most workspaces of one pin that can be built. `workspace add` refuses a further one with `workspace-limit`. Static workspaces do not count, and without the key there is no limit                                                                                                               |
| `minFreeGb`        | The free space the pool's volume keeps (default 10). `workspace add --build` refuses with `disk-low` when the free space, less what a build takes, would fall under it. A build is taken to need what the largest object directory of the pin holds, or 20 GB when no workspace of the pin is built |
| `staticWorkspaces` | How many static workspaces FireForge makes per pin by itself                                                                                                                                                                                                                                        |

With `maxWorkspaces` and `minFreeGb` set, `workspace add <name> --build --for <label>` and `workspace remove --for <label>` let a session add capacity for a round of parallel work and hand it back afterwards without being able to fill the disk.

### A build stays where it was configured

An object directory belongs to the absolute path it was configured at. FireForge never copies or moves a build to another path, and there is no command that brings an engine built elsewhere into the pool: add a workspace and build it.

The reason is what a built object directory holds. `mach configure` at a new path regenerates its own output (`config.status`, the make backend, the install manifests), and nothing makes the build regenerate the rest, which keeps naming the old source:

- `.cargo/config.toml` points cargo at the vendored crates of the old source, and the recorded output of Rust build scripts names the old object directory as a link search path.
- Some of cargo's dependency records hold absolute source paths in a binary format.
- Generated sources embed the paths, some in an escaped spelling that a search for the path does not find.
- The dependency files of every compiled object, and the install tracking files, list old absolute paths. While the old directory exists, make judges staleness by its files, not by the ones being built.

A build continued from such a directory would read, link and judge staleness against another workspace without saying so. So when `fireforge build` finds an object directory configured for another path (a project directory that was moved or renamed, a pool under a `FIREFORGE_HOME` that changed, an engine copied by hand), it warns, removes that object directory and builds from nothing. Moving the directory back before building keeps the build.

## Leasing

A command that works in a workspace (`bootstrap`, `build`, `run`, `test`, `typecheck`, `check`, `watch`, `package`, `gate`, and the `furnace` commands that deploy or compare) leases one for exactly as long as it runs:

1. It takes a free workspace on the project's pin, chosen by what the command needs (below).
2. It materializes the checkout into it, and runs the [setup steps](#workspace-setup) the workspace still owes.
3. It runs. `watch` holds its workspace until you stop it. A compile that `build`, `run` or `test` starts while the host's compile locks are taken gives the workspace back while it waits for them ([Host locks](#host-locks)).
4. It releases the workspace. The lease is a lock under `~/.fireforge/locks/`, so a command that dies gives its workspace back by dying.

Which workspace a command takes depends on whether it needs a build:

| The command                                                                                        | Takes, in this order                                                                               |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| needs a build: `build`, `run`, `test`, `watch`, `package`, `gate`, and `furnace` except `validate` | a built workspace, then one that is not built yet. Never a static one                              |
| reads only the source: `typecheck`, `check`, `bootstrap`, `furnace validate`                       | a static workspace, then one that is not built yet, then a built one (cloned first when it can be) |

Within each step of that order a checkout returns to the workspace it used last (its object directory is warm for this source, so builds are incremental), then takes the one that was idle longest. The `check` a gate runs is part of the gate and runs in the gate's workspace.

A gate is the one command that can hold more than one workspace. For its negative controls it leases further built workspaces of the pin that are free at that moment, up to `gate.controlWorkers` in all, each as any command leases one but without waiting: a workspace an earlier waiter could use is left to that waiter, and a gate that gets none runs its controls in turn in its own, unless `gate --wait-workers` has it wait in the line for them ([gate.md](gate.md#lanes-in-several-workspaces)). Each is materialized like any lease and released when the controls are done ([gate.md](gate.md#controls-in-several-workspaces)). With `gate.laneWorkers` above 1 it leases further built workspaces the same way for its lanes, stress runs and native test entries, up to that many in all, and releases them when the last of those has ended, before the controls lease theirs ([gate.md](gate.md#lanes-in-several-workspaces)). A further workspace works for a gate only when its engine, prepared and built, is the same tree as the gate's own workspace holds after its build. A second built workspace (`fireforge workspace add <name> --build`) is what lets the lanes and the controls of a gate run side by side. `workspace list` shows every workspace a gate holds as leased by it.

`--workspace <name>` picks a specific workspace. A workspace on another pin is refused; a patch-mode project refuses `--workspace`.

Commands that only read owned changes (`status`, `verify`, `lint`, `export`) take no workspace: they read `src/` and the pristine repository directly.

## Workspace setup

Some commands read tools from inside the engine, such as an ESLint step that needs the engine's `node_modules`. `workspace.setup` in `fireforge.json` declares what every workspace's engine needs before a command works in it:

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

After the checkout is materialized, on every lease and in both modes, each step that the workspace has not run yet runs once, in declared order, in the engine directory, with `FIREFORGE_ENGINE` and `FIREFORGE_PROJECT_ROOT` set. The workspace records each step that exits 0. A step runs again when its `command` changes or when the content of one of its `inputs` (engine-relative files) differs from what it last ran on, so a new lock file reinstalls. Each step is judged right before it would run, after the steps declared before it: a step whose input an earlier step writes runs in the same lease. The inputs are read from the engine as the checkout was materialized into it, before components are deployed, so a file a component deployment writes is not a useful input. `timeout` is the seconds a step may take (default 1800).

- A step that fails, or runs past its timeout, stops the command before its work with `workspace-setup-failed` (exit 14), naming the step and the end of its output. The workspace was not ready, which says nothing about the project: a `check` does not report it as a red step. The step runs again on the next lease.
- A workspace cloned from one that is set up is set up: the clone carries the record and what the steps installed.
- `workspace repair` forgets the record, so the steps run again on the next lease.
- A step should write only what the engine's ignore rules cover, as `node_modules` is. A file it writes elsewhere in the engine counts as a change to the engine: it makes the build stale, and at a path the project owns it is drift.

## Waiting

When no workspace the command can use is free, it waits, naming the holders and, when others wait too, its place among them:

```
Waiting for a free workspace ("w1" by PID 41822 (checkout=/Users/me/mybrowser-sidebar, command=build)), 2nd of 3 waiting: 5s of up to 2h 00m.
```

The wait is first come, first served among the commands waiting for a workspace of the same pin. A command takes a workspace that came free only when no command that began waiting earlier could use that workspace. A command that named another workspace with `--workspace`, one that needs a build while the free workspace is static, or a gate waiting for a further built workspace (`gate --wait-workers`) while the free one is not built or is one the gate left out, does not hold up the commands behind it. A waiter that was killed leaves the line at once; one that is stopped is passed over after half a minute and keeps its place: from the moment it runs again it stands before everyone who began waiting after it. Reading the line and trying for a workspace are one turn that one command at a time takes, and a command that finds nothing lines up within that turn, so the order holds when several commands arrive in the same moment. What a command learned about a workspace before it held the lease (its Firefox, whether it is static) is checked again once it holds it.

The same applies to every other lock a command needs (the engine lock in patch mode, the display, a build slot, the one creation of a workspace at a time, and the lock `config set`, `override` and `restore` write under). The default wait is two hours, long enough for the build holding it to finish. Change it per command or per shell:

```sh
npx fireforge build --wait-lock 600
export FIREFORGE_WAIT_LOCK=0
```

`--wait-lock 0` fails at once instead of waiting. A wait that expires exits 15 (`lock-timeout`) and the work never started. Ctrl+C stops a wait.

A script that coordinates sessions reads the same state from `fireforge workspace list --json` ([machine-output.md](machine-output.md#workspace)) instead of the text: for each workspace whether it is leased and by which PID, checkout and command since when, which commands wait for a workspace and in what order, what each built workspace's last build was made from, and who holds the display, the build slots, the quiet lock and the browser slots. Reading takes no lock and changes none. `workspace list` prints the waiters as `waiting <n>` rows after the workspaces.

## Host locks

Four locks are shared by every project and checkout on the host, in both modes:

- **display**: one browser window at a time. `run` without `--headless`, `test --headed`, and headed gate lanes and smoke starts hold it, so two sessions do not fight over focus.
- **build**: a counting lock on compiles. By default one compile runs at a time on the host; raise it in `~/.fireforge/host.json`:

```json
{ "buildSlots": 2 }
```

- **quiet**: keeps compiles away from a test run that times itself. Every compile holds it while `mach build` runs, shared with other compiles; a gate lane declared `"quiet": true` holds it against every compile, so it waits for the compiles under way and a compile that starts meanwhile waits for it; the quiet lanes of one gate share that hold ([gate.md](gate.md#quiet-lanes)).

- **browsers**: a counting lock on test browsers, taken only on a host that sets a budget:

```json
{ "browserSlots": 5 }
```

Without `browserSlots` nothing counts browsers and no command waits for another's. With it, every browser a test run has at work holds one slot: one for a `fireforge test`, a control or a gate lane that runs one harness at a time, one per chunk for a run spread over browsers ([testing.md](testing.md#several-browsers-at-once)), and one for the process of a native test run. An xpcshell invocation counts as one, though its harness runs several shells. A browser that finds no slot free waits for one, in line with the browsers of every other command, holding its workspace but neither the display nor a port; the wait is bounded by `--wait-lock` and ends in `lock-timeout` (exit 15). A gate lane declared `"quiet": true` takes every host browser slot besides the quiet lock: it waits for other commands' browsers at work, keeps other commands out while it runs, and paces its own browsers through an in-process pool bounded by `browserSlots` ([gate.md](gate.md#quiet-lanes)). `fireforge run`, a smoke start of the gate and `watch` take no slot.

A compile is any build but a UI build (`mach build faster`, which `build --ui` and the build a `test` starts for front-end changes run): a UI build takes neither lock and runs at once, also beside a quiet lane. A compile takes the quiet lock first and a build slot second, so one that waits for a quiet lane holds no slot another compile could use meanwhile. When the two are not free at once, a compile that `build`, `run` or `test` starts gives its workspace back while it waits, so another command can lease the workspace meanwhile: once it holds both locks it takes the workspace again if it is free, brings it back to the checkout as a lease does, and decides the build anew; if another command holds the workspace then, it lets both locks go and waits for the workspace alone, then for the locks. A workspace that holds a change only the command can undo (a negative control's mutation) is kept, and the compile waits for the locks with it; so does a gate's build, a patch-mode engine and the compile of `package --release` or a gtest variant.

`host.json` also takes `releaseSecrets`, an absolute directory holding the secret files a release build reads ([configuration.md](configuration.md#build)), `keepAwake`, which says whether `gate` and `test` hold the host awake while they work ([gate.md](gate.md#a-host-that-sleeps-or-loses-its-network)), the pool's limits `staticWorkspaces`, `maxWorkspaces` and `minFreeGb` ([Limits](#limits)), and how long test run logs and gate runs are kept (`keepRunsHours`, `keepTestRuns`, `keepGateRuns`; [configuration.md](configuration.md#host-configuration)). Every checkout on the host should use the same FireForge: a version that does not know `browserSlots` ignores it with a warning and takes no slot for its browsers.

## Host state

Everything FireForge keeps per host lives under `~/.fireforge`, or under `$FIREFORGE_HOME` when that is set:

| Path          | Holds                                                                                                |
| ------------- | ---------------------------------------------------------------------------------------------------- |
| `pristine/`   | One bare repository per pin (`pristine/firefox-esr-140.9.0esr/`), the archive imported as one commit |
| `workspaces/` | The pool                                                                                             |
| `locks/`      | The display, build and workspace locks, and the line of commands waiting for a workspace             |
| `cache/`      | Downloaded and verified source archives                                                              |
| `scenes/`     | The screenshots of the commits verified last, per repository and lane ([gate.md](gate.md#scenes))    |
| `host.json`   | The host configuration ([configuration.md](configuration.md#host-configuration))                     |

Project state lives under `.fireforge/` in each checkout and is never committed: `state.json`, the gate's results and artifacts, the type-check cache, and in patch mode the engine lock, the build baseline and the test run logs.

### Several FireForge versions on one host

Every checkout runs the FireForge its own `package.json` pins, and all of them read and write the one host state. Use the same version in every checkout of a host: a newer FireForge may write something an older one does not know. Where versions do meet, one version's state does not stop another's commands:

- **A workspace whose record this FireForge cannot read** (a key it does not know, a value it does not accept, a damaged file) is left out of everything a command chooses from. It is never leased, never cloned, and does not count against `staticWorkspaces` or `maxWorkspaces`. `workspace list` shows it as `unreadable` with the reason, `fireforge doctor` warns about it, and a command that passes it over says so once. A command that names it with `--workspace` is refused (`workspace-unreadable`). When the pool holds nothing else a command can use, the command stops with the same refusal instead of creating a further workspace beside it.
- **`workspace remove <name>`** deletes such a workspace by its name, whatever its record holds. **`workspace repair <name>`** keeps it: besides what a repair always does, it rewrites the record with the Firefox, the pristine commit and the keys this version knows, drops the rest and names what it dropped. What another version meant by a dropped key is lost with it. A record that does not say which commit the engine holds cannot be repaired, only removed.
- **A build record this FireForge cannot read** is no record: the workspace stays usable, its build counts as stale, and the next build is a full one, which replaces the record. The records of setup steps and of the last green test run are treated the same way: the step runs again, the tests run again.
- **`host.json`**: a key this FireForge does not know is ignored, with one warning that names it. A key it knows must hold a valid value.
- **The record of a pristine repository**: a key this FireForge does not know is let through; the commit and the archive's digest it holds are read and checked as always.
- **Locks and the waiting line**: a holder or a waiter whose record carries a field this version does not know is still told alive from gone and keeps its lock or its place. A holder whose record cannot be read at all keeps the lock until someone removes the record by hand; it is never taken to be gone.

To tell whether an engine's working tree changed, FireForge snapshots it as a git tree, from a capture index it keeps in the engine's git directory (`.git/fireforge/capture-index.<tree>`, one file for the tree HEAD holds). The index carries git's stat records for every file, so a snapshot of a Firefox checkout reads only what changed. It is a cache beside the repository's own index, which a snapshot never changes: removing it, or moving HEAD, makes the next snapshot build it again, and the tree it records is the same either way.

What is recorded about the files a workspace's engine holds (what was materialized into it, which components were deployed) is not guessed at: a command that cannot read that record stops and names the repair, `fireforge workspace repair <name>`.

### Disk use

A built workspace takes tens of gigabytes; the pool is usually the largest thing on the disk. To reclaim space:

- `fireforge workspace renew` for the workspaces on a Firefox the project left ([Renewing after a Firefox move](#renewing-after-a-firefox-move)); `workspace list` marks them `old`.
- `fireforge workspace remove <name>` for workspaces you do not need, and `fireforge workspace remove --for <label>` for the ones a finished round of work asked for.
- `fireforge worktree clear` for the worktrees whose work has landed ([Clearing landed worktrees](#clearing-landed-worktrees)).
- A static workspace takes almost nothing while its engine equals the one it was cloned from; it grows by the files that differ.
- Each engine keeps one index file for the snapshot code at `<git-dir>/fireforge/capture-index.<tree>`, about 70 MB for a Firefox checkout; it goes with the workspace.
- A pin's pristine repository and its cached archive are needed only while a project builds on that pin; `fireforge download` recreates them. `workspace renew` removes the pristine repository with the last workspace it served.
- A pristine repository is used only while what was recorded at its import meets the project's pin: the archive's digest equal to `firefox.sha256` when one is set, and a verified digest unless `firefox.allowUnverifiedDownload` is set. Commands that read it otherwise stop with `pristine-unsatisfied`; `fireforge download` verifies the source again (from the cached archive when this host still has it) and updates the record. A record that holds no digest of the archive does not meet a pin that sets `firefox.sha256`.
- `scenes/` holds the screenshots of the three commits verified last for each repository and gate lane that declares scenes ([gate.md](gate.md#the-baseline)), as copy-on-write clones where the file system makes them. A directory in it can be deleted at any time: the lanes of that repository then have no baseline until a gate ends verified again.
- `fireforge doctor` reports free disk space and how fast the host runs git.

## When a workspace reports drift

A workspace belongs to FireForge. When a file inside one was changed by something else, materialization stops with `materialize-drift`, lists the files, and names the repair:

```
error[materialize-drift]: Engine files changed outside FireForge; materialization would overwrite them:
  browser/base/content/browser.js
hint: Save anything you need from /Users/me/.fireforge/workspaces/w1/engine, then run "fireforge workspace repair w1" and retry.
```

Copy anything you want to keep into `src/`, then:

```sh
npx fireforge workspace repair w1
```

The build stays, so the next build is incremental. The same repair answers `journal-conflict` and `materialize-pin-mismatch`.

A negative control's mutation that a killed command left applied is not drift: the next command that takes the workspace puts the engine back first, from the journal the control kept ([testing.md](testing.md#negative-controls)). It reports `journal-conflict` only when a file the control wrote was edited since. A component deployment that a killed command left half made is undone the same way, before materialization, with one line saying so; when a file it wrote was edited since, the `journal-conflict` names the journal and `fireforge doctor --recover` beside the repair.

## Landing parallel work

`refs/fireforge/verified`, `refs/fireforge/deep` and the acceptance refs are shared by every worktree of the repository, and `refs/fireforge/verified` moves by compare-and-swap, fast-forward only. A gate that can move it waits for the gate running from another worktree, in arrival order, and is then judged against where that gate left the ref; `--allow-concurrent` goes ahead beside it instead, and a running gate whose commit a move left behind starts no further entry and ends `gate-ref-moved` ([gate.md](gate.md#gates-in-several-worktrees)). So parallel sessions divide the work instead of each gating its own branch to the end:

- Builders work in their own worktrees and take feedback from `check`, `test` and `gate --lane <id>`, which run on the working tree, record no gate result and never move the ref ([gate.md](gate.md#feedback-runs)).
- One integrating session merges the branches into the commit that is to land and runs the full `fireforge gate` on the merged result. A pass moves `refs/fireforge/verified` to that commit.
- A gate that is running from any worktree of the repository shows in `fireforge gate status`, with the checkout it runs from; a second `gate` on the same commit waits for it instead of repeating it ([gate.md](gate.md#a-gate-that-outlives-its-session)), and a gate of another commit waits for it as well.

A session that must know who holds what reads `fireforge workspace list --json` instead of parsing text: each workspace's lease (PID, checkout, command, since when) and the holders of the display and the build slots ([machine-output.md](machine-output.md#workspace)).

### Seeing every worktree

```sh
npx fireforge worktree list
```

```
  /Users/me/mybrowser          main     1f0c9a7d52e3  landed   clean  idle
* /Users/me/mybrowser-sidebar  sidebar  8b21e06f4c9a  2 ahead  dirty  running gate PID 41822 (w1, on lane:sidebar, 3 of 9)
  /Users/me/mybrowser-toolbar  toolbar  1f0c9a7d52e3  landed   clean  idle
```

`worktree list` shows one row per git worktree of the repository, with `*` on the one the command ran in:

- **landed** means the worktree's HEAD is the verified commit or an ancestor of it, so every commit it holds is part of what was verified. Otherwise the row says how many of its commits the verified commit does not hold (`2 ahead`), or `nothing verified` before the first passing gate.
- **clean** or **dirty** is the working tree against its HEAD, judged as the gate judges it. A worktree whose directory is gone reads `missing`.
- **running** names the FireForge commands running from that worktree, read from the pool leases, the display and build locks and the worktree's own gate locks: the command, its PID, the workspace it leases, and for a gate the entry it is on.

It takes no lock and removes nothing. A session reads it before it starts a gate, to see whether another worktree's gate or test is under way, and after work has landed, to see which worktrees hold nothing that is not verified: a row that is `landed`, `clean` and `idle` holds no commit that is not verified, no change git reports and no running command; what git ignores there (build output, scratch files) is not looked at. `--json` gives the same as data ([machine-output.md](machine-output.md#worktree)).

### Clearing landed worktrees

Each parallel session leaves a worktree and a branch behind. Once the branch is part of the default branch, neither holds anything the repository does not have elsewhere:

```sh
npx fireforge worktree clear --dry-run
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

Landed work is measured against the repository's **default branch**: the local branch that the remote `origin` names as its head, else `main`, else `master`. `worktree list` measures against the verified commit instead, so a row it calls `landed` is removed here only once the default branch holds its commit too. A repository with none of those branches is refused (`worktree-no-default-branch`).

A worktree is removed only when all of this holds:

- It is not the main checkout, not the one the command runs in, and not the one that has the default branch checked out.
- A branch is checked out in it. A detached worktree stays.
- It has no rebase, bisect, merge, cherry-pick or revert under way, read from the state files in its own git directory (`rebase-merge/`, `rebase-apply/`, `BISECT_START`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`). A worktree in a rebase shows as detached in `git worktree list`; it stays whatever its HEAD is.
- Its working tree is clean, judged as `worktree list` judges it: no modified, staged or untracked file. Files git ignores do not count, and go with the directory.
- Its HEAD is the tip of the default branch or an ancestor of it. Otherwise the row says how many commits it is ahead.
- It is idle: no FireForge command runs from it or leases a workspace for it (as `worktree list` shows), and no process names a path inside it on its command line. Windows has no process listing FireForge reads, so the last part is not judged there.
- It holds no `engine/` checkout of a patch-mode project: git does not see edits inside an engine from the project's repository.
- Nothing used it within `--idle-for` (default `24h`; a number with `s`, `m`, `h` or `d`, such as `30m` or `7d`).
- It is not locked with `git worktree lock`, and its directory exists.
- No other worktree of the repository lies inside its directory: removing it would take that one along.

When a worktree was last used is the newest of three records:

| Record                                                        | Changes when                                                                                        |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| The modification times in the worktree's `.fireforge/`        | A FireForge command there wrote state: `state.json`, gate results and locks, caches                 |
| The time of the last lease the pool records for that checkout | A command there leased a workspace (`last used by` in `workspace list`, `lessee.at` in `--json`)    |
| The modification times of git's own files for the worktree    | A commit, a checkout, a staging or a `git status` there (`HEAD`, `index`, `ORIG_HEAD`, `logs/HEAD`) |

`.fireforge/` is read as the directory, its entries and theirs, and the pool keeps only the last lessee of each workspace, so either can miss a use. Git's files cover a worktree no FireForge command ran in, a newly added one included. A command that takes no workspace and writes no state, such as `status`, leaves no record of its own. A worktree for which no record can be read stays.

Immediately before each removal the worktree is judged again from what it is by then: its branch, HEAD, working tree, the default branch (its name and its tip, read again), the FireForge commands and the processes. It is removed only when it is still eligible at the same HEAD; one whose branch or commit moved meanwhile stays, as `changed`. No lock covers the moments between that judgement and git's removal, since commands lock a workspace, a gate slot or an engine rather than the checkout. The removal is `git worktree remove` without `--force`, so git also refuses one that became dirty or locked in those moments. Then branches are deleted:

- the branch of each worktree that was removed, and
- every other local branch that no worktree has checked out,

each only when its tip is the default branch's tip or an ancestor of it, whatever its upstream says. A branch that a rebase or a bisect of a worktree works on (the state files name it, though the worktree then shows a detached HEAD) stays as `in-use`, with the worktree and the operation. The default branch is read again (name and tip) right before each deletion, and the branch is judged against it as it is then; the deletion is one ref transaction that verifies the default branch's tip and the branch's tip together, so a default branch that was reset meanwhile, or a branch that moved, keeps the branch (`ahead`, or `failed` when the reset came after the judgement). The commit shown is the one deleted. The default branch and remote branches are never touched.

Everything that stays is listed with what keeps it. A refusal of git is reported for that worktree or branch (`failed`, with git's reason) and does not stop the rest, and the command still exits 0. `--dry-run` prints the same lists as what would be removed and what would be left, and changes nothing. `--json` gives both lists ([machine-output.md](machine-output.md#worktree)).

`worktree.clear` in `fireforge.json` says when this runs:

| Value        | Clears                                                                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manual`     | The default: only when you run `fireforge worktree clear`                                                                                                                                                                |
| `after-gate` | Also as the last step of a full `fireforge gate` that ends `verified`, with the same rules and the 24-hour idle window. The gate prints what was removed; whatever happens in this step, its verdict and exit code stand |

## Worked example: two sessions

Two pieces of work on one host with two workspaces.

```sh
cd ~/mybrowser
npx fireforge build                    # creates and builds w1 on an empty host
npx fireforge workspace add w2         # the first build in w2 is a full build
git worktree add ../mybrowser-sidebar -b sidebar
git worktree add ../mybrowser-toolbar -b toolbar
```

Terminal 1:

```sh
cd ~/mybrowser-sidebar
npx fireforge override browser/base/content/browser-sidebar.js
$EDITOR src/browser/base/content/browser-sidebar.js
npx fireforge build --ui               # leases w1 or w2, materializes, builds
npx fireforge test browser/base/content/test/sidebar/
```

Terminal 2, at the same time:

```sh
cd ~/mybrowser-toolbar
$EDITOR src/browser/themes/shared/mybrowser-toolbar.css
npx fireforge build --ui               # leases the other workspace
npx fireforge run                      # waits for the display while terminal 1's headed test holds it
```

Each build leases a built workspace that is free and prefers the one its checkout used last, so each worktree keeps returning to its own warm object directory. With `buildSlots` at 1 the two compiles take turns; the rest runs side by side. A `check` or `typecheck` in either worktree works in a static workspace and waits for neither build. A third worktree's build would wait for a free workspace, in line behind whoever asked first, until one is released or you add `w3`.

When both branches are merged, the merge driver resolves two first touches of the same upstream file against its pristine blob ([source-workflow.md](source-workflow.md#the-merge-driver)).
