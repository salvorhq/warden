/** remove secrets from memory text before Warden stores it. The log keeps the type and the count, never the secret. */

export type RedactionType =
  | "private_key" | "url_credentials" | "anthropic_key" | "openai_key" | "github_token" | "gitlab_token" | "aws_access_key"
  | "slack_token" | "google_api_key" | "google_oauth_token" | "stripe_key" | "render_key" | "tailscale_key" | "npm_token"
  | "huggingface_token" | "sendgrid_key" | "telegram_bot_token" | "jwt" | "bearer_token" | "auth_header" | "cookie" | "credential_pair"
  | "secret_assignment" | "high_entropy" | "hex_token"
  /** Set by "warden memory forget", never by redact(). */
  | "forgotten";

export interface Redaction { type: RedactionType; count: number }

const mark = (type: RedactionType) => `[REDACTED:${type}]`;

/** A value that is already redacted, or a placeholder such as $TOKEN, <token> or ${TOKEN}, is not a secret. */
const placeholder = (value: string) => /^(?:\[REDACTED|\$|<|\{|%|\*{3})/.test(value) || value.includes("[REDACTED:");

/** Values that say something about a secret, not the secret itself ("password: required", "auth=false"). */
const STOP_VALUES = new Set([
  "true", "false", "yes", "no", "on", "off", "none", "null", "nil", "undefined", "empty", "unset", "set", "required", "optional",
  "needed", "unknown", "missing", "hidden", "redacted", "secret", "private", "changed", "reset", "rotated", "expired", "invalid",
  "valid", "wrong", "incorrect", "stored", "saved", "kept", "managed", "in", "on", "at", "the", "a", "an", "not", "also", "still",
  "now", "same", "different", "here", "there", "below", "above", "see", "ask", "use", "from", "via", "never", "always", "only",
  "strong", "weak", "long", "short", "n/a", "tbd", "todo", "xxx",
]);
const stopValue = (value: string) => STOP_VALUES.has(value.toLowerCase());

/** Name parts that make NAME=value a secret: DB_PASS, API_KEY, githubToken, session-cookie, X_AUTH. */
const SENSITIVE_PARTS = new Set([
  "key", "keys", "pass", "passwd", "password", "passwords", "passphrase", "passcode", "pwd", "pin", "token", "tokens", "secret",
  "secrets", "auth", "cookie", "cookies", "credential", "credentials", "creds", "apikey", "privatekey",
]);
/** These words make a name sensitive anywhere in it, such as DBPASSWORD or slacktoken. */
const SENSITIVE_INSIDE = /password|passwd|passphrase|secret|token|apikey|api_key|credential/i;

const nameParts = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
export const sensitiveName = (name: string) => SENSITIVE_INSIDE.test(name) || nameParts(name).some((p) => SENSITIVE_PARTS.has(p));
/** API_KEY, db.pass, apiKey, X-Auth: a name from code or config, not a plain word such as "Token". */
const codeName = (name: string) => /[_.\-0-9]/.test(name) || /[a-z][A-Z]/.test(name) || (/[A-Z]/.test(name) && name === name.toUpperCase());

/** Bits per character. */
const shannon = (value: string) => {
  const counts = new Map<string, number>();
  for (const c of value) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / value.length) * Math.log2(n / value.length);
  return bits;
};

/**
 * A long random value: 20+ characters, upper case, lower case and digits, and 3.5+ bits per character.
 * Hex values (git SHAs, UUIDs), paths and URLs are not random secrets here.
 */
export function highEntropy(value: string): boolean {
  if (value.length < 20) return false;
  if (/^[0-9a-f-]+$/i.test(value)) return false;
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|\/|~\/|\.\.?\/)/i.test(value)) return false;
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/[0-9]/.test(value)) return false;
  return shannon(value) >= 3.5;
}

/** Sentence marks after a bare value are not part of it: "password: hunter2." */
const splitTail = (value: string) => {
  const core = value.replace(/[.!?:)\]]+$/, "");
  return { core, tail: value.slice(core.length) };
};

const HTTP_SCHEMES = new Set(["bearer", "basic", "digest", "token", "bot", "negotiate", "ntlm", "apikey", "aws4-hmac-sha256"]);

/** "Authorization: Basic xyz" or "Authorization: xyz". Prose such as "Authorization: see the docs" stays. */
function authHeader(name: string, sep: string, rest: string): string | null {
  const quote = /^["'`]/.test(rest) ? rest[0]! : "";
  const body = rest.slice(quote.length);
  const parts = /^(\S+)(?:([ \t]+)(\S+))?([\s\S]*)$/.exec(body);
  if (!parts) return null;
  const [, first, gap, second, after] = parts as unknown as [string, string, string | undefined, string | undefined, string];
  const strip = (v: string) => v.replace(/["'`,;]+$/, "");
  if (second !== undefined && HTTP_SCHEMES.has(first.toLowerCase())) {
    const cred = strip(second);
    if (!cred || placeholder(cred)) return null;
    return `${name}${sep}${quote}${first}${gap}${mark("auth_header")}${second.slice(cred.length)}${after}`;
  }
  if (second === undefined && !after.trim()) {
    const cred = strip(first);
    if (!cred || placeholder(cred) || HTTP_SCHEMES.has(cred.toLowerCase())) return null;
    return `${name}${sep}${quote}${mark("auth_header")}${first.slice(cred.length)}${after}`;
  }
  return null;
}

/**
 * A value in prose that looks like a token, not a word: "kit_AbC123xyz789", not "gpt-4o-mini" or "rotated".
 * 10+ characters from a token alphabet, a letter and a digit, and one of: upper and lower case, "_", 4+ digits.
 */
export function tokenLike(value: string): boolean {
  if (value.length < 10 || !/^[A-Za-z0-9_.+/=-]+$/.test(value)) return false;
  if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) return false;
  if (/^(?:\/|\.\.?\/)/.test(value) || /^v?\d+(?:\.\d+)+/.test(value)) return false;
  return (/[a-z]/.test(value) && /[A-Z]/.test(value)) || value.includes("_") || (value.match(/\d/g)?.length ?? 0) >= 4 || highEntropy(value);
}

/** The words for a key in prose: "the API token for Kit is ...", "my access key was ...". */
const KEY_WORDS = "(?:(?:api|access|auth|bot|app|secret|private|personal[ \\t]+access)[ \\t]+)?(?:token|key|secret|credential)s?";

/** The words of the plain-language rules, and an optional "for the router" between the word and the value. */
const SECRET_WORDS = "pass(?:word|wd|code|phrase)|pin(?:[ \\t]+(?:code|number))?";
const ABOUT = "(?:[ \\t]+(?:for|to|of|on)[ \\t]+[^\\n:=.,;!?\"'`[\\]]{1,40}?)?";

/** The cue words for a user/password pair: "credentials are a/b", "creds: a/b", "username and password are a/b". */
const CREDENTIAL_WORDS =
  "(?:log-?in|sign-?in)(?:[ \\t]+(?:details|info))?|credentials?|creds|user(?:name)?[ \\t]*(?:and|&|\\/)[ \\t]*pass(?:word|wd)?s?";
/** Pairs that are prose, not a login: "the credentials are read/write". */
const PROSE_PAIRS = new Set(["read/write", "and/or", "input/output", "client/server", "public/private", "user/group"]);

/** Words before a hex value that make it an auth value: "x-api-key 9f86d0...", "auth token 0123ab...". */
const HEX_AUTH_CUE = /(?<![a-z])(?:authorization|auth(?:entication)?|bearer|tokens?|api[ _-]?keys?|x-api-key|secrets?)(?![a-z])/i;
/** A git word directly before a hex value: "commit 1a2b...", "sha: ...", "git show ...", ".../commit/...". */
const GIT_BEFORE =
  /(?:(?<![a-z])(?:commits?|sha(?:1|256)?|rev(?:ision)?|tree|blob|head|merge)|(?<![a-z])git[ \t]+(?:show|checkout|switch|revert|cherry-pick|reset|log|diff|rebase|merge|tag|branch|bisect|blame)(?:[ \t]+-{1,2}[a-z-]+)*)[ \t:=#@/`'"(]*$/i;
/** A git word near a hex value: "fixed in commit abc, see 1a2b...". */
const GIT_NEAR = /(?<![a-z])(?:git|commits?|sha(?:1|256)?|revision|cherry-pick|rebase)(?![a-z])/i;

type Rule = {
  type: RedactionType;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string | null;
  /** When set, called instead of `replace` with the text before the match on the same line (up to 48 characters). */
  inContext?: (match: string, before: string) => string | null;
};

const token = (type: RedactionType, pattern: RegExp): Rule => ({ type, pattern, replace: () => mark(type) });

/**
 * NAME=value, NAME: value, "NAME": "value", export NAME='value'. Group 1: quote of the name, 2: name, 3: separator,
 * 4: quote of the value, 5: quoted value, 6: bare value.
 */
const ASSIGNMENT = /(["'`]?)\b([A-Za-z_][A-Za-z0-9_.-]*)\1([ \t]*(?::|=(?![=>~]))[ \t]*)(?:(["'`])([^"'`\n]*)\4|([^\s"'`,;]+))/g;

type Assigned = { value: string; tail: string; colonBare: boolean; rebuild: (type: RedactionType) => string };
function assigned(groups: string[]): Assigned | null {
  const [kq, name, sep, vq, quoted, bare] = groups as [string, string, string, string | undefined, string | undefined, string | undefined];
  const colonBare = sep.includes(":") && bare !== undefined;
  const { core, tail } = bare !== undefined ? splitTail(bare) : { core: quoted ?? "", tail: "" };
  if (!core || placeholder(core)) return null;
  // "https://..." after "Token:" is a URL. URL passwords have their own rule.
  if (bare !== undefined && (/^\/\//.test(core) || /^[a-z][a-z0-9+.-]*:\/\//i.test(core))) return null;
  return {
    value: core, tail, colonBare,
    rebuild: (type) => (vq ? `${kq}${name}${kq}${sep}${vq}${mark(type)}${vq}` : `${kq}${name}${kq}${sep}${mark(type)}${tail}`),
  };
}

/** Order matters: the wide shapes (key blocks, URLs, headers) run first, then the token shapes, then the assignments. */
const RULES: Rule[] = [
  {
    type: "private_key",
    // PEM and PGP blocks. A block without an END line is redacted to the end of the text.
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g,
    replace: () => mark("private_key"),
  },
  {
    type: "url_credentials",
    // The password part can hold "/" or "#". Redaction wins over a rare false match.
    // the host does not matter (localhost, 127.0.0.1 and [::1] too), and the user name can be empty (redis://:pass@host).
    pattern: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s:@/?#]*):([^\s@]+)@/gi,
    replace: (_m, scheme) => `${scheme}${mark("url_credentials")}@`,
  },
  token("anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{20,}/g),
  token("openai_key", /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g),
  token("stripe_key", /\b[rs]k_(?:live|test)_[A-Za-z0-9]{10,}/g),
  token("github_token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g),
  token("gitlab_token", /\bglpat-[A-Za-z0-9_-]{20,}/g),
  token("aws_access_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g),
  token("slack_token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/g),
  token("google_api_key", /\bAIza[0-9A-Za-z_-]{35}/g),
  // ya29. access tokens and 1// refresh tokens.
  token("google_oauth_token", /(?:\bya29\.[0-9A-Za-z_-]{20,}|(?<![\w/:])1\/\/[0-9A-Za-z_-]{20,})/g),
  token("render_key", /\brnd_[A-Za-z0-9]{20,}/g),
  token("tailscale_key", /\btskey-[A-Za-z0-9-]{16,}/g),
  token("npm_token", /\bnpm_[A-Za-z0-9]{30,}/g),
  token("huggingface_token", /\bhf_[A-Za-z0-9]{30,}/g),
  token("sendgrid_key", /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g),
  // Telegram bot tokens: <bot id>:<35 characters>, also in a sentence, in a URL (".../bot<id>:...") or glued to punctuation.
  token("telegram_bot_token", /(?<!\d)\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g),
  token("jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g),
  {
    // "Bearer abc...", "bearer abc...". A short word after "bearer" is prose: "bearer tokens go in the header".
    type: "bearer_token",
    pattern: /\b(bearer)(\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi,
    replace: (_m, word, space, value) =>
      placeholder(value!) || (value!.length < 16 && !/[^A-Za-z]/.test(value!)) ? null : `${word}${space}${mark("bearer_token")}`,
  },
  {
    // Authorization: Basic xyz, "Authorization": "Token xyz", Proxy-Authorization: xyz.
    type: "auth_header",
    pattern: /(["'`]?)\b((?:Proxy-)?Authorization)\1([ \t]*:[ \t]*)([^\n]*)/gi,
    replace: (_m, kq, name, sep, rest) => authHeader(`${kq}${name}${kq}`, sep!, rest!),
  },
  {
    // Cookie: session=abc; Set-Cookie: id=xyz. The whole value goes. "Cookie: chocolate chip" has no "=" and stays.
    type: "cookie",
    pattern: /^([ \t]*(?:[-*>][ \t]*)?(?:Set-)?Cookie)([ \t]*:[ \t]*)(\S[^\n]*)$/gim,
    replace: (_m, name, sep, value) => (/=/.test(value!) && !placeholder(value!) ? `${name}${sep}${mark("cookie")}` : null),
  },
  {
    // credentials are alice/hunter2, creds: alice / hunter2, the login for the NAS is admin/S3cret, username and password
    // are a/b. The value pair goes and the cue stays. Prose pairs, stop words, paths and URLs stay.
    type: "credential_pair",
    pattern: new RegExp(
      `\\b(${CREDENTIAL_WORDS})(${ABOUT})([ \\t]*[:=][ \\t]*|[ \\t]+(?:is|are|was|were)[ \\t]+)(["'\`]?)([^\\s/"'\`]+)([ \\t]*\\/[ \\t]*)([^\\s"'\`]+)\\4`, "gi"),
    replace: (_m, word, about, sep, quote, user, slash, pass) => {
      const { core } = splitTail(pass!.replace(/[,;]+$/, ""));
      if (!core || placeholder(user!) || placeholder(core) || (stopValue(user!) && stopValue(core))) return null;
      // "the login is at /settings": a space before the slash and none after it starts a path.
      if (/^[ \t]+\/$/.test(slash!)) return null;
      if (/^[~.]+$/.test(user!) || user!.endsWith(":") || PROSE_PAIRS.has(`${user}/${core}`.toLowerCase())) return null;
      return `${word}${about}${sep}${quote}${mark("credential_pair")}${quote}${pass!.slice(core.length)}`;
    },
  },
  {
    // the password is hunter2, my pin is 1234, the password for the router was "abc def".
    type: "secret_assignment",
    pattern: new RegExp(`\\b(${SECRET_WORDS})(${ABOUT})([ \\t]+(?:is|was|equals)[ \\t]+)(?:(["'\`])([^"'\`\\n]+)\\4|([^\\s"'\`]+))`, "gi"),
    replace: (_m, word, about, sep, quote, quoted, bare) => {
      if (quote) return placeholder(quoted!) ? null : `${word}${about}${sep}${quote}${mark("secret_assignment")}${quote}`;
      const { core, tail } = splitTail(bare!);
      if (!core || placeholder(core) || stopValue(core)) return null;
      return `${word}${about}${sep}${mark("secret_assignment")}${tail}`;
    },
  },
  {
    // the API token for Kit is kit_AbC123xyz, the key was "AbC123xyz789". The value must look like a token,
    // so prose stays: "the key is to keep it short", "the token is valid for 3600 seconds".
    type: "secret_assignment",
    pattern: new RegExp(`\\b(${KEY_WORDS})(${ABOUT})([ \\t]+(?:is|was|equals)[ \\t]+)(?:(["'\`])([^"'\`\\s]+)\\4|([^\\s"'\`]+))`, "gi"),
    replace: (_m, word, about, sep, quote, quoted, bare) => {
      if (quote) return tokenLike(quoted!) ? `${word}${about}${sep}${quote}${mark("secret_assignment")}${quote}` : null;
      // "kit_AbC123xyz789, and" or "kit_AbC123xyz789." keeps the sentence marks.
      const { core, tail } = splitTail(bare!.replace(/[,;]+$/, ""));
      if (!tokenLike(core) || placeholder(core)) return null;
      return `${word}${about}${sep}${mark("secret_assignment")}${bare!.slice(core.length)}`;
    },
  },
  {
    // password: hunter2, PIN: 1234, password for the NAS: correct horse battery staple. The rest of the line goes.
    // A Markdown heading with words after the label ("## Password: rotation policy") is a title, not a secret.
    type: "secret_assignment",
    pattern: new RegExp(`^([^\\n]*?)\\b(${SECRET_WORDS})(${ABOUT})([ \\t]*:[ \\t]*)([^\\n]*\\S)`, "gim"),
    replace: (_m, before, word, about, sep, rest) => {
      const first = rest!.replace(/^["'`]/, "").split(/[\s"'`]/)[0]!;
      const { core } = splitTail(first);
      if (!core || placeholder(core) || stopValue(core)) return null;
      if (/^[ \t]*#/.test(before!) && /^[A-Za-z]+$/.test(core) && /\s/.test(rest!.trim())) return null;
      return `${before}${word}${about}${sep}${mark("secret_assignment")}`;
    },
  },
  {
    // DB_PASS=abc, API_KEY: "abc", githubToken=abc, "password": "abc". Redaction wins on an assignment line.
    type: "secret_assignment",
    pattern: ASSIGNMENT,
    replace: (_m, ...groups) => {
      if (!sensitiveName(groups[1]!)) return null;
      const a = assigned(groups);
      if (!a || stopValue(a.value)) return null;
      // "Token: ask the owner" stays: a plain word with a bare colon needs a value that looks like a secret.
      if (a.colonBare && !codeName(groups[1]!) && !(a.value.length >= 8 && /[^A-Za-z]/.test(a.value)) && !highEntropy(a.value)) return null;
      return a.rebuild("secret_assignment");
    },
  },
  {
    // Any long random value on a NAME=value or NAME: value line, whatever the name.
    type: "high_entropy",
    pattern: ASSIGNMENT,
    replace: (_m, ...groups) => {
      const a = assigned(groups);
      return a && highEntropy(a.value) ? a.rebuild("high_entropy") : null;
    },
  },
  {
    // hex auth values. 32+ hex characters after an auth word, or any 40+ hex run on its own. A git word directly
    // before the value keeps it (commit SHAs), and a git word nearby keeps a run without an auth word. UUIDs have
    // runs of 12 or less, so they stay. A value needs a digit and a letter, so long numbers stay.
    type: "hex_token",
    pattern: /(?<![0-9A-Za-z_])[0-9a-f]{32,}(?![0-9A-Za-z_])/gi,
    replace: () => null,
    inContext: (match, before) => {
      if (!/\d/.test(match) || !/[a-f]/i.test(match) || GIT_BEFORE.test(before)) return null;
      if (HEX_AUTH_CUE.test(before)) return mark("hex_token");
      return match.length >= 40 && !GIT_NEAR.test(before) ? mark("hex_token") : null;
    },
  },
];

export function redact(text: string): { text: string; redactions: Redaction[] } {
  const counts = new Map<RedactionType, number>();
  let out = text;
  for (const rule of RULES) {
    out = out.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
      const groups = rest.slice(0, -2) as string[];
      let replaced: string | null;
      if (rule.inContext) {
        const offset = rest.at(-2) as number;
        const line = (rest.at(-1) as string).slice(Math.max(0, offset - 48), offset);
        replaced = rule.inContext(match, line.slice(line.lastIndexOf("\n") + 1));
      } else {
        replaced = rule.replace(match, ...groups);
      }
      if (replaced === null) return match;
      counts.set(rule.type, (counts.get(rule.type) ?? 0) + 1);
      return replaced;
    });
  }
  const redactions = [...counts].map(([type, count]) => ({ type, count })).sort((a, b) => a.type.localeCompare(b.type));
  return { text: out, redactions };
}
