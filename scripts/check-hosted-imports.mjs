#!/usr/bin/env node
// Hosted import check (hosted plan v3, section 4.3, item S2).
//
// It builds the static import graph from the hosted entry (src/hosted-entry.ts) and fails when the graph reaches a
// module that a Cloudflare Worker cannot load, or a module that holds local-only wiring.
//
// What counts as an edge:
//   - import ... from "x", import "x", export ... from "x", import x = require("x"), require("x") and import("x").
//   - A type-only import or export (import type, export type, or a named list where every name has "type") is
//     erased by the compiler, so it is not an edge. typeof import("x") in a type position is not an edge either.
//   - A relative specifier resolves to a TypeScript file under the repo (.js maps to .ts). A package specifier
//     resolves through node_modules and its package.json "exports" (conditions: import, node, default), and the
//     check follows the JavaScript files of the package too.
//   - A dynamic import with a specifier that is not a string literal fails the check: the graph cannot be known.
//
// What also fails, because it loads a module that the graph cannot see:
//   - the name getBuiltinModule or createRequire in any position: an identifier, a binding name (also in a
//     destructuring pattern), an import or export specifier, a property name, a string literal, and a string that
//     a concatenation (+ or a template) of visible literal pieces gives ("getBuilt" + "inModule"). So
//     process.getBuiltinModule(...), const { getBuiltinModule: g } = process, import { getBuiltinModule } from
//     "node:process" and Reflect.get(process, "getBuiltinModule") all fail.
//   - process read as a value (const p = process, f(process), { process }, Reflect.get(process, k)), also
//     globalThis.process (and global, self, window, module). Allowed: a property access with a literal name
//     (process.env, process["env"]) and typeof process. A computed member (process[k]) fails as well.
//   - require(...) whose argument is not one string literal, require used as a value (const r = require), and
//     require read from globalThis, global, self, window or module (const r = globalThis.require).
//
// Forbidden builtins and the allow list:
//   - A file that imports a FORBIDDEN_BUILTINS module fails, unless scripts/hosted-graph-allow.json lists that file
//     with that module. An entry covers only a direct import that the file uses itself: a re-export of a forbidden
//     builtin (export ... from "node:fs", export * as x from "fs", or import fs then export { fs }, export
//     default fs, export = fs) always fails, also in a listed file, because it passes the builtin on to modules
//     that the list does not name. Only the modules in ALLOWABLE_BUILTINS (node:fs and node:http) can be listed. The context
//     root files (CONTEXT_ROOT_FILES) can never be listed: they must load without node:fs.
//   - A call of fs.watch or fs.watchFile fails unless the allow list names the file with "fs.watch". The check
//     cannot prove that a call sits behind the watch option, so each entry gives the reason in words.
//   - An allow list entry that the graph no longer needs (the file is not reached, or no longer imports the module
//     or calls the watch) fails as stale. Remove it. Two entries for the same file fail too: merge them.
//
// The global fetch (review M11). In a repo file of the graph, a value read of the global fetch fails, unless it is the
// default of an injected transport: the right side of ?? (fetchImpl ?? fetch) or the default of a parameter
// (fetchImpl: typeof fetch = fetch). A direct call fetch(...), globalThis.fetch (also global, self, window) and fetch
// read as any other value fail. A hosted context passes googleFetch, so the default is never used for Google there.
// The rule covers the repo files only, not the packages.
//
// Known limits (review new code by hand as well):
//   - a builtin reached through a package that the check cannot parse, eval or new Function with module code, and
//     import.meta.require (Bun) are not detected;
//   - a name built at run time from pieces that are not literals (a function result, an array join, a value read
//     from data, String.fromCharCode) is not seen. The check finds the name only when the literal pieces sit next
//     to each other in one + chain or template; "getBuilt" + x + "inModule" is not seen;
//   - process reached without the name process is not seen: a computed member of a global object
//     (globalThis[k]), Object.values(globalThis), or a process object that a package hands back;
//   - a builtin passed on by a listed file in a wrapped form (export const read = fs.readFileSync, or a function
//     that returns the module) is not seen as a re-export. Review the exports of each listed file.
//
// Usage: node scripts/check-hosted-imports.mjs [--json] [entry ...]
// Default entry: src/hosted-entry.ts. Exit 1 on a finding.

import { existsSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

/** Node built-in modules that a Worker cannot run (stubs, or no socket and no process). "module" holds createRequire and Module._load. */
export const FORBIDDEN_BUILTINS = Object.freeze(["child_process", "net", "readline", "worker_threads", "fs", "dgram", "cluster", "repl",
  "inspector", "tty", "vm", "http", "http2", "https", "tls", "module"]);
/** Names that load a module that the graph cannot see. Each use of one of these names is a finding. */
export const HIDDEN_LOADERS = Object.freeze(["getBuiltinModule", "createRequire"]);
/** The only forbidden builtins that scripts/hosted-graph-allow.json can allow, one file at a time. */
export const ALLOWABLE_BUILTINS = Object.freeze(["fs", "http"]);
/** The hosted context root. These files can never be on the allow list. */
export const CONTEXT_ROOT_FILES = Object.freeze(["src/hosted-entry.ts", "src/tenant-context.ts"]);
/** The allow list, relative to the root. */
export const ALLOW_FILE = "scripts/hosted-graph-allow.json";
/** The allow list key for a call of fs.watch or fs.watchFile. */
export const WATCH_KEY = "fs.watch";
/** Packages that a Worker cannot load (native addons). */
export const FORBIDDEN_PACKAGES = Object.freeze(["better-sqlite3"]);
/** Repo files that hold local-only parts. A path that ends in "/" is a folder. A path that ends in "*" is a prefix. */
export const FORBIDDEN_FILES = Object.freeze(["src/extract/", "src/messages/whatsapp*", "src/ports/local.ts", "src/db.ts"]);
const DEFAULT_ENTRY = "src/hosted-entry.ts";
const BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));

const posix = (p) => p.split(path.sep).join("/");

function scriptKind(file) {
  if (/\.(c|m)?tsx?$/.test(file)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

/** True when an import or export clause names only types. */
function typeOnlyImport(node) {
  const clause = node.importClause;
  if (!clause) return false; // import "x": a side effect.
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return false;
  return bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly);
}

function typeOnlyExport(node) {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  if (!clause || !ts.isNamedExports(clause)) return false; // export * from "x"
  return clause.elements.length > 0 && clause.elements.every((element) => element.isTypeOnly);
}

const GLOBAL_OBJECTS = new Set(["globalThis", "global", "self", "window", "module"]);
const isFsModule = (specifier) => /^(node:)?fs(\/promises)?$/.test(specifier);

/** Removes parentheses, casts and non-null marks: (globalThis as any).require is globalThis.require. */
function unwrap(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)
    || (ts.isSatisfiesExpression?.(node) ?? false)) node = node.expression;
  return node;
}
const identifierText = (node) => { const inner = unwrap(node); return ts.isIdentifier(inner) ? inner.text : null; };

/** The name of a property access or of an element access with a string literal, or null. */
function memberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return null;
}

/** True when this identifier is a declared name or a property name, not a value read. */
function notAValueRead(node) {
  const parent = node.parent;
  if (!parent) return false;
  if ((ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent)) && parent.name === node) return true;
  if ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isPropertySignature(parent)
    || ts.isMethodSignature(parent) || ts.isGetAccessor(parent) || ts.isSetAccessor(parent)) && parent.name === node) return true;
  if ((ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === node) return true;
  if ((ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) || ts.isEnumDeclaration(parent)
    || ts.isEnumMember(parent) || ts.isModuleDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isClassExpression(parent)) && parent.name === node) return true;
  if ((ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isImportEqualsDeclaration(parent)) && parent.name === node) return true;
  if (ts.isImportSpecifier(parent)) return true;
  if (ts.isExportSpecifier(parent) && parent.propertyName && parent.name === node) return true;
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return true;
  return false;
}

/** True when an identifier sits in a type position (typeof process in a type, or a type name). */
function inTypePosition(node) {
  let at = node;
  while (at.parent && ts.isQualifiedName(at.parent)) at = at.parent;
  const parent = at.parent;
  return !!parent && (ts.isTypeQueryNode(parent) || ts.isTypeReferenceNode(parent) || ts.isExpressionWithTypeArguments(parent) && ts.isHeritageClause(parent.parent)
    && parent.parent.token === ts.SyntaxKind.ImplementsKeyword);
}

/** The outermost node of a chain of parentheses, casts and non-null marks around `node`. */
function wrapped(node) {
  let at = node;
  while (at.parent && (ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || ts.isTypeAssertionExpression(at.parent)
    || ts.isNonNullExpression(at.parent) || (ts.isSatisfiesExpression?.(at.parent) ?? false))) at = at.parent;
  return at;
}

/** True for process, and for globalThis.process (also global, self, window, module, and the ["process"] form). */
function isProcessRef(node) {
  const inner = unwrap(node);
  if (ts.isIdentifier(inner)) return inner.text === "process";
  return (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) && memberName(inner) === "process"
    && GLOBAL_OBJECTS.has(identifierText(inner.expression) ?? "");
}

/**
 * True when a process reference is read as a value. Not a value read: the object of a property access with a
 * literal name (process.env, process["env"]), typeof process, a computed member (a finding of its own), a
 * declared name and a type position.
 */
function processValueRead(node) {
  if (ts.isIdentifier(node) && (notAValueRead(node) || inTypePosition(node))) return false;
  const top = wrapped(node);
  const parent = top.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === top) return false;
  if (ts.isElementAccessExpression(parent) && parent.expression === top) return false;
  if (ts.isTypeOfExpression(parent)) return false;
  // The inner process of globalThis.process is the name of the access, not a read of process itself.
  if (ts.isIdentifier(node) && node.parent && (ts.isPropertyAccessExpression(node.parent) || ts.isQualifiedName(node.parent)) && node.parent.name === node) return false;
  return true;
}

const isPlus = (node) => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** The pieces of a string concatenation: a string for each literal piece, null for each piece that is not one. */
function stringPieces(node) {
  const e = unwrap(node);
  if (ts.isStringLiteralLike(e)) return [e.text];
  if (isPlus(e)) return [...stringPieces(e.left), ...stringPieces(e.right)];
  if (ts.isTemplateExpression(e)) {
    const out = [e.head.text];
    for (const span of e.templateSpans) out.push(...stringPieces(span.expression), span.literal.text);
    return out;
  }
  return [null];
}

/** The strings that runs of literal pieces next to each other give, for the top of a + chain or a template. */
function concatenatedRuns(node) {
  const runs = [];
  let run = null;
  for (const piece of stringPieces(node)) {
    if (piece === null) { if (run !== null) runs.push(run); run = null; } else run = (run ?? "") + piece;
  }
  if (run !== null) runs.push(run);
  return runs;
}

const loaderMessage = (name) => name === "getBuiltinModule"
  ? "names getBuiltinModule (as in process.getBuiltinModule), which loads a builtin that the graph cannot see"
  : "names createRequire, which loads a module that the graph cannot see";

/** True when this global fetch read is the default of an injected transport: a ?? b with fetch as b, or a parameter default. */
function fetchDefault(node) {
  const top = wrapped(node);
  const parent = top.parent;
  if (!parent) return false;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && parent.right === top) return true;
  return ts.isParameter(parent) && parent.initializer === top;
}

/**
 * Every value import of one source text: { specifier, line, dynamic }, { error, line }, { watch, line } or
 * { fetch, line }. `watch` is a call of fs.watch or fs.watchFile. `fetch` is a read of the global fetch that is not
 * the default of an injected transport.
 */
export function importsOf(fileName, text) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const found = [];
  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  // The local names that mean fs.watch or fs.watchFile, and the local names of the fs module itself.
  const watchNames = new Set();
  const fsNames = new Set();
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && isFsModule(statement.moduleSpecifier.text)) {
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;
      if (clause.name) fsNames.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) fsNames.add(bindings.name.text);
      else if (bindings) for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (!element.isTypeOnly && (imported === "watch" || imported === "watchFile")) watchNames.add(element.name.text);
      }
    }
    if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)
      && ts.isStringLiteral(statement.moduleReference.expression) && isFsModule(statement.moduleReference.expression.text)) fsNames.add(statement.name.text);
  }
  // The local names that a value import of a builtin binds: local name -> specifier. A local re-export of one of
  // them (export { fs }, export default fs, export = fs) passes the builtin on.
  const builtinNames = new Map();
  const isBuiltinSpecifier = (specifier) => specifier.startsWith("node:") || BUILTINS.has(specifier.split("/")[0]);
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && isBuiltinSpecifier(statement.moduleSpecifier.text)) {
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;
      const specifier = statement.moduleSpecifier.text;
      if (clause.name) builtinNames.set(clause.name.text, specifier);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) builtinNames.set(bindings.name.text, specifier);
      else if (bindings) for (const element of bindings.elements) if (!element.isTypeOnly) builtinNames.set(element.name.text, specifier);
    }
    if (ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly && ts.isExternalModuleReference(statement.moduleReference)
      && ts.isStringLiteral(statement.moduleReference.expression) && isBuiltinSpecifier(statement.moduleReference.expression.text)) {
      builtinNames.set(statement.name.text, statement.moduleReference.expression.text);
    }
  }
  const seenErrors = new Set();
  const bypass = (node, what) => {
    const line = lineOf(node);
    if (seenErrors.has(`${line}:${what}`)) return;
    seenErrors.add(`${line}:${what}`);
    found.push({ error: what, line });
  };
  const visit = (node) => {
    if (ts.isIdentifier(node) && HIDDEN_LOADERS.includes(node.text)) {
      bypass(node, loaderMessage(node.text));
      return;
    }
    if (ts.isStringLiteralLike(node) && HIDDEN_LOADERS.includes(node.text)) {
      bypass(node, loaderMessage(node.text));
      return;
    }
    const outer = wrapped(node).parent;
    if ((isPlus(node) || ts.isTemplateExpression(node)) && !(outer && (isPlus(outer) || ts.isTemplateSpan(outer)))) {
      const hit = concatenatedRuns(node).find((run) => HIDDEN_LOADERS.includes(run));
      if (hit) bypass(node, loaderMessage(hit));
    }
    if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(node.argumentExpression) && isProcessRef(node.expression)) {
      bypass(node, "reads a computed member of process, which can hide getBuiltinModule");
    }
    if (((ts.isIdentifier(node) && node.text === "process") || ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isProcessRef(node)))
      && processValueRead(node)) {
      bypass(node, "reads process as a value, which can reach process.getBuiltinModule without a name that the check can see");
    }
    if (ts.isExportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.moduleSpecifier && !node.parent.parent.isTypeOnly) {
      const local = (node.propertyName ?? node.name).text;
      if (builtinNames.has(local)) found.push({ specifier: builtinNames.get(local), line: lineOf(node), dynamic: false, reexport: true, local: true });
    }
    if (ts.isExportAssignment(node) && ts.isIdentifier(unwrap(node.expression)) && builtinNames.has(unwrap(node.expression).text)) {
      found.push({ specifier: builtinNames.get(unwrap(node.expression).text), line: lineOf(node), dynamic: false, reexport: true, local: true });
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && memberName(node) === "require"
      && GLOBAL_OBJECTS.has(identifierText(node.expression) ?? "")) {
      bypass(node, `reads ${identifierText(node.expression)}.require, which loads a module that the graph cannot see`);
      return;
    }
    if (ts.isIdentifier(node) && node.text === "fetch" && !notAValueRead(node) && !inTypePosition(node) && !fetchDefault(node)
      && !(node.parent && ts.isTypeOfExpression(node.parent))) {
      found.push({ fetch: "reads the global fetch outside an injected transport (use fetchImpl ?? fetch)", line: lineOf(node) });
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && memberName(node) === "fetch"
      && GLOBAL_OBJECTS.has(identifierText(node.expression) ?? "")) {
      found.push({ fetch: `reads ${identifierText(node.expression)}.fetch, the global fetch outside an injected transport`, line: lineOf(node) });
    }
    if (ts.isIdentifier(node) && node.text === "require" && !notAValueRead(node)) {
      const parent = node.parent;
      const isCallee = parent && ts.isCallExpression(parent) && parent.expression === node;
      const isTypeof = parent && ts.isTypeOfExpression(parent);
      const isResolve = parent && ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text === "resolve";
      if (!isCallee && !isTypeof && !isResolve) bypass(node, "uses require as a value, which loads a module that the graph cannot see");
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const watchCall = (ts.isIdentifier(callee) && watchNames.has(callee.text))
        || ((ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) && ["watch", "watchFile"].includes(memberName(callee) ?? "")
          && fsNames.has(identifierText(callee.expression) ?? ""));
      if (watchCall) found.push({ watch: WATCH_KEY, line: lineOf(node) });
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!typeOnlyImport(node)) found.push({ specifier: node.moduleSpecifier.text, line: lineOf(node), dynamic: false });
      if (node.importClause) ts.forEachChild(node.importClause, visit); // import { getBuiltinModule } from "node:process".
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!typeOnlyExport(node)) found.push({ specifier: node.moduleSpecifier.text, line: lineOf(node), dynamic: false, reexport: true });
      ts.forEachChild(node, visit); // export { getBuiltinModule } from "node:process": the names are checked too.
      return;
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression;
      const exported = (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!node.isTypeOnly && ts.isStringLiteral(expression)) found.push({ specifier: expression.text, line: lineOf(node), dynamic: false, ...(exported ? { reexport: true } : {}) });
      ts.forEachChild(node, visit);
      return;
    }
    if (ts.isImportTypeNode(node)) return; // typeof import("x"): a type position.
    if (ts.isCallExpression(node)) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments.length === 1;
      if (isImport || isRequire) {
        const arg = node.arguments[0];
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) found.push({ specifier: arg.text, line: lineOf(node), dynamic: isImport });
        else if (isImport) found.push({ error: "a dynamic import with a specifier that is not a string literal", line: lineOf(node) });
      }
      const isAnyRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isAnyRequire && !isRequire) bypass(node, "a require call without exactly one argument");
      else if (isRequire) {
        const arg = node.arguments[0];
        if (!(ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) bypass(node, "a require call with an argument that is not a string literal");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function fileExists(file) {
  try { return statSync(file).isFile(); } catch { return false; }
}

/** A relative import from a TypeScript or JavaScript file. Returns an absolute file path or null. */
export function resolveRelative(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [];
  if (/\.(m|c)?js$/.test(base)) candidates.push(base.replace(/\.js$/, ".ts").replace(/\.mjs$/, ".mts").replace(/\.cjs$/, ".cts"));
  candidates.push(base, `${base}.ts`, `${base}.js`, `${base}.mjs`, path.join(base, "index.ts"), path.join(base, "index.js"));
  return candidates.find(fileExists) ?? null;
}

/** Picks a target from a package.json "exports" or "imports" value. */
function pickCondition(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const picked = pickCondition(item);
      if (picked) return picked;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const condition of ["workerd", "worker", "import", "node", "module", "default"]) {
      if (condition in value) {
        const picked = pickCondition(value[condition]);
        if (picked) return picked;
      }
    }
  }
  return null;
}

function exportTarget(exportsField, subpath) {
  if (typeof exportsField === "string" || Array.isArray(exportsField)) return subpath === "." ? pickCondition(exportsField) : null;
  const keys = Object.keys(exportsField ?? {});
  if (!keys.some((key) => key.startsWith("."))) return subpath === "." ? pickCondition(exportsField) : null;
  if (subpath in exportsField) return pickCondition(exportsField[subpath]);
  for (const key of keys) {
    const star = key.indexOf("*");
    if (star === -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
      const middle = subpath.slice(prefix.length, subpath.length - suffix.length);
      const target = pickCondition(exportsField[key]);
      return target ? target.split("*").join(middle) : null;
    }
  }
  return null;
}

function splitPackage(specifier) {
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  const rest = parts.slice(specifier.startsWith("@") ? 2 : 1).join("/");
  return { name, subpath: rest ? `./${rest}` : "." };
}

/** A package import. Returns an absolute file path or null. */
function resolvePackage(fromFile, specifier) {
  const { name, subpath } = splitPackage(specifier);
  for (let dir = path.dirname(fromFile); ; dir = path.dirname(dir)) {
    const pkgDir = path.join(dir, "node_modules", name);
    const manifest = path.join(pkgDir, "package.json");
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      let target = null;
      if (pkg.exports !== undefined) target = exportTarget(pkg.exports, subpath);
      else if (subpath === ".") target = pkg.module ?? pkg.main ?? "index.js";
      else target = subpath;
      if (!target) return null;
      const full = path.resolve(pkgDir, target);
      return [full, `${full}.js`, path.join(full, "index.js")].find(fileExists) ?? null;
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/** A "#name" import of a package, through the "imports" field of its package.json. */
function resolveHashImport(fromFile, specifier) {
  for (let dir = path.dirname(fromFile); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      const target = pkg.imports ? exportTarget(pkg.imports, specifier) : null;
      if (!target) return null;
      const full = path.resolve(dir, target);
      return fileExists(full) ? full : null;
    }
    if (path.dirname(dir) === dir) return null;
  }
}

function forbiddenFile(relativePath) {
  return FORBIDDEN_FILES.find((rule) => rule.endsWith("/") ? relativePath.startsWith(rule)
    : rule.endsWith("*") ? relativePath.startsWith(rule.slice(0, -1)) : relativePath === rule) ?? null;
}

/**
 * Reads the allow list: { entries: [{ file, allow: ["node:fs" | "node:http" | "fs.watch"], reason, tracking }] }.
 * A missing file is an empty list. An invalid entry is a finding, so a typo cannot allow more than it says.
 */
export function loadAllowList(root) {
  const file = path.join(root, ALLOW_FILE);
  if (!existsSync(file)) return { entries: [], findings: [] };
  const findings = [];
  let data;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch (error) {
    return { entries: [], findings: [{ file: ALLOW_FILE, line: 0, message: `cannot read the allow list: ${error.message}`, chain: [ALLOW_FILE] }] };
  }
  const entries = [];
  const allowed = new Set([...ALLOWABLE_BUILTINS.map((name) => `node:${name}`), WATCH_KEY]);
  const bad = (message) => findings.push({ file: ALLOW_FILE, line: 0, message, chain: [ALLOW_FILE] });
  const firstIndex = new Map();
  if (!Array.isArray(data?.entries)) bad("the allow list has no entries array");
  for (const [index, entry] of (Array.isArray(data?.entries) ? data.entries : []).entries()) {
    const where = `entry ${index} (${entry?.file ?? "no file"})`;
    if (typeof entry?.file === "string") {
      if (firstIndex.has(entry.file)) { bad(`${where} is a duplicate of entry ${firstIndex.get(entry.file)}: one file has one entry, merge them`); continue; }
      firstIndex.set(entry.file, index);
    }
    if (typeof entry?.file !== "string" || !Array.isArray(entry.allow) || entry.allow.length === 0) { bad(`${where} needs a file and a non-empty allow list`); continue; }
    if (typeof entry.reason !== "string" || !entry.reason.trim() || typeof entry.tracking !== "string" || !entry.tracking.trim()) { bad(`${where} needs a reason and a tracking note`); continue; }
    if (CONTEXT_ROOT_FILES.includes(entry.file)) { bad(`${where}: a context root file cannot be on the allow list`); continue; }
    const unknown = entry.allow.filter((key) => !allowed.has(key));
    if (unknown.length) { bad(`${where} allows ${unknown.join(", ")}, which the allow list cannot allow`); continue; }
    entries.push({ file: entry.file, allow: new Set(entry.allow) });
  }
  return { entries, findings };
}

/**
 * Walks the graph. Returns { files, findings }. Each finding has the chain of imports from the entry, so the
 * report shows how the forbidden module is reached.
 */
export function checkGraph(entries, { root = process.cwd() } = {}) {
  const allowList = loadAllowList(root);
  const findings = [...allowList.findings];
  // file -> the keys that the allow list gives it. Each key that the walk uses is marked, the rest is stale.
  const allowFor = new Map(allowList.entries.map((entry) => [entry.file, entry.allow]));
  const used = new Map(allowList.entries.map((entry) => [entry.file, new Set()]));
  const allows = (file, key) => {
    if (!allowFor.get(file)?.has(key)) return false;
    used.get(file).add(key);
    return true;
  };
  const parent = new Map();
  const seen = new Set();
  const queue = [];
  const rel = (file) => posix(path.relative(root, file));
  const chain = (file) => {
    const out = [];
    for (let at = file; at; at = parent.get(at)) out.unshift(rel(at));
    return out;
  };
  for (const entry of entries) {
    const full = path.resolve(root, entry);
    if (!fileExists(full)) {
      findings.push({ file: entry, line: 0, message: "the entry does not exist", chain: [entry] });
      continue;
    }
    seen.add(full);
    queue.push(full);
  }
  while (queue.length) {
    const file = queue.shift();
    const relFile = rel(file);
    const rule = forbiddenFile(relFile);
    if (rule) {
      findings.push({ file: relFile, line: 0, message: `reaches a local-only module (${rule})`, chain: chain(file) });
      continue;
    }
    for (const item of importsOf(file, readFileSync(file, "utf8"))) {
      if (item.error) {
        findings.push({ file: relFile, line: item.line, message: item.error, chain: chain(file) });
        continue;
      }
      if (item.fetch) {
        // Packages are not checked: the rule is for the core files, which reach Google.
        if (!relFile.includes("node_modules/")) findings.push({ file: relFile, line: item.line, message: item.fetch, chain: chain(file) });
        continue;
      }
      if (item.watch) {
        if (!allows(relFile, WATCH_KEY)) findings.push({ file: relFile, line: item.line, message: `calls fs.watch or fs.watchFile, and ${ALLOW_FILE} does not list it`, chain: chain(file) });
        continue;
      }
      const spec = item.specifier;
      const bare = spec.replace(/^node:/, "");
      if (spec.startsWith("node:") || BUILTINS.has(bare.split("/")[0])) {
        const name = bare.split("/")[0];
        if (FORBIDDEN_BUILTINS.includes(name) && item.reexport) {
          // An allow list entry covers only the use inside its own file, never a re-export to other modules. A file
          // that the list does not name fails on the import itself (a local re-export also has that import line).
          if (allowFor.get(relFile)?.has(`node:${name}`)) findings.push({ file: relFile, line: item.line, message: `re-exports node:${name}, which passes it on to modules that ${ALLOW_FILE} does not name`, chain: chain(file) });
          else if (!item.local) findings.push({ file: relFile, line: item.line, message: `imports node:${name}`, chain: chain(file) });
        } else if (FORBIDDEN_BUILTINS.includes(name) && !allows(relFile, `node:${name}`)) findings.push({ file: relFile, line: item.line, message: `imports node:${name}`, chain: chain(file) });
        continue;
      }
      let target;
      if (spec.startsWith(".") || spec.startsWith("/")) target = resolveRelative(file, spec);
      else if (spec.startsWith("#")) target = resolveHashImport(file, spec);
      else {
        const { name } = splitPackage(spec);
        if (FORBIDDEN_PACKAGES.includes(name)) {
          findings.push({ file: relFile, line: item.line, message: `imports ${name}`, chain: chain(file) });
          continue;
        }
        target = resolvePackage(file, spec);
      }
      if (!target) {
        // Fail closed: an import that the check cannot follow could hide a forbidden module.
        findings.push({ file: relFile, line: item.line, message: `cannot resolve "${spec}"`, chain: chain(file) });
        continue;
      }
      if (/\.(json|node|wasm)$/.test(target)) {
        if (target.endsWith(".node")) findings.push({ file: relFile, line: item.line, message: `loads a native addon (${rel(target)})`, chain: chain(file) });
        continue;
      }
      if (!seen.has(target)) {
        seen.add(target);
        parent.set(target, file);
        queue.push(target);
      }
    }
  }
  const files = [...seen].map(rel).sort();
  // A stale entry fails too: the allow list must shrink when the graph does.
  for (const [file, keys] of allowFor) {
    if (!files.includes(file)) {
      findings.push({ file: ALLOW_FILE, line: 0, message: `stale entry: ${file} is not reached from the hosted entry`, chain: [ALLOW_FILE] });
      continue;
    }
    for (const key of keys) {
      if (!used.get(file).has(key)) findings.push({ file: ALLOW_FILE, line: 0, message: `stale entry: ${file} no longer needs ${key}`, chain: [ALLOW_FILE] });
    }
  }
  return { files, findings };
}

/** The repo files (not node_modules) that the hosted entry reaches. check-module-state.mjs reads this list. */
export function hostedSourceFiles(entries = [DEFAULT_ENTRY], { root = process.cwd() } = {}) {
  return checkGraph(entries, { root }).files.filter((file) => !file.includes("node_modules/"));
}

export function run(argv, { root = process.cwd(), log = console.log, error = console.error } = {}) {
  const json = argv.includes("--json");
  const entries = argv.filter((arg) => !arg.startsWith("--"));
  const { files, findings } = checkGraph(entries.length ? entries : [DEFAULT_ENTRY], { root });
  if (json) {
    log(JSON.stringify({ files, findings }, null, 2));
    return findings.length ? 1 : 0;
  }
  if (findings.length) {
    for (const finding of findings) {
      error(`ERROR ${finding.file}${finding.line ? `:${finding.line}` : ""}: ${finding.message}`);
      error(`  via ${finding.chain.join(" -> ")}`);
    }
    error(`check-hosted-imports: ${findings.length} finding(s) in a graph of ${files.length} file(s).`);
    return 1;
  }
  const own = files.filter((file) => !file.includes("node_modules/")).length;
  log(`check-hosted-imports: OK, ${files.length} file(s) reached (${own} in the repo, ${files.length - own} in packages).`);
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  process.exitCode = run(process.argv.slice(2), { root: repoRoot });
}
