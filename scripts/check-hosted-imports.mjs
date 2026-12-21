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
// The global fetch (review M11). The rule covers the repo files of the graph, not the packages. It builds one
// TypeScript program over those files (with the tsconfig.json of the root, so lib and @types/node give the globals)
// and asks the type checker where each name comes from. A name is the global fetch when its declaration is a global
// value (a lib file, a script file, or a declare global block). An unresolved fetch fails closed. These fail:
//   - fetch read as a value: a call fetch(u), f(fetch), const f = fetch, { fetch }, [fetch], export { fetch },
//     export default fetch, x || fetch, c ? fetch : y;
//   - a member fetch of a global object: globalThis.fetch, self.fetch, global.fetch, window.fetch, with ?. and ?.(),
//     and ["fetch"] or [`fetch`]. The checker resolves the object first: a local value named like a global object
//     (const self = { fetch: f }, a parameter named window) is checked by its type (the next rule) instead. An
//     ambient one (declare const self: ...) or an unresolved one counts as the global object: fail closed;
//   - a member fetch (also destructured: const { fetch } = x, const { fetch: f } = x) of any value whose type holds
//     the global fetch, such as const g = globalThis; g.fetch, or g().fetch where g returns typeof globalThis;
//   - a computed member of such a value (g()[k]);
//   - a global object (FETCH_GLOBAL_OBJECTS: globalThis, global, self, window, as the checker resolves them) read in
//     any other way than a property with a literal name that is not fetch or another global object name, and
//     typeof. So const g = globalThis, f(globalThis), Reflect.get(globalThis, "fetch"), globalThis[k],
//     const { fetch } = globalThis and globalThis.self fail. globalThis.crypto and typeof globalThis pass.
// Allowed: the default of an injected transport, and only when both hold (review round 2, finding 9):
//   - the name is in TRANSPORT_DEFAULT_NAMES (fetchImpl, googleFetch): x ?? fetch where x is an identifier or a
//     property access with that last name (this.o.fetchImpl ?? fetch), or a parameter with that name
//     (fetchImpl: typeof fetch = fetch);
//   - the declaration around it is in TRANSPORT_DEFAULT_DECLARATIONS ("<file>#<path>", such as
//     "src/messages/email/gmail-api.ts#GmailApiAdapter.get"). A default in another declaration, or in an anonymous
//     function (a callback), is "an unreviewed transport default". An entry whose file is in the graph but whose
//     declaration holds no default any more is a stale finding.
// Any other default fails. Not a read: a
// local const, let, var, function, class member, parameter, catch variable or destructured local named fetch, an
// import binding named fetch (unless the checker resolves it to the global fetch), an object key fetch, a member
// fetch of a local object, and typeof fetch. A hosted context passes googleFetch, so the default is never used for
// Google there. This guard does not replace that runtime requirement: tenant-context.ts must still refuse a hosted
// context without googleFetch.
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
//   - the global fetch rule does not check the packages (node_modules): a package can call the global fetch;
//   - the global fetch reached without a name or a type that the checker can see is not seen: eval or new Function,
//     this at the top of a script or in a sloppy function, Function("return this")(), a global object handed back
//     as any or unknown (a function result, a parameter of type any), and a package value that holds the global
//     fetch under another name;
//   - a global object reached as a member of a value of type any (x.globalThis where x is any) is not seen;
//   - a local declared with the name of a global object (const self = ...) is seen as that local, for the value
//     read rule and for the member rule. Its member fetch is then judged by its type only, so a local self whose
//     type the checker cannot see (any) is not seen;
//   - the guard checks where a transport default sits, not what a caller passes: a reviewed declaration still
//     falls back to the global fetch when a caller omits the transport. The hosted factories must refuse that.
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

/**
 * Every value import of one source text: { specifier, line, dynamic }, { error, line } or { watch, line }. `watch` is
 * a call of fs.watch or fs.watchFile. The global fetch rule needs the type checker: see globalFetchReads.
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

// ---- The global fetch rule (review M11). It uses the TypeScript type checker, so a name resolves to its declaration.

/**
 * The only names that can take the global fetch as a default: `<name> ?? fetch` (the left side is an identifier or a
 * property access whose last name is in this list) and a parameter `<name>: ... = fetch`. Each name is an injected
 * transport that a hosted context passes in. Review a new name before you add it.
 */
export const TRANSPORT_DEFAULT_NAMES = Object.freeze(["fetchImpl", "googleFetch"]);
/** The names of the global object. A read of one of them can reach the global fetch without the name fetch. */
export const FETCH_GLOBAL_OBJECTS = Object.freeze(["globalThis", "global", "self", "window"]);
/** Member names of a global object that are not allowed: fetch itself, and a path to the global object again. */
const GLOBAL_MEMBER_NAMES = new Set(["fetch", ...FETCH_GLOBAL_OBJECTS]);

/** True when a declaration declares a value in the global scope: a script file, or a declare global block. */
function globalValueDeclaration(decl) {
  if (!ts.isFunctionDeclaration(decl) && !ts.isVariableDeclaration(decl)) return false;
  for (let at = decl.parent; at; at = at.parent) {
    if (ts.isSourceFile(at)) return !ts.isExternalModule(at);
    if (ts.isModuleDeclaration(at)) return (at.flags & ts.NodeFlags.GlobalAugmentation) !== 0;
    if (!(ts.isVariableDeclarationList(at) || ts.isVariableStatement(at) || ts.isModuleBlock(at))) return false;
  }
  return false;
}

/** True when a symbol is a global value. An import binding is global only when its target is. */
function globalSymbol(checker, symbol) {
  if (symbol.flags & ts.SymbolFlags.Alias) {
    const target = checker.getAliasedSymbol(symbol);
    return target !== symbol && (target.declarations ?? []).some(globalValueDeclaration);
  }
  return (symbol.declarations ?? []).some(globalValueDeclaration);
}

/**
 * The symbol that an identifier reads as a value: { symbol } (symbol is undefined when the checker cannot resolve
 * the name), or null when the identifier is not a value read (a declared name, a property name, a type position).
 */
function readSymbol(checker, node) {
  const parent = node.parent;
  if (!parent || inTypePosition(node)) return null;
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) return { symbol: checker.getShorthandAssignmentValueSymbol(parent) };
  if (ts.isExportSpecifier(parent)) {
    if (parent.parent.parent.moduleSpecifier || (parent.propertyName && parent.name === node)) return null;
    return { symbol: checker.getExportSpecifierLocalTargetSymbol(parent) };
  }
  // { fetch: f } = x: the property is checked on the type of x (a binding element of its own).
  if (ts.isBindingElement(parent) && parent.propertyName === node) return null;
  if (notAValueRead(node)) return null;
  return { symbol: checker.getSymbolAtLocation(node) };
}

/**
 * The reviewed declarations that may hold a transport default (review round 2, finding 9), as
 * "<repo-relative file>#<declaration path>". The path is the chain of named holders around the default, outermost
 * first: a function, a class and its member (constructor for a constructor), a const, or an object key that holds an
 * arrow function. A default in another declaration, or in an anonymous function, is a finding. Review a new entry
 * before you add it: it must be a Google client that a hosted context gives the injected transport.
 */
export const TRANSPORT_DEFAULT_DECLARATIONS = Object.freeze([
  // Google: a hosted context passes options.googleFetch to each of these.
  "src/calendar/api.ts#GoogleCalendarApi.call",
  "src/drive/api.ts#GoogleDriveApi.send",
  "src/google/oauth.ts#post",
  "src/google/oauth.ts#fetchProfileAddress",
  "src/messages/email/gmail-api.ts#GmailApiAdapter.respond",
  "src/tenant-context.ts#createTenantContext.defaultChecks.labelsCount",
  "src/upstream/mcp.ts#UpstreamMcp.withClient",
  // Granola and Notion (not Google): the connect, token and MCP transports of those connectors.
  "src/granola/oauth.ts#discover",
  "src/granola/oauth.ts#registerClient",
  "src/granola/oauth.ts#exchangeCode",
  "src/granola/oauth.ts#refreshAccess",
  "src/upstream/oauth.ts#discoverServer",
  "src/upstream/oauth.ts#registerUpstreamClient",
  "src/upstream/oauth.ts#exchangeUpstreamCode",
  "src/upstream/oauth.ts#refreshUpstreamAccess",
  "src/upstream/connect.ts#connectUpstream",
]);

const FUNCTION_LIKE = (node) => ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)
  || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
const nameText = (name) => name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isPrivateIdentifier(name)) ? name.text : null;
/** True when a node gives a name to the function or the value that it holds. */
function holderName(node) {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isMethodDeclaration(node)
    || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)
    || ts.isVariableDeclaration(node)) return nameText(node.name);
  return null;
}

/**
 * The declaration path of a node (see TRANSPORT_DEFAULT_DECLARATIONS), or null when the nearest function around it
 * has no name: a callback, or a function that no named const, key or member holds.
 */
export function declarationPath(node) {
  const names = [];
  let inFunction = false;
  for (let at = node.parent; at && !ts.isSourceFile(at); at = at.parent) {
    if (FUNCTION_LIKE(at) && !inFunction) {
      inFunction = true;
      const held = (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) && at.parent && holderName(at.parent) !== null && at.parent.initializer === at;
      if (holderName(at) === null && !held) return null;
      // A local inside the body of the nearest function names a value there, not the declaration: drop it.
      names.length = 0;
    }
    const name = holderName(at);
    if (name !== null) names.unshift(name);
  }
  return names.length ? names.join(".") : null;
}

/**
 * True when this read of fetch is the default of a reviewed transport: the name is in TRANSPORT_DEFAULT_NAMES and the
 * declaration around it is in `allowed` (TRANSPORT_DEFAULT_DECLARATIONS). `used` collects the entries that matched.
 * Returns "unreviewed" for a default with a listed name in a declaration that the list does not name.
 */
function transportDefault(node, where) {
  const top = wrapped(node);
  const parent = top.parent;
  if (!parent) return false;
  let named = false;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && parent.right === top) {
    const left = unwrap(parent.left);
    const name = ts.isIdentifier(left) ? left.text : ts.isPropertyAccessExpression(left) ? left.name.text : null;
    named = TRANSPORT_DEFAULT_NAMES.includes(name ?? "");
  } else {
    named = ts.isParameter(parent) && parent.initializer === top && ts.isIdentifier(parent.name) && TRANSPORT_DEFAULT_NAMES.includes(parent.name.text);
  }
  if (!named) return false;
  const declaration = declarationPath(top);
  const key = declaration === null ? null : `${where.file}#${declaration}`;
  if (key === null || !where.allowed.includes(key)) return "unreviewed";
  where.used?.add(key);
  return true;
}

/**
 * True when an identifier named like a global object is a local value of this program: it resolves to a declaration
 * that is not a global value and not ambient (declare const self: ... emits nothing, so at run time the name is the
 * global object). Unresolved names are not local: fail closed.
 */
function localObject(checker, node) {
  if (!ts.isIdentifier(node)) return false;
  const read = readSymbol(checker, node);
  const symbol = read?.symbol;
  if (!symbol || !symbol.declarations?.length || globalSymbol(checker, symbol)) return false;
  if (symbol.flags & ts.SymbolFlags.Alias) return false;
  return symbol.declarations.every((decl) => (decl.flags & ts.NodeFlags.Ambient) === 0 && !decl.getSourceFile().isDeclarationFile);
}

/** True when the type of an expression has a member fetch that is the global fetch (typeof globalThis, Window). */
function typeHoldsGlobalFetch(checker, node) {
  const member = checker.getPropertyOfType(checker.getTypeAtLocation(node), "fetch");
  return !!member && globalSymbol(checker, member);
}

/**
 * Each read of the global fetch in one source file of a program: [{ fetch, line }]. `file` is the path of the source
 * relative to the root (for TRANSPORT_DEFAULT_DECLARATIONS), `transportDefaults` the reviewed declarations, and
 * `used` (a Set) collects the entries that matched.
 */
export function globalFetchReads(program, source, { file = "", transportDefaults = TRANSPORT_DEFAULT_DECLARATIONS, used } = {}) {
  const where = { file, allowed: transportDefaults, used };
  const checker = program.getTypeChecker();
  const found = [];
  const seen = new Set();
  const flag = (node, message) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    if (seen.has(`${line}:${message}`)) return;
    seen.add(`${line}:${message}`);
    found.push({ fetch: message, line });
  };
  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === "fetch") {
      const read = readSymbol(checker, node);
      // An unresolved fetch fails closed: it can only be the global one.
      const global = read && (!read.symbol || !read.symbol.declarations?.length || globalSymbol(checker, read.symbol));
      if (global && !ts.isTypeOfExpression(wrapped(node).parent)) {
        const reviewed = transportDefault(node, where);
        if (reviewed === "unreviewed") flag(node, "an unreviewed transport default: the declaration is not in TRANSPORT_DEFAULT_DECLARATIONS");
        else if (!reviewed) flag(node, `reads the global fetch outside an injected transport (use ${TRANSPORT_DEFAULT_NAMES[0]} ?? fetch)`);
      }
    }
    if (ts.isIdentifier(node) && FETCH_GLOBAL_OBJECTS.includes(node.text)) {
      const read = readSymbol(checker, node);
      const global = read && (!read.symbol || !read.symbol.declarations?.length || globalSymbol(checker, read.symbol));
      if (global) {
        const top = wrapped(node);
        const parent = top.parent;
        const literalMember = parent && (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === top
          ? memberName(parent) : null;
        // globalThis.crypto and typeof globalThis are fine. globalThis.fetch is a finding of the member rule below.
        const allowed = (parent && ts.isTypeOfExpression(parent)) || (literalMember !== null && (!GLOBAL_MEMBER_NAMES.has(literalMember) || literalMember === "fetch"));
        if (!allowed) flag(node, `reads ${node.text} as a value or through a computed member, which can reach the global fetch`);
      }
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = memberName(node);
      const object = identifierText(node.expression);
      if (name === "fetch" && object !== null && FETCH_GLOBAL_OBJECTS.includes(object) && !localObject(checker, unwrap(node.expression))) {
        // By name, unless the checker resolves the object to a local value (an ambient or unresolved name fails closed).
        flag(node, `reads ${object}.fetch, the global fetch outside an injected transport`);
      } else if (name === "fetch" && typeHoldsGlobalFetch(checker, node.expression)) {
        flag(node, "reads a member fetch that is the global fetch, outside an injected transport");
      } else if (name === null && ts.isElementAccessExpression(node) && typeHoldsGlobalFetch(checker, node.expression)) {
        flag(node, "reads a computed member of a value that holds the global fetch");
      }
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
      const key = node.propertyName ?? node.name;
      const keyName = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : ts.isComputedPropertyName(key) && ts.isStringLiteralLike(key.expression) ? key.expression.text : null;
      if (keyName === "fetch" && typeHoldsGlobalFetch(checker, node.parent)) flag(node, "destructures the global fetch, outside an injected transport");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

// Parsed lib and package files, shared by each program of this process. A program binds a file once, and a later
// program reuses the bound file (as the language service does).
const sharedFiles = new Map();

/** The compiler options: the tsconfig.json of the root when it exists (lib, types), else ESNext with the DOM lib. */
function programOptions(root) {
  const config = path.join(root, "tsconfig.json");
  let options = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, types: [] };
  if (existsSync(config)) {
    const read = ts.readConfigFile(config, (file) => readFileSync(file, "utf8"));
    if (!read.error) options = ts.parseJsonConfigFileContent(read.config, ts.sys, root).options;
  }
  return { ...options, allowJs: true, noEmit: true, skipLibCheck: true, outDir: undefined, rootDir: undefined, declaration: false, sourceMap: false };
}

/** A program over the given files. `texts` (absolute path -> text) replaces the text on disk. */
function makeProgram(files, root, texts = new Map()) {
  const options = programOptions(root);
  const host = ts.createCompilerHost(options, true);
  const read = host.getSourceFile.bind(host);
  const libDir = path.dirname(ts.getDefaultLibFilePath(options));
  host.getCurrentDirectory = () => root;
  host.getSourceFile = (fileName, version, onError, create) => {
    if (texts.has(path.resolve(fileName))) return ts.createSourceFile(fileName, texts.get(path.resolve(fileName)), version, true, scriptKind(fileName));
    if (!(fileName.startsWith(libDir) || fileName.includes("/node_modules/"))) return read(fileName, version, onError, create);
    const key = `${fileName}\0${typeof version === "object" ? `${version.languageVersion}:${version.impliedNodeFormat}` : version}`;
    if (!sharedFiles.has(key)) sharedFiles.set(key, read(fileName, version, onError, create));
    return sharedFiles.get(key);
  };
  const exists = host.fileExists.bind(host);
  host.fileExists = (fileName) => texts.has(path.resolve(fileName)) || exists(fileName);
  return ts.createProgram({ rootNames: files, options, host });
}

/** The global fetch reads of each file: Map(absolute path -> [{ fetch, line }]). One program for all files. */
function fetchReadsOfFiles(files, root, { transportDefaults = TRANSPORT_DEFAULT_DECLARATIONS, used } = {}) {
  const out = new Map();
  if (!files.length) return out;
  const program = makeProgram(files, root);
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source) { out.set(file, [{ fetch: "the fetch rule cannot read this file", line: 0 }]); continue; }
    out.set(file, globalFetchReads(program, source, { file: posix(path.relative(root, file)), transportDefaults, used }));
  }
  return out;
}

/** The global fetch reads of one source text, for a test or a quick check: [{ fetch, line }]. Default libs only. */
export function fetchReadsOf(fileName, text, { root = path.dirname(path.resolve(fileName)), transportDefaults = TRANSPORT_DEFAULT_DECLARATIONS } = {}) {
  const file = path.resolve(fileName);
  const program = makeProgram([file], root, new Map([[file, text]]));
  return globalFetchReads(program, program.getSourceFile(file), { file: posix(path.relative(root, file)), transportDefaults });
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
export function checkGraph(entries, { root = process.cwd(), checkFetch = true, transportDefaults = TRANSPORT_DEFAULT_DECLARATIONS } = {}) {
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
  if (checkFetch) {
    // Packages are not checked: the rule is for the core files, which reach Google.
    const own = [...seen].filter((file) => !rel(file).includes("node_modules/") && /\.(c|m)?(t|j)sx?$/.test(file) && !forbiddenFile(rel(file)));
    const usedDefaults = new Set();
    for (const [file, items] of fetchReadsOfFiles(own, root, { transportDefaults, used: usedDefaults })) {
      for (const item of items) findings.push({ file: rel(file), line: item.line, message: item.fetch, chain: chain(file) });
    }
    // A reviewed declaration in a file of the graph that holds no default any more is stale: the list must shrink
    // with the code. An entry for a file outside the graph says nothing about this graph.
    for (const entry of transportDefaults) {
      if (files.includes(entry.split("#")[0]) && !usedDefaults.has(entry)) findings.push({ file: "scripts/check-hosted-imports.mjs", line: 0, message: `stale transport default: ${entry} holds no transport default in the hosted graph`, chain: [entry] });
    }
  }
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
  // The file list does not depend on the fetch rule, so the type checker is not built here.
  return checkGraph(entries, { root, checkFetch: false }).files.filter((file) => !file.includes("node_modules/"));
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
