<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Upgrading FireForge

What each FireForge release changed and any manual steps it requires are listed under its "Upgrading from" heading in [`../CHANGELOG.md`](../CHANGELOG.md).

> The pre-0.64 automatic `fireforge migrate` upgrader (including `migrate --to-source`) was removed in 0.65.0. To upgrade a repository still on a pre-0.64 layout, upgrade to `0.64.0` first, run `fireforge migrate` there, and then update to `0.65.0`+.

## Upgrading a project

1. Finish any running commands across checkouts of the repository and commit pending changes.
2. Install the new FireForge version in every checkout on the host at once:

   ```sh
   npm install --save-dev @hominis/fireforge@<version>
   ```

3. Apply any manual configuration updates noted under "Upgrading from" in [`../CHANGELOG.md`](../CHANGELOG.md).
4. Verify the project before committing:

   ```sh
   npx fireforge verify
   npx fireforge status
   npx fireforge lint
   npx fireforge build
   git add -A && git commit -m "Upgrade FireForge"
   ```

`fireforge gate` on the committed upgrade runs the project's whole judgement ([gate.md](gate.md)).
