import { SourceUnavailableError } from "../messages/types.js";

/** A Drive query that Warden cannot translate. The search is not sent. */
export class DriveQueryError extends SourceUnavailableError {
  constructor(reason: string) { super(`Warden cannot send this Google Drive query through MCP: ${reason}.`); this.name = "DriveQueryError"; }
}

const EQUALS = ["=", "!="];
const COMPARES = ["=", "!=", "<", "<=", ">", ">="];
/** Terms with a quoted value: the MCP name and the operators that both sides know. */
const TEXT_TERMS = new Map([
  ["name", { to: "title", ops: ["contains", ...EQUALS] }], ["fullText", { to: "fullText", ops: ["contains"] }], ["mimeType", { to: "mimeType", ops: ["contains", ...EQUALS] }],
  ["modifiedTime", { to: "modifiedTime", ops: COMPARES }], ["createdTime", { to: "createdTime", ops: COMPARES }], ["viewedByMeTime", { to: "viewedByMeTime", ops: COMPARES }],
]);
const FLAG_TERMS = new Set(["trashed", "starred", "sharedWithMe"]);
/** `'value' in <collection>` */
const COLLECTIONS = new Map([["parents", (v: string) => `parentId = ${v}`], ["owners", (v: string) => `owner = ${v}`],
  ["writers", (v: string) => `${v} in writers`], ["readers", (v: string) => `${v} in readers`]]);

function tokens(q: string): string[] {
  const out: string[] = [];
  const text = q.trimEnd();
  const token = /\s*(?:'(?:\\'|[^'\\])*'|<=|>=|!=|=|<|>|[()]|[A-Za-z]+)/y;
  while (token.lastIndex < text.length) {
    const at = token.lastIndex;
    const m = token.exec(text);
    // Google documents \' as the only escape of search_files. A value with another backslash could end at another place
    // on Google's side, so it is refused here too.
    if (!m) throw new DriveQueryError(`the text at position ${at} is not supported`);
    out.push(m[0].trim());
  }
  return out;
}

/** Translates a Drive REST query (files.list `q`) into the query of the MCP tool search_files. Anything else throws. */
export function toMcpDriveQuery(q: string): string {
  const list = tokens(q);
  let at = 0;
  const next = (): string => {
    const token = list[at++];
    if (token === undefined) throw new DriveQueryError("it ends too early");
    return token;
  };
  const quoted = (): string => {
    const token = next();
    if (!token.startsWith("'")) throw new DriveQueryError("a quoted value is missing");
    return token;
  };
  const clause = (): string => {
    const token = next();
    if (token === "not") return `not ${clause()}`;
    if (token === "(") {
      const inner = expression();
      if (next() !== ")") throw new DriveQueryError("a bracket is not closed");
      return `(${inner})`;
    }
    if (token.startsWith("'")) {
      if (next() !== "in") throw new DriveQueryError("a value has no term");
      const write = COLLECTIONS.get(next());
      if (!write) throw new DriveQueryError("a collection is not supported");
      return write(token);
    }
    const op = next();
    const term = TEXT_TERMS.get(token);
    if (term?.ops.includes(op)) return `${term.to} ${op} ${quoted()}`;
    if (FLAG_TERMS.has(token) && EQUALS.includes(op)) {
      const value = next();
      if (value === "true" || value === "false") return `${token} ${op} ${value}`;
    }
    throw new DriveQueryError("a term or its operator is not supported");
  };
  const expression = (): string => {
    let out = clause();
    let joined: string | undefined;
    while (list[at] === "and" || list[at] === "or") {
      const word = next();
      // The two sides can bind "and" and "or" in another order. Brackets make it clear.
      if (joined !== undefined && joined !== word) throw new DriveQueryError("\"and\" and \"or\" are mixed without brackets");
      joined = word;
      out += ` ${word} ${clause()}`;
    }
    return out;
  };
  const out = expression();
  if (at !== list.length) throw new DriveQueryError("it has extra text at the end");
  return out;
}
