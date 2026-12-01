// Turns a check's "Calculate" expression (SNMP checks, calculated values)
// into code for the by-hand scripts: Perl for Linux/macOS, PowerShell for
// Windows. It reads the expression with the engine's own tokenizer and the
// same grammar and precedence as probes/expression.ts evaluateExpression,
// so the script works the value out exactly as Looksee does.
//
// Security: the expression is typed by a user and the output is code that
// runs on whoever pastes the script. The output is built only from: numbers
// the tokenizer has already parsed (re-printed by JavaScript, so never raw
// text), the operators + - * / % ^ and brackets, a fixed list of function
// names, and variable names that must be in the allowed list given by the
// caller (letters, digits and _ only). Anything else is an error, so no
// expression can call system(), backticks or any other command.

import { type Token, tokenize } from "../probes/expression.js";

// The functions an expression may call, with how many arguments each takes
// (the same list as probes/expression.ts FUNCTIONS).
const FUNCTIONS: Record<string, [number, number]> = { min: [1, 20], max: [1, 20], abs: [1, 1], round: [1, 2], floor: [1, 1], ceil: [1, 1], sqrt: [1, 1], log10: [1, 1] };

type Node = { k: "num"; v: number } | { k: "var"; v: string } | { k: "neg"; a: Node } | { k: "bin"; op: string; a: Node; b: Node } | { k: "fn"; f: string; args: Node[] };

/**
 * Parses an expression into a tree.
 *
 * @param text e.g. "used / size * 100"
 * @param names the variable names it may use
 * @throws Error with a readable message, like the engine's evaluator
 */
export function parseExpression(text: string, names: string[]): Node {
  if (text.length > 500) throw new Error("The expression is longer than 500 characters");
  const tokens: Token[] = tokenize(text);
  if (!tokens.length) throw new Error("The expression is empty");
  let pos = 0;
  let depth = 0;
  const peek = () => tokens.at(pos);
  const isOp = (v: string) => peek()?.kind === "op" && peek()!.value === v;
  const nest = <T>(f: () => T): T => {
    if (++depth > 30) throw new Error("The expression is nested too deeply");
    try {
      return f();
    } finally {
      depth--;
    }
  };
  // expression: term (+|- term)*
  const expression = (): Node =>
    nest(() => {
      let n = term();
      while (isOp("+") || isOp("-")) n = { k: "bin", op: String(tokens[pos++].value), a: n, b: term() };
      return n;
    });
  // term: unary (*|/|% unary)*
  const term = (): Node => {
    let n = unary();
    while (isOp("*") || isOp("/") || isOp("%")) n = { k: "bin", op: String(tokens[pos++].value), a: n, b: unary() };
    return n;
  };
  // unary: -unary | +unary | power
  const unary = (): Node =>
    nest(() => {
      if (isOp("-")) {
        pos++;
        return { k: "neg", a: unary() };
      }
      if (isOp("+")) {
        pos++;
        return unary();
      }
      return power();
    });
  // power: primary (^ unary)? — right-associative, binds tighter than unary minus on its left
  const power = (): Node => {
    const base = primary();
    if (isOp("^")) {
      pos++;
      return { k: "bin", op: "^", a: base, b: unary() };
    }
    return base;
  };
  const primary = (): Node => {
    const t = peek();
    if (!t) throw new Error("The expression ends too early");
    if (t.kind === "num") {
      pos++;
      return { k: "num", v: t.value };
    }
    if (t.kind === "name") {
      pos++;
      if (isOp("(")) {
        const arity = Object.hasOwn(FUNCTIONS, t.value) ? FUNCTIONS[t.value] : null;
        if (!arity) throw new Error(`Unknown function "${t.value}"`);
        pos++;
        const args: Node[] = [];
        if (!isOp(")")) {
          args.push(expression());
          while (isOp(",")) {
            pos++;
            args.push(expression());
          }
        }
        if (!isOp(")")) throw new Error('Expected ")"');
        pos++;
        if (args.length < arity[0] || args.length > arity[1]) throw new Error(`${t.value}() takes ${arity[0] === arity[1] ? arity[0] : `${arity[0]}-${arity[1]}`} argument(s)`);
        return { k: "fn", f: t.value, args };
      }
      if (!names.includes(t.value) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(t.value)) throw new Error(`Unknown name "${t.value}" (available: ${names.join(", ") || "none"})`);
      return { k: "var", v: t.value };
    }
    if (t.value === "(") {
      pos++;
      const n = expression();
      if (!isOp(")")) throw new Error('Expected ")"');
      pos++;
      return n;
    }
    throw new Error(`Unexpected "${t.value}"`);
  };
  const tree = expression();
  if (pos < tokens.length) throw new Error(`Unexpected "${tokens.at(pos)!.value}"`);
  return tree;
}

/** A number as code: always plain decimal/exponent text JavaScript printed itself. */
const numText = (v: number) => (Number.isFinite(v) ? String(v) : "0");

/**
 * Perl code for the expression, reading variables from the hash %v. Needs
 * the helper subs in PERL_EXPR_SUBS (division by zero and a non-finite
 * result die with a message, like the engine).
 */
export function toPerl(n: Node): string {
  switch (n.k) {
    case "num":
      return numText(n.v);
    case "var":
      return `$v{${n.v}}`;
    case "neg":
      return `(-${toPerl(n.a)})`;
    case "bin":
      return n.op === "^" ? `(${toPerl(n.a)} ** ${toPerl(n.b)})` : n.op === "/" ? `x_div(${toPerl(n.a)}, ${toPerl(n.b)})` : n.op === "%" ? `x_mod(${toPerl(n.a)}, ${toPerl(n.b)})` : `(${toPerl(n.a)} ${n.op} ${toPerl(n.b)})`;
    case "fn":
      return `x_${n.f}(${n.args.map(toPerl).join(", ")})`;
  }
}

/** Perl subs the generated code calls (round as JavaScript's Math.round: halves go up). */
export const PERL_EXPR_SUBS =
  'use POSIX (); sub x_div { die "Division by zero\\n" if $_[1] == 0; $_[0] / $_[1] } sub x_mod { die "Division by zero\\n" if $_[1] == 0; POSIX::fmod($_[0], $_[1]) } ' +
  "sub x_min { my $m = shift; for (@_) { $m = $_ if $_ < $m } $m } sub x_max { my $m = shift; for (@_) { $m = $_ if $_ > $m } $m } sub x_abs { abs $_[0] } " +
  "sub x_round { my $d = int($_[1] // 0); $d = 0 if $d < 0; $d = 10 if $d > 10; my $p = 10 ** $d; POSIX::floor($_[0] * $p + 0.5) / $p } sub x_floor { POSIX::floor($_[0]) } sub x_ceil { POSIX::ceil($_[0]) } " +
  'sub x_sqrt { die "Square root of a negative number\\n" if $_[0] < 0; sqrt $_[0] } sub x_log10 { die "log10 of a number that isn\'t positive\\n" if $_[0] <= 0; log($_[0]) / log(10) }';

/**
 * PowerShell code for the expression, reading variables from the hashtable
 * $v. Needs PS_EXPR_FUNCS. Every piece is wrapped in brackets, because the
 * functions are called command-style (X-Min a b) and PowerShell would read
 * an unbracketed [math]::Pow(...) argument as text.
 */
export function toPs(n: Node): string {
  switch (n.k) {
    case "num":
      return `([double]${numText(n.v)})`;
    case "var":
      return `([double]$v['${n.v}'])`;
    case "neg":
      return `(-${toPs(n.a)})`;
    case "bin":
      return n.op === "^" ? `([math]::Pow(${toPs(n.a)}, ${toPs(n.b)}))` : n.op === "/" ? `(X-Div ${toPs(n.a)} ${toPs(n.b)})` : n.op === "%" ? `(X-Mod ${toPs(n.a)} ${toPs(n.b)})` : `(${toPs(n.a)} ${n.op} ${toPs(n.b)})`;
    case "fn":
      return `(X-${n.f[0].toUpperCase()}${n.f.slice(1)} ${n.args.map(toPs).join(" ")})`;
  }
}

/** PowerShell functions the generated code calls. */
export const PS_EXPR_FUNCS = [
  "function X-Div([double]$a, [double]$b) { if ($b -eq 0) { throw 'Division by zero' }; $a / $b }",
  "function X-Mod([double]$a, [double]$b) { if ($b -eq 0) { throw 'Division by zero' }; $a - $b * [math]::Truncate($a / $b) }",
  "function X-Min { ($args | Measure-Object -Minimum).Minimum }",
  "function X-Max { ($args | Measure-Object -Maximum).Maximum }",
  "function X-Abs([double]$a) { [math]::Abs($a) }",
  "function X-Round([double]$a, [double]$d = 0) { $p = [math]::Pow(10, [math]::Min(10, [math]::Max(0, [math]::Truncate($d)))); [math]::Floor($a * $p + 0.5) / $p }",
  "function X-Floor([double]$a) { [math]::Floor($a) }",
  "function X-Ceil([double]$a) { [math]::Ceiling($a) }",
  "function X-Sqrt([double]$a) { if ($a -lt 0) { throw 'Square root of a negative number' }; [math]::Sqrt($a) }",
  "function X-Log10([double]$a) { if ($a -le 0) { throw \"log10 of a number that isn't positive\" }; [math]::Log10($a) }",
];
