// SPDX-License-Identifier: EUPL-1.2
/**
 * The conditions of a test manifest (`skip-if`, `run-if`), read as Firefox's
 * `manifestparser` reads them: identifiers, strings, integers, `true` and
 * `false`, joined by `!`, comparisons, `&&`, `||` and parentheses.
 *
 * The harness knows more about the machine than a build records, such as the
 * version of the system. A condition that turns on something unknown here has
 * no answer, and the harness is left to judge it.
 */

/** What a name in a condition can stand for. */
export type ConditionValue = string | number | boolean;

const TOKEN =
  /\s*(?:([A-Za-z_]\w*)|([0-9]+)|"([^"]*)"|'([^']*)'|(==|!=|<=|>=|&&|\|\||[<>!()]))\s*/y;

type Token = { operator: string } | { value: ConditionValue | undefined };

/** How tightly an operator binds; a higher one is applied first. */
const BINDING: Readonly<Record<string, number>> = {
  '||': 1,
  '&&': 2,
  '==': 3,
  '!=': 3,
  '<': 3,
  '>': 3,
  '<=': 3,
  '>=': 3,
};

function tokenize(text: string, values: ReadonlyMap<string, ConditionValue>): Token[] | undefined {
  const tokens: Token[] = [];
  for (let at = 0; at < text.length; at = TOKEN.lastIndex) {
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(text);
    if (match === null) return undefined;
    const [, name, integer, double, single, operator] = match;
    if (operator !== undefined) tokens.push({ operator });
    else if (integer !== undefined) tokens.push({ value: Number(integer) });
    else if (name === 'true' || name === 'false') tokens.push({ value: name === 'true' });
    else if (name !== undefined) tokens.push({ value: values.get(name) });
    else tokens.push({ value: double ?? single ?? '' });
  }
  return tokens;
}

/** As Python compares them: a truth value is the number 0 or 1. */
const comparable = (value: ConditionValue): string | number =>
  typeof value === 'boolean' ? Number(value) : value;

function compare(
  operator: string,
  left: ConditionValue,
  right: ConditionValue
): boolean | undefined {
  const [a, b] = [comparable(left), comparable(right)];
  if (operator === '==') return a === b;
  if (operator === '!=') return a !== b;
  // Python orders no string against a number, and the harness ends on it.
  if (typeof a !== typeof b) return undefined;
  if (operator === '<') return a < b;
  if (operator === '>') return a > b;
  return operator === '<=' ? a <= b : a >= b;
}

type Known = ConditionValue | undefined;

function apply(operator: string, left: Known, right: Known): Known {
  if (operator === '&&' || operator === '||') {
    // One side that decides does so whatever the other is.
    const decides = operator === '||';
    for (const side of [left, right]) {
      if (side !== undefined && Boolean(side) === decides) return decides;
    }
    return left === undefined || right === undefined ? undefined : !decides;
  }
  return left === undefined || right === undefined ? undefined : compare(operator, left, right);
}

class SyntaxProblem extends Error {}

/**
 * Whether a condition holds.
 *
 * @param text - One condition, such as `os == 'mac' && !debug`
 * @param values - What is known about the build, the machine and the run, by name
 * @returns Undefined when that depends on a name `values` lacks, or when the condition cannot be read
 */
export function conditionHolds(
  text: string,
  values: ReadonlyMap<string, ConditionValue>
): boolean | undefined {
  const tokens = tokenize(text, values);
  if (tokens === undefined) return undefined;
  let next = 0;
  const operand = (): Known => {
    const token = tokens[next++];
    if (token === undefined) throw new SyntaxProblem();
    if ('value' in token) return token.value;
    if (token.operator === '!') {
      const negated = operand();
      return negated === undefined ? undefined : !negated;
    }
    if (token.operator !== '(') throw new SyntaxProblem();
    const inner = expression(0);
    const close = tokens[next++];
    if (close === undefined || !('operator' in close) || close.operator !== ')') {
      throw new SyntaxProblem();
    }
    return inner;
  };
  const expression = (above: number): Known => {
    let left = operand();
    for (;;) {
      const token = tokens[next];
      if (token === undefined) return left;
      if (!('operator' in token)) throw new SyntaxProblem();
      const binding = BINDING[token.operator] ?? 0;
      if (binding <= above) return left;
      next += 1;
      left = apply(token.operator, left, expression(binding));
    }
  };
  try {
    const result = expression(0);
    if (next < tokens.length || result === undefined) return undefined;
    return Boolean(result);
  } catch (error: unknown) {
    if (error instanceof SyntaxProblem) return undefined;
    throw error;
  }
}
