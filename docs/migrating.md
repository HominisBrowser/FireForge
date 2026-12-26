<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Upgrading FireForge

1. Commit your changes, and let running commands end.
2. Install the new version in every checkout on the host. They share state, so [they should all use one version](workspaces.md#several-fireforge-versions-on-one-host).

   ```sh
   npm install --save-dev @hominis/fireforge@<version>
   ```

3. Read [`../CHANGELOG.md`](../CHANGELOG.md) from your old version to the new one. Do the steps marked "When upgrading" or "Upgrading from".
4. Check the project, then commit:

   ```sh
   npx fireforge doctor
   npx fireforge check
   npx fireforge build
   git add -A && git commit -m "Upgrade FireForge"
   ```

If the project uses `fireforge gate`, run it on the commit.
