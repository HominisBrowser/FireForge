// SPDX-License-Identifier: EUPL-1.2
/**
 * Whether stdin and stdout are both interactive terminals.
 * At runtime `isTTY` is `true` or absent, never `false`, hence the comparison.
 */
export function isInteractive(): boolean {
  const stdin = process.stdin.isTTY as boolean | undefined;
  const stdout = process.stdout.isTTY as boolean | undefined;
  return stdin === true && stdout === true;
}
