#!/usr/bin/env node
// Module-state check (hosted plan v3, section 4.3 item S9, and section 6.1).
//
// Durable Objects of one class can share an isolate. A value that a module keeps at its top level is shared by every
// tenant in that isolate. So the modules that the hosted entry (src/hosted-entry.ts) reaches must not keep mutable
// state at module level. The file list comes from scripts/check-hosted-imports.mjs.
//
// Findings, at the top level of each module:
//   - a `let` or `var` declaration;
//   - a `const` that holds a class instance (`new X(...)`), except new RegExp without the g or y flag, and a
//     Map, Set, WeakMap, WeakSet or Array (those count as containers, below);
//   - a `const` that holds the result of an immediately called function expression (it can close over state);
//   - a `const` that holds a regular expression with the g or y flag (lastIndex is shared state);
//   - a `const` container (array literal, object literal, new Map, Set, WeakMap, WeakSet or Array) that code writes
//     to: an assignment, ++ or --, or delete on a property of it; a call of push, pop, shift, unshift, splice, sort,
//     reverse, fill, copyWithin, set, add, delete or clear on it (also through .get(...) of it); Object.assign,
//     Object.defineProperty, Object.setPrototypeOf or Reflect.set on it. The write is found in the same module and
//     in each reached module that imports the name (import { X }, import X for a default export, and
//     import * as ns). An import through a barrel is followed: export { X } from, export { X as Y } from,
//     export * from, and import { X } then export { X };
//   - `export default <expression>`: the same rules as a const (a container that code writes to through the default
//     import, a class instance, an IIFE or a g or y regular expression);
//   - a class with a static property that is not readonly, or a class static block. A static readonly property
//     that holds a container counts as a container ("H.cache"): a write such as H.cache.set(...) is a finding.
//     The same rules apply to a class expression that a top-level const holds (const H = class { ... });
//   - Object.freeze is shallow. A container inside Object.freeze({ ... }) or Object.freeze([ ... ]) counts as a
//     container of its own ("box.m"), also in nested Object.freeze calls: a write such as box.m.set(...) is a finding.
//     A member that names a top-level container of the same module (Object.freeze({ inner }) or { m: inner })
//     counts as that container: a write such as box.inner.set(...) is a finding;
//   - an expression statement (code that runs at load time and can write shared state);
//   - anywhere in a module: a write to globalThis, global, self or window.
// An allow comment on the line before or on the same line opts out, with a reason:
//   // module-state-ok: <reason>
//
// Limits (review new top-level state by hand as well):
//   - a write through an alias (const a = X; a.push(1)) or inside a function that receives the container as an
//     argument is not seen;
//   - a write through `this` in a static method (this.cache.set(...)), through a subclass name, or through the
//     inner name of a named class expression (const H = class Inner { ... }, then Inner.cache.set(...)) is not seen;
//   - export default (class { ... }) in parentheses is not checked as a class;
//   - a member of a frozen object that names an imported container (import { inner }, then Object.freeze({ inner }))
//     is not followed to the other module;
//   - a call result other than an IIFE is trusted, also Object.freeze of a value that is not a literal;
//   - export * as ns from "x", a dynamic import, a package import and a computed member name are not followed;
//   - an object literal property of a frozen object is checked one name at a time (box.m), not by a computed key.
//
// Usage: node scripts/check-module-state.mjs [--json] [entry ...]
// Default entry: src/hosted-entry.ts. Exit 1 on a finding.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { hostedSourceFiles, resolveRelative } from "./check-hosted-imports.mjs";

const ALLOW = /module-state-ok:\s*\S/;
const DEFAULT_ENTRY = "src/hosted-entry.ts";
const CONTAINER_CLASSES = new Set(["Map", "Set", "WeakMap", "WeakSet", "Array"]);
const MUTATORS = new Set(["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin", "set", "add", "delete", "clear"]);
const OBJECT_WRITERS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf"]);
const GLOBAL_NAMES = new Set(["globalThis", "global", "self", "window"]);

function unwrap(expr) {
  let e = expr;
  while (e && (ts.isAsExpression(e) || ts.isSatisfiesExpression?.(e) || ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression?.(e) || ts.isNonNullExpression(e))) e = e.expression;
  return e;
}

/** "container", "instance", "iife", "regex" or null for a const initializer. */
function initKind(init) {
  const e = unwrap(init);
  if (!e) return null;
  if (ts.isArrayLiteralExpression(e) || ts.isObjectLiteralExpression(e)) return { kind: "container", what: ts.isArrayLiteralExpression(e) ? "an array literal" : "an object literal" };
  if (ts.isRegularExpressionLiteral(e)) {
    const flags = e.text.slice(e.text.lastIndexOf("/") + 1);
    return /[gy]/.test(flags) ? { kind: "regex", what: "a regular expression with the g or y flag (lastIndex is shared state)" } : null;
  }
  if (ts.isNewExpression(e)) {
    const name = ts.isIdentifier(e.expression) ? e.expression.text : null;
    if (name === "RegExp") {
      const flags = e.arguments?.[1];
      if (flags === undefined || (ts.isStringLiteralLike(flags) && !/[gy]/.test(flags.text))) return null;
      return { kind: "regex", what: "new RegExp(...) with the g or y flag, or with flags that are not a literal" };
    }
    if (name && CONTAINER_CLASSES.has(name)) return { kind: "container", what: `new ${name}(...)` };
    return { kind: "instance", what: `a class instance (new ${name ?? "..."}(...))` };
  }
  if (ts.isCallExpression(e)) {
    const callee = unwrap(e.expression);
    if (callee && (ts.isFunctionExpression(callee) || ts.isArrowFunction(callee))) return { kind: "iife", what: "the result of an immediately called function, which can close over state" };
    // Object.freeze(x): a frozen value cannot be written at its top level.
    return null;
  }
  return null;
}

/** The argument of Object.freeze(x), or null. */
function frozenArgument(init) {
  const e = unwrap(init);
  if (!e || !ts.isCallExpression(e) || e.arguments.length !== 1) return null;
  const callee = unwrap(e.expression);
  if (!callee || !ts.isPropertyAccessExpression(callee) || callee.name.text !== "freeze") return null;
  const object = unwrap(callee.expression);
  return object && ts.isIdentifier(object) && object.text === "Object" ? unwrap(e.arguments[0]) : null;
}

/** The name of a literal member: a property name, a string key or an array index. */
function memberKey(name) {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier?.(name)) return name.text;
  return null;
}

/**
 * Registers the containers of one initializer under `key`: the value itself, or (inside Object.freeze, which is
 * shallow) each container member of the frozen literal as "key.member". Returns the kind for the other rules.
 */
function registerContainers(own, key, init, node, aliases) {
  const kind = init ? initKind(init) : null;
  if (kind?.kind === "container") { own.set(key, { node, what: kind.what }); return kind; }
  const frozen = init ? frozenArgument(init) : null;
  // A member that is a plain name ({ inner } or { m: inner }) is an alias. resolveAliases maps it to the container.
  const member = (memberKeyText, value) => {
    const e = unwrap(value);
    if (e && ts.isIdentifier(e) && aliases) aliases.push({ key: `${key}.${memberKeyText}`, local: e.text, node });
    else registerContainers(own, `${key}.${memberKeyText}`, value, node, aliases);
  };
  if (frozen && ts.isObjectLiteralExpression(frozen)) {
    for (const prop of frozen.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) { member(prop.name.text, prop.name); continue; }
      const name = ts.isPropertyAssignment(prop) ? memberKey(prop.name) : null;
      if (name !== null) member(name, prop.initializer);
    }
  } else if (frozen && ts.isArrayLiteralExpression(frozen)) {
    frozen.elements.forEach((element, index) => { if (!ts.isOmittedExpression(element) && !ts.isSpreadElement(element)) member(String(index), element); });
  }
  return kind;
}

/**
 * Registers each alias of a frozen member under its own key: "box.inner" holds what "inner" holds, and
 * "box.inner.m" what "inner.m" holds. Runs until nothing changes, so an alias of an alias is found too.
 */
function resolveAliases(own, aliases) {
  for (let changed = true; changed;) {
    changed = false;
    for (const alias of aliases) {
      for (const [k, entry] of [...own]) {
        if (k !== alias.local && !k.startsWith(`${alias.local}.`)) continue;
        const key = alias.key + k.slice(alias.local.length);
        if (own.has(key)) continue;
        own.set(key, { node: alias.node, what: `${entry.what} (the container "${k}")` });
        changed = true;
      }
    }
  }
}

/** The member names after the root of a write target: [a, b] for X.a.b, X.a.get(k).b and X["a"].b. */
function memberPath(expr) {
  const names = [];
  let e = unwrap(expr);
  for (;;) {
    if (!e) break;
    if (ts.isPropertyAccessExpression(e)) { names.unshift(e.name.text); e = unwrap(e.expression); }
    else if (ts.isElementAccessExpression(e)) {
      const arg = unwrap(e.argumentExpression);
      names.unshift(arg && (ts.isStringLiteralLike(arg) || ts.isNumericLiteral(arg)) ? arg.text : "[computed]");
      e = unwrap(e.expression);
    } else if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "get") e = unwrap(e.expression.expression);
    else break;
  }
  return names;
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function allowed(sourceFile, node) {
  const lines = sourceFile.getFullText().split("\n");
  const line = lineOf(sourceFile, node) - 1;
  return ALLOW.test(lines[line] ?? "") || ALLOW.test(lines[line - 1] ?? "");
}

/** The root identifier of a write target: X in X.a, X[0].b, X.get(k).c. */
function rootOf(expr) {
  let e = unwrap(expr);
  for (;;) {
    if (!e) return null;
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) e = unwrap(e.expression);
    else if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "get") e = unwrap(e.expression.expression);
    else break;
  }
  return e && ts.isIdentifier(e) ? e : null;
}

/** True when a property access or element access is the target (the base must be a member access, not the name itself). */
const isMember = (expr) => { const e = unwrap(expr); return !!e && (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)); };

const ASSIGNMENTS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken, ts.SyntaxKind.PercentEqualsToken, ts.SyntaxKind.AmpersandEqualsToken, ts.SyntaxKind.BarEqualsToken, ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanEqualsToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken]);

/**
 * Every write in a file: { root: Identifier, node, target, whole } for each write to a property of a named value.
 * whole: the call writes the target value itself (X.a.set(...), Object.assign(X.a, ...)). Otherwise the write
 * changes a member of the target (X.a.b = 1 writes X.a).
 */
function writesIn(sourceFile) {
  const writes = [];
  const visit = (node) => {
    if (ts.isBinaryExpression(node) && ASSIGNMENTS.has(node.operatorToken.kind) && isMember(node.left)) {
      const root = rootOf(node.left);
      if (root) writes.push({ root, node, target: node.left });
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) && isMember(node.operand)) {
      const root = rootOf(node.operand);
      if (root) writes.push({ root, node, target: node.operand });
    } else if (ts.isDeleteExpression(node)) {
      const root = rootOf(node.expression);
      if (root) writes.push({ root, node, target: node.expression });
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const target = unwrap(node.expression.expression);
      if (MUTATORS.has(method)) {
        const root = rootOf(target);
        if (root) writes.push({ root, node, target, whole: true });
      }
      if (target && ts.isIdentifier(target) && ((target.text === "Object" && OBJECT_WRITERS.has(method)) || (target.text === "Reflect" && (method === "set" || method === "defineProperty")))) {
        const root = node.arguments[0] ? rootOf(node.arguments[0]) : null;
        if (root) writes.push({ root, node, target: node.arguments[0], whole: true });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return writes;
}

/** True when `name` is declared again between the write and the file (a parameter or a local of that name). */
function shadowed(identifier) {
  const name = identifier.text;
  const declares = (decl) => {
    if (!decl) return false;
    if (ts.isIdentifier(decl)) return decl.text === name;
    if (ts.isObjectBindingPattern(decl) || ts.isArrayBindingPattern(decl)) return decl.elements.some((el) => !ts.isOmittedExpression(el) && declares(el.name));
    return false;
  };
  for (let p = identifier.parent; p && !ts.isSourceFile(p); p = p.parent) {
    if (ts.isFunctionLike(p) && p.parameters?.some((param) => declares(param.name))) return true;
    if ((ts.isBlock(p) || ts.isCaseBlock(p) || ts.isForStatement(p) || ts.isForOfStatement(p) || ts.isForInStatement(p)) && !ts.isSourceFile(p.parent)) {
      const statements = ts.isBlock(p) ? p.statements : ts.isCaseBlock(p) ? p.clauses.flatMap((c) => c.statements) : [];
      for (const st of statements) {
        if (ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => declares(d.name))) return true;
        if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name?.text === name) return true;
      }
      if ((ts.isForStatement(p) || ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer && ts.isVariableDeclarationList(p.initializer)
        && p.initializer.declarations.some((d) => declares(d.name))) return true;
    }
    if (ts.isCatchClause(p) && p.variableDeclaration && declares(p.variableDeclaration.name)) return true;
  }
  return false;
}

function parse(file, text) {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/**
 * The exported names of a file: { names: export name -> { local } or { from, name }, stars: [specifier] }.
 * `from` is a relative specifier of export ... from. `stars` holds each export * from.
 */
function exportsOf(sourceFile) {
  const names = new Map();
  const stars = [];
  for (const st of sourceFile.statements) {
    const mods = ts.getModifiers(st) ?? [];
    const exported = mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    if (exported && ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) names.set(d.name.text, { local: d.name.text });
    if (exported && (ts.isClassDeclaration(st) || ts.isFunctionDeclaration(st)) && st.name) names.set(isDefault ? "default" : st.name.text, { local: st.name.text });
    if (ts.isExportAssignment(st) && !st.isExportEquals) {
      const e = unwrap(st.expression);
      names.set("default", { local: e && ts.isIdentifier(e) ? e.text : "default" });
    }
    if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
      const from = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
      if (!st.exportClause) { if (from) stars.push(from); continue; }
      if (!ts.isNamedExports(st.exportClause)) continue; // export * as ns from "x": a limit.
      for (const el of st.exportClause.elements) {
        if (el.isTypeOnly) continue;
        const inner = (el.propertyName ?? el.name).text;
        names.set(el.name.text, from ? { from, name: inner } : { local: inner });
      }
    }
  }
  return { names, stars };
}

/** The imported names of a file: local name -> { file, name } (name "*" for a namespace import). Relative imports only. */
function importsOf(sourceFile, absFile, root) {
  const out = new Map();
  for (const st of sourceFile.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.moduleSpecifier.text.startsWith(".")) continue;
    const clause = st.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const target = resolveRelative(absFile, st.moduleSpecifier.text);
    if (!target) continue;
    const rel = path.relative(root, target).split(path.sep).join("/");
    if (clause.name) out.set(clause.name.text, { file: rel, name: "default" });
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) out.set(bindings.name.text, { file: rel, name: "*" });
    if (bindings && ts.isNamedImports(bindings)) for (const el of bindings.elements) if (!el.isTypeOnly) out.set(el.name.text, { file: rel, name: (el.propertyName ?? el.name).text });
  }
  return out;
}

/** Checks a set of files (paths from root). Returns the findings: { file, line, message }. */
export function checkFiles(files, { root = process.cwd() } = {}) {
  const findings = [];
  const parsed = new Map(files.map((file) => [file, parse(file, readFileSync(path.resolve(root, file), "utf8"))]));
  /** file -> local name -> { node, what } for each top-level const container. */
  const containers = new Map();
  const report = (file, sourceFile, node, message) => {
    if (allowed(sourceFile, node)) return;
    findings.push({ file, line: lineOf(sourceFile, node), message });
  };

  /** The rules for the members of a class declaration or of a class expression that a top-level const holds. */
  const checkClass = (file, sourceFile, own, cls, className, aliases) => {
    for (const member of cls.members) {
      if (ts.isClassStaticBlockDeclaration(member)) { report(file, sourceFile, member, `class "${className ?? "default"}" has a static block, which runs once for the isolate`); continue; }
      if (!ts.isPropertyDeclaration(member)) continue;
      const mods = ts.getModifiers(member) ?? [];
      if (!mods.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) continue;
      if (!mods.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword)) { report(file, sourceFile, member, `class "${className ?? "default"}" has a static property "${member.name.getText(sourceFile)}" that is not readonly`); continue; }
      // static readonly cache = new Map(): the name is fixed, the container is not. A write to it is a finding.
      const prop = memberKey(member.name);
      if (prop !== null && className && member.initializer) registerContainers(own, `${className}.${prop}`, member.initializer, member, aliases);
    }
  };

  for (const [file, sourceFile] of parsed) {
    const own = new Map();
    const aliases = [];
    containers.set(file, own);
    for (const st of sourceFile.statements) {
      if (ts.isVariableStatement(st)) {
        const flags = st.declarationList.flags;
        const isConst = (flags & ts.NodeFlags.Const) !== 0;
        for (const decl of st.declarationList.declarations) {
          const name = decl.name.getText(sourceFile);
          if (!isConst) { report(file, sourceFile, decl, `module-level "${(flags & ts.NodeFlags.Let) !== 0 ? "let" : "var"} ${name}" is mutable state`); continue; }
          const classExpression = decl.initializer ? unwrap(decl.initializer) : null;
          if (classExpression && ts.isClassExpression(classExpression)) {
            checkClass(file, sourceFile, own, classExpression, ts.isIdentifier(decl.name) ? decl.name.text : null, aliases);
            continue;
          }
          const kind = ts.isIdentifier(decl.name) ? registerContainers(own, decl.name.text, decl.initializer, decl, aliases) : (decl.initializer ? initKind(decl.initializer) : null);
          if (!kind || kind.kind === "container") continue;
          report(file, sourceFile, decl, `module-level const "${name}" holds ${kind.what}`);
        }
      } else if (ts.isClassDeclaration(st)) {
        const className = st.name?.text ?? ((ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ? "default" : null);
        checkClass(file, sourceFile, own, st, className, aliases);
      } else if (ts.isExportAssignment(st) && !st.isExportEquals) {
        // export default <expression>: the same rules as a const named "default". export default X names X.
        const e = unwrap(st.expression);
        if (e && ts.isIdentifier(e)) continue;
        const kind = registerContainers(own, "default", st.expression, st, aliases);
        if (kind && kind.kind !== "container") report(file, sourceFile, st, `the default export holds ${kind.what}`);
      } else if (ts.isExpressionStatement(st)) {
        report(file, sourceFile, st, "a top-level expression statement runs at load time and can write shared state");
      }
    }
    resolveAliases(own, aliases);
  }

  const reported = new Set();
  /** The container that a write in `ownerFile` changes: the longest registered key of name.path, or null. */
  const containerFor = (ownerFile, name, path) => {
    const own = containers.get(ownerFile);
    if (!own) return null;
    for (let i = path.length; i >= 0; i--) {
      const key = [name, ...path.slice(0, i)].join(".");
      if (own.has(key)) return key;
    }
    return null;
  };
  const flagWrite = (ownerFile, localName, path, write, writerFile, writerSource) => {
    const key = containerFor(ownerFile, localName, path);
    if (!key) return;
    const entry = containers.get(ownerFile).get(key);
    const id = `${ownerFile}#${key}`;
    if (reported.has(id)) return;
    const ownerSource = parsed.get(ownerFile);
    if (allowed(ownerSource, entry.node) || allowed(writerSource, write.node)) return;
    reported.add(id);
    findings.push({ file: ownerFile, line: lineOf(ownerSource, entry.node),
      message: `module-level const "${key}" holds ${entry.what}, and ${writerFile}:${lineOf(writerSource, write.node)} writes to it` });
  };

  const exportCache = new Map();
  const exportsFor = (file) => {
    if (!exportCache.has(file)) exportCache.set(file, exportsOf(parsed.get(file)));
    return exportCache.get(file);
  };
  const importCache = new Map();
  const importsFor = (file) => {
    if (!importCache.has(file)) importCache.set(file, importsOf(parsed.get(file), path.resolve(root, file), root));
    return importCache.get(file);
  };
  const relTarget = (fromFile, specifier) => {
    if (!specifier.startsWith(".")) return null;
    const target = resolveRelative(path.resolve(root, fromFile), specifier);
    return target ? path.relative(root, target).split(path.sep).join("/") : null;
  };
  /**
   * Follows an export through barrels to the file and local name that declare it: export { X } from,
   * export * from, and import { X } then export { X }. Returns { file, local } or null.
   */
  const resolveExport = (file, name, seen = new Set()) => {
    const key = `${file}#${name}`;
    if (seen.has(key) || !parsed.has(file)) return null;
    seen.add(key);
    const { names, stars } = exportsFor(file);
    const hit = names.get(name);
    if (hit?.from) {
      const target = relTarget(file, hit.from);
      return target ? resolveExport(target, hit.name, seen) : null;
    }
    if (hit) {
      const imported = importsFor(file).get(hit.local);
      if (imported && imported.name !== "*") return resolveExport(imported.file, imported.name, seen) ?? { file, local: hit.local };
      return { file, local: hit.local };
    }
    if (name === "default") return null; // export * does not pass on a default export.
    for (const star of stars) {
      const target = relTarget(file, star);
      const found = target ? resolveExport(target, name, seen) : null;
      if (found) return found;
    }
    return null;
  };

  for (const [file, sourceFile] of parsed) {
    const imports = importsFor(file);
    for (const write of writesIn(sourceFile)) {
      const name = write.root.text;
      if (shadowed(write.root)) continue;
      if (GLOBAL_NAMES.has(name)) { report(file, sourceFile, write.node, `writes to ${name}. A value written there is shared by every object in the isolate`); continue; }
      // The members from the root to the value that the write changes.
      const members = memberPath(write.target);
      if (!write.whole) members.pop();
      if (containerFor(file, name, members)) { flagWrite(file, name, members, write, file, sourceFile); continue; }
      const imported = imports.get(name);
      if (!imported || !parsed.has(imported.file)) continue;
      if (imported.name === "*") {
        // ns.X.push(...): the first member names the export.
        const [first, ...rest] = members;
        const found = first !== undefined ? resolveExport(imported.file, first) : null;
        if (found) flagWrite(found.file, found.local, rest, write, file, sourceFile);
      } else {
        const found = resolveExport(imported.file, imported.name);
        if (found) flagWrite(found.file, found.local, members, write, file, sourceFile);
      }
    }
  }
  return findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

export function run(argv, { root = process.cwd(), log = console.log, error = console.error } = {}) {
  const json = argv.includes("--json");
  const entries = argv.filter((arg) => !arg.startsWith("--"));
  const files = hostedSourceFiles(entries.length ? entries : [DEFAULT_ENTRY], { root }).filter((file) => /\.(c|m)?tsx?$/.test(file) && !file.endsWith(".d.ts"));
  if (!files.length) {
    error("check-module-state: no source files found. Refusing to pass with nothing checked.");
    return 1;
  }
  const findings = checkFiles(files, { root });
  if (json) {
    log(JSON.stringify({ files: files.length, findings }, null, 2));
    return findings.length ? 1 : 0;
  }
  if (findings.length) {
    for (const f of findings) error(`ERROR ${f.file}:${f.line}: ${f.message}`);
    error(`check-module-state: ${findings.length} finding(s). Move the state into the context, or add "module-state-ok: <reason>".`);
    return 1;
  }
  log(`check-module-state: OK, ${files.length} module(s) reached from the hosted entry checked`);
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  process.exitCode = run(process.argv.slice(2), { root: repoRoot });
}
