<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Migrating

`fireforge migrate` brings a project written by the previous FireForge format to the current one, in place, in either mode. `fireforge migrate --to-source` converts a patch-mode project to source mode ([Converting to source mode](#converting-to-source-mode)). What a release changed and what it asks you to do by hand is under its "Upgrading from" heading in [`../CHANGELOG.md`](../CHANGELOG.md).

## Upgrading a project

1. With the FireForge the project uses now, finish what is under way: a paused import or rebase in patch mode, every running command in source mode. Then commit everything. The upgrade needs a committed tree, because git is its undo; a file that only your global git ignore file excludes does not count.
2. Install the new FireForge, in every checkout on the host at once:

   ```sh
   npm install --save-dev @hominis/fireforge@<version>
   ```

3. Upgrade:

   ```sh
   npx fireforge migrate
   ```

   In one transaction it rewrites the `fireforge.json` keys of the previous format, keeping the layout of everything it does not change, deletes `MOZ_OBJDIR` lines from `configs/*.mozconfig`, and in source mode rewrites the override records, the merge driver named in `<source.root>/.gitattributes` and the old waiver and policy files. It installs the merge driver in the repository's git configuration and ends by running `verify`. A source-mode project needs its pin's pristine repository for this; `migrate` downloads the pin when the host lacks it. A project already in the current format is left alone.

## What blocks an upgrade

Nothing is written when the upgrade stops:

- `migrate-needs-clean-tree` (exit 4): the project has uncommitted changes, or is not in a git repository. Commit, then run `migrate` again.
- `migrate-blocked` (exit 2): a key or file needs a decision only you can make, such as a smoke start argument with no structured equivalent, an extra step that ran in another directory, or a key no FireForge version knows. Each is named with what to do. Change each one, commit, and run `migrate` again.

Until a project is upgraded, every command that loads it refuses a `fireforge.json` key that no longer exists (exit 2) and names the nearest known key.

## What to review

`migrate` prints every key it converted and every key or file it removed, each with the reason; nothing is dropped unnamed. Two lists need you:

- **For you to check or decide.** What was not carried over, each with the choice. A waiver that covered some files of a Furnace component and not others is one: `migrate` prints the `patchLint.waivers` entry that would waive the whole component; add it, or fix what `lint` then reports.
- **Left for you.** What lies outside the project, such as git configuration other checkouts still use.

`--json` gives the same lists ([machine-output.md](machine-output.md#migrate)). Review the change before you commit it; `git checkout .` undoes an upgrade that is not committed:

```sh
git diff
```

## Verifying

`migrate` ends with `verify` and fails when it finds a problem. Then check and commit:

```sh
npx fireforge status
npx fireforge lint
npx fireforge build
git add -A && git commit -m "Upgrade FireForge"
```

`fireforge gate` on the committed upgrade runs the project's whole judgement ([gate.md](gate.md)).

## Converting to source mode

`fireforge migrate --to-source` converts a committed patch-mode project in place. [patch-workflow.md](patch-workflow.md#moving-to-source-mode) describes what it writes and what it refuses, and [source-workflow.md](source-workflow.md) continues from there.
