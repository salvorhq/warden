/**
 * The filter for text that warden update did not write itself: process output, commit subjects, file names and error messages.
 * It is stricter than redactSecrets. After a secret name or an open quote it hides the rest of the line, because the end of a value is not
 * always clear. When a secret option ends a line, it hides the next line.
 *
 * Every pattern must take linear time: a program can print one word of many megabytes. So shorten() first cuts very long runs, and a
 * pattern that starts with a run of characters must not start again inside that run.
 */
import { redactSecrets } from "../uninstall/redact.js";
import { clean } from "./ui.js";

const HIDDEN = "[redacted]";
const NAME = "(?:token|secret|password|passwd|passphrase|passcode|credential|authorization|cookie)";
/** A value in quotes, with spaces and line breaks. */
const QUOTED = String.raw`(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')`;
/** A character of the rest of a line. A backslash at the end of the line continues it on the next line, also after other backslashes. */
const REST = String.raw`(?:\\\r?\n|[^\n])`;
/** A value that starts with a quote, and the rest of its line. The quote can be escaped, as in JSON, or have no end, as in a cut text. */
const VALUE = String.raw`(?:${QUOTED}|\\+["'](?:[\s\S]*?\\["'])?|["'])${REST}*`;
/** The names of secret options. The list is the same before "=", a space and a comma. */
const SECRET = String.raw`(?:${NAME}[\w-]*|phrase|pass|pwd|pw|pin|pat|key|otp|auth|bearer|jwt|session|session-?id|signature)`;
/**
 * A command option with a secret value, such as --password, --db-passwd or -passphrase. Also the npm options for one registry, such as
 * --//example.org/:_auth, and _auth in "npm config set _auth abc".
 */
const OPTION = String.raw`(?:(?:(?:--|(?<![\w-])-)|//[^\s"'\\]{1,200}:)[\w-]{0,40}${SECRET}|(?<![\w-])_(?:auth(?:token)?|password))`;
/** The options for "user:password" in curl and similar programs: -u, -su, -U, --user and --proxy-user. */
const LOGIN = String.raw`(?<![\w-])(?:-[a-z\d#]{0,20}u|--(?:proxy-)?user)`;
/** The same with the value directly after it, as in -fsSuowner:abc. Only curl options without a value can be before the u. Needs the exact case. */
const ATTACHED = String.raw`(?<![\w-])-[\d#BGIJLMNORSVZafgijklnpqsv]{0,20}[uU]`;
/** A part of a word: a text in quotes, a backslash or a character. */
const PART = String.raw`(?:\\*["'][^"'\n]*["']|\\+(?!["'\\])[ \t]?|[^\s"':\\])`;
/**
 * Only before a word with a colon, such as owner:abc or "owner one:abc". "-u root" and "--user status: failed" have no password. A word
 * that is too long for this search counts too.
 */
const PAIR = String.raw`(?=${PART}{0,300}(?:\\*["'][^"'\n:]*:|:\S)|${PART}{300})`;
/** The quote after an option name, and the space before the value. A backslash at the end of a line continues the command. */
const GAP = String.raw`(?:\\*["'])?(?:[ \t]|\\\r?\n)+`;
/**
 * The value of an option: a value in quotes and the rest of its line, or the rest of the line. A program can print its arguments without
 * quotes, and then nothing shows where a value with spaces ends. The second group is a value without quotes, for value().
 */
const WORD = String.raw`(?:[^\s"'\\]*${VALUE}|((?!\n)(?:\\\r?\n|\S)${REST}*))`;
/** The end of a value that is in quotes with its name, as in 'X-Name: value'. The rest of the line goes too. */
const ENDS = { '"': String.raw`(?:(?:\\[\s\S]|[^"\\])*"[^\n]*|[^\n]*)`, "'": String.raw`(?:(?:\\[\s\S]|[^'\\])*'[^\n]*|[^\n]*)` };
/** The step to the next item of a list: a comma or the end of the line. In JSON inside a string, the end of the line is "\\n". */
const NEXT = String.raw`[ \t]*(?:,|\n|\\+[nr])(?:\s|\\+[nrt])*`;

/**
 * HTTP headers that hold no secret. The filter hides the value of every other header after -H and --header, because each service can choose
 * the name of its own header for a token.
 */
const HARMLESS = String.raw`(?i:accept(?:-[\w-]+)?|content-(?:type|length|encoding|disposition|language)|user-agent|host|cache-control|connection|date|etag|if-(?:none-match|modified-since)|range|vary|server|expires|last-modified|pragma|transfer-encoding|x-github-api-version|x-requested-with|x-powered-by)`;
const HEADER = String.raw`(?!${HARMLESS}[ \t]*:)[\w!#$%&*+.^|~{}[\]-]{1,500}[ \t]*[:;]`;
/** curl options without a value. They can be before another option in one word, as in -fsSH. */
const FLAGS = String.raw`(?<![\w-])-[\d#BGIJLMNORSVZafgijklnpqsv]{0,20}`;
/** -H, --header, and http.extraHeader of git. */
const HEADER_OPTION = String.raw`(?:${FLAGS}H|--(?:proxy-)?header|\b[Ee]xtra[Hh]eader)`;
/** Each way from an option to its value: a space, "=", nothing, or the next item of a list, possibly with "npm error" before it. */
const TO_VALUE = String.raw`(?:${GAP}|=|=?\\*["']?${NEXT}(?:[^\n"'\\:]{0,40}(?<![\w-]))?|)`;
/** The options of curl and wget that can hold a secret in any form: a cookie, a login, a header, a body or a certificate with a password. */
const CURL_OPTION = String.raw`(?:${FLAGS}[bdEFuU]|--(?:cookie|user|proxy-user|cert|proxy-cert|data(?:-\w+)?|form(?:-string)?|json|url-query|oauth2-bearer|tlsuser|proxy-tlsuser|(?:post|body)-data)(?![\w-]))`;
/** A cookie after -b without the name of the program: -b name=value, or -b flag; name=value. In curl, a value without "=" is the name of a file. */
const COOKIE = String.raw`(?=\\*["']?[^\s"'=]{1,500}=|[^\s"'=]{500}|[^\n=;]{0,200};(?:\\\r?\n|[^\n=]){0,200}=)`;

/**
 * The address at the end of a command, which can stay after a hidden value: "-b [redacted] https://example.com". Only the last address
 * counts, with nothing or another option after it. With a ";" after it, it can be a part of a cookie.
 */
function address(value: string): string {
  const at = Math.max(value.lastIndexOf(" http://"), value.lastIndexOf(" https://"));
  const end = at < 0 ? "" : value.slice(at);
  return /^ \S+(?: *$| +-)/.test(end) && !end.includes(";") ? end : "";
}

/** Hides the value after the first group, for replace(). The address and the options after it can stay, and they can have such a value too. */
function value(source: string, flags: string): [RegExp, (all: string, option: string, plain?: string) => string] {
  const pattern = new RegExp(source, flags);
  const hide = (_: string, option: string, plain?: string): string => {
    const end = plain === undefined ? "" : address(plain);
    return `${option}${HIDDEN}${end && end.replace(pattern, hide)}`;
  };
  return [pattern, hide];
}

/** The options of curl and wget, from the name of the program to the end of the text. A list of arguments can have one item on each line. */
function hideCurl(text: string): string {
  const at = text.search(/\b(?:curl|wget)\b/i);
  if (at < 0) return text;
  return text.slice(0, at) + text.slice(at)
    .replace(new RegExp(`(${CURL_OPTION}=?\\\\*["']?${NEXT})(?:[^\\n"'\\\\]*${VALUE}|${REST}+)`, "g"), `$1${HIDDEN}`)
    // "-d" in quotes with its value.
    .replace(new RegExp(`(["']${CURL_OPTION}=?)(?=[^\\s"'\\\\,])${REST}+`, "g"), `$1${HIDDEN}`)
    .replace(...value(`(${CURL_OPTION}(?:${GAP}|=|(?=[^\\s"'\\\\,]|["'][^\\s,\\]])))${WORD}`, "g"));
}

function hideHeaders(text: string): string {
  const option = `${HEADER_OPTION}${TO_VALUE}`;
  return text
    // A list of values in an object that a program prints: 'x-auth': [ and the values on the next lines.
    .replace(new RegExp(`((?:${NAME}[\\w-]*|(?<![\\w-])x-[\\w-]+|key)(?:\\\\*["'])?[ \\t]*[:=][ \\t]*)[[{][ \\t]*\\n[^\\]}]*`, "gi"), `$1${HIDDEN}\n`)
    .replace(new RegExp(`(${option}\\\\*\\$?"[ \\t]*${HEADER})${ENDS['"']}`, "g"), `$1 ${HIDDEN}`)
    .replace(new RegExp(`(${option}\\\\*\\$?'[ \\t]*${HEADER})${ENDS["'"]}`, "g"), `$1 ${HIDDEN}`)
    // The option in quotes with its value: "--header=X-Name: value".
    .replace(new RegExp(`("${HEADER_OPTION}=?${HEADER})${ENDS['"']}`, "g"), `$1 ${HIDDEN}`)
    .replace(new RegExp(`('${HEADER_OPTION}=?${HEADER})${ENDS["'"]}`, "g"), `$1 ${HIDDEN}`)
    .replace(new RegExp(`(${option}${HEADER})(?:[^\\n"'\\\\]*${VALUE}|${REST}+)`, "g"), `$1 ${HIDDEN}`)
    // The same names without an option: in JSON, in an object of a program, or in the output of "curl -v".
    .replace(new RegExp(`((?:(?<![\\w-])(?!${HARMLESS}(?![\\w-]))(?:x-[\\w-]+|[\\w-]*[_-](?:api|auth|jwt|pat|signature)|connect\\.sid|jwt|signature|[\\w-]*key[_-]id)|(?<![\\w.-])[\\w.-]*(?:session|sess|session[_-]?id|sessid))(?:\\\\*["'])?[ \\t]*[:=][ \\t]*)(?:${VALUE}|${REST}+)`, "gi"), `$1${HIDDEN}`);
}

/** "owner:abc@" at the end of a text, but not after a "/". */
const BARE_LOGIN = /(?<![\w./:@%+\]-])(?!(?:npm|node|file|link|workspace|patch|git|github):)[\w.%+\]-]+:[^@]+@$/;

/** The same with an email address as the user name, as in "a@b:abc@", or after the port of a URL. "a@npm:b@1.0" and "git@host:a/b@v1" have no password. */
const EMAIL_LOGIN = /(?<=[\w.%+-])(?<!(?<![\w.%+-])git)@(?!(?:npm|node|file|link|workspace|patch|portal|git|github|https?):)[^\s/"'@:]+:[^\s"']*@$/;
/** The password can have a "@". Only for a text without "/". */
const LONG_LOGIN = new RegExp(BARE_LOGIN.source.replace("[^@]+@$", "[^/]+@$"));

/** The longest run of letters, digits, "_" and "-" that the patterns read. */
const MAX_RUN = 500;
/** A secret name at the end of a run, or anywhere in it. */
const LAST_NAME = new RegExp(`[_-]?(?:${SECRET}|api|sess|sessid|session[_-]id|key[_-]id)$`, "i");
const ANY_NAME = new RegExp(NAME, "i");

/**
 * Hide very long runs of characters, such as encoded data. The option at the start and a secret name stay, because they decide what the
 * filter does with the text after the run. A long run of backslashes stays odd or even.
 */
const shorten = (text: string): string => text
  .replace(new RegExp(`(?<![\\w-])[\\w-]{${MAX_RUN + 1},}`, "g"), (run) => /^[-_]+$/.test(run) ? run.slice(0, 100)
    : /^x-/i.test(run) ? run.slice(0, 40) : `${run.startsWith("-") ? run.slice(0, 40) : ""}${HIDDEN}${(LAST_NAME.exec(run.slice(-60)) ?? ANY_NAME.exec(run))?.[0] ?? ""}`)
  .replace(/(?<!\\)\\{65,}/g, (run) => "\\".repeat(64 + run.length % 2));

/** A line with a header that has a login, up to the colon. */
const LOGIN_HEADER = /(?:authorization|cookie)2?(?:\\*["'])?[ \t]*[:=]/i;
/** The header has only the kind of the login, so the next line has the login itself. */
const ONLY_KIND = /authorization(?:\\*["'])?[ \t]*[:=][ \t]*\\*["']?(?:Bearer|Basic|Digest|Token|Negotiate|ApiKey)$/i;
/** A line that starts with spaces but belongs to something else: another field, the end of an object or a line of a stack trace. */
const NO_VALUE = /^[ \t]+(?:["']?[\w-]+["']?:(?:[ \t]|$)|[\]})]|at[ \t])/;
/** The longest text before a header that counts as a prefix of the log. */
const MAX_PREFIX = 200;
/**
 * What a program puts before each line of its log, such as "npm error ", "npm error > " or "12:00:01 [info] ". The numbers can change on each
 * line. The next line can repeat all of it, or leave out the sign at its end, so both forms count.
 */
function logPrefixes(line: string): string[] {
  let end = LOGIN_HEADER.exec(line)?.index ?? 0;
  // "Set-" and "Proxy-" belong to the name of the header.
  while (end > 0 && /[\w-]/.test(line[end - 1]!)) end--;
  if (end > MAX_PREFIX) return [];
  const all = line.slice(0, end).replace(/\d/g, "0");
  return [all, all.replace(/["'<>*][ \t]*$/, "")].filter((prefix) => prefix.trim() !== "");
}
/** Does the line repeat a prefix, with one more space before its text? */
function continues(line: string, prefixes: readonly string[]): boolean {
  const start = line.slice(0, MAX_PREFIX).replace(/\d/g, "0");
  return prefixes.some((prefix) => {
    const name = prefix.trimEnd();
    const gap = prefix.slice(name.length);
    const rest = line.slice(name.length);
    const space = /^[ \t]*/.exec(rest)![0];
    return start.startsWith(name) && space.length > gap.length && space.length < rest.length && !NO_VALUE.test(rest);
  });
}
/** Put the lines of a folded header together: "Cookie: a=1;" and " b=2" on the next line. The patterns then hide all of it. */
function unfold(text: string): string {
  const lines: string[][] = [];
  let header = false;
  let prefixes: string[] = [];
  let kind = false;
  for (const line of text.split("\n")) {
    if (line.trim() && ((header && ((/^[ \t]/.test(line) && !NO_VALUE.test(line)) || continues(line, prefixes))) || (kind && !LOGIN_HEADER.test(line)))) { lines.at(-1)!.push(line.trim()); kind = false; continue; }
    lines.push([line]);
    header = LOGIN_HEADER.test(line);
    prefixes = header ? logPrefixes(line) : [];
    kind = header && ONLY_KIND.test(line.trimEnd());
  }
  return lines.map((parts) => parts.join(" ")).join("\n");
}

export function safe(text: string): string {
  // clean() makes one space of a tab. After the sign of a prefix, that would hide that the line goes on.
  // First remove escape codes and invisible characters. They can split a secret name.
  const visible = hideHeaders(hideCurl(shorten(unfold(clean(text.replace(/\r\n/g, "\n").replace(/([<>*])\t/g, "$1  ")).replace(/\p{Cf}/gu, "")))
    // "-HCookie:" and its value are two items of a list.
    .replace(new RegExp(`(${NAME}[\\w-]*[ \\t]*[:=]\\\\*["']?${NEXT})(?:[^\\n"'\\\\]*${VALUE}|${REST}+)`, "gi"), `$1${HIDDEN}`)))
    .replace(/-----BEGIN [^\n]{0,80}PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*|$)/g, HIDDEN)
    // "Authorization: Basic abc", "_auth = abc", "token=abc", "cookie: a=b; c=d". A value can be on the next line, and a value in quotes
    // can have more than one line. The quote after the name is there in JSON, also in JSON inside a string.
    .replace(new RegExp(`(${NAME}[\\w-]*|pass|pwd|\\bpw|key|_auth|\\botp|(?<=["'])auth(?=\\\\*["']))((?:\\\\*["'])?[ \\t]*[:=][ \\t]*)(?:\\n[ \\t]*)*(?:${VALUE}|${REST}+)`, "gi"), `$1$2${HIDDEN}`)
    // "--auth=abc" and "auth=abc". The option can be in quotes with its value, so the rest of the line goes.
    .replace(new RegExp(`((?:${OPTION}|\\bauth)=)(?:\\n[ \\t]*)*(?:${VALUE}|${REST}+)`, "gi"), `$1${HIDDEN}`)
    // A list of arguments: "--password","a b" in JSON, or the name and the value on two lines. The next line can start with "npm error", a
    // number or a bullet, so all of it goes. A name in quotes without dashes counts too, as in ["Authorization", "Basic abc"].
    .replace(new RegExp(`((?:${OPTION}=?\\\\*["']?|${NAME}[\\w-]*\\\\*["'](?=[ \\t]*,))${NEXT})(?:[^\\n"'\\\\]*${VALUE}|${REST}+)`, "gi"), `$1${HIDDEN}`)
    // "--password abc" and "--password" "abc". "--password=abc" is in the first one.
    .replace(...value(`(${OPTION}${GAP})${WORD}`, "gi"))
    // A value in quotes directly after the name: password "a b", or "password" "a b".
    .replace(new RegExp(`(${NAME}[\\w-]*${GAP})${VALUE}`, "gi"), `$1${HIDDEN}`)
    // "-b name=abc", also in a list or directly after the option.
    .replace(...value(`(${FLAGS}b(?:${GAP}|=|=?\\\\*["']?${NEXT}|))${COOKIE}${WORD}`, "g"))
    // "cookie a=b; c=d" without a colon.
    .replace(/(\bcookies?[ \t]+)(?=[^\s=]+=)(?:\\\r?\n|[^\n])+/gi, `$1${HIDDEN}`)
    // "-fsSuowner:abc". When the option is in quotes with its value, the user name can have a space, and the rest of the line goes.
    .replace(new RegExp(`(["'](?:${ATTACHED}|--(?:proxy-)?user=))(?=[^"'\\n]*:)${REST}+`, "g"), `$1${HIDDEN}`)
    .replace(...value(`(${ATTACHED})${PAIR}${WORD}`, "g"))
    // "-u owner:abc", "--user=owner:abc" and "-u" "owner:abc". Then the same in a list of arguments, as above.
    .replace(...value(`(${LOGIN}(?:${GAP}|=))${PAIR}${WORD}`, "gi"))
    .replace(new RegExp(`(${LOGIN}=?\\\\*["']?${NEXT})(?=[^\\n]{0,1000}:\\S|[^\\n"']{0,1000}["'][^"'\\n]{0,1000}:|[^\\n]{1000})(?:[^\\n"'\\\\]*${VALUE}|${REST}+)`, "gi"), `$1${HIDDEN}`)
    .replace(new RegExp(`(\\bBearer[ \\t]+)${VALUE}`, "gi"), `$1${HIDDEN}`)
    .replace(/(\b(?:Basic|Digest|Token)[ \t]+)[\w+/.~-]{16,}={0,2}/gi, `$1${HIDDEN}`)
    // A password with "/" or "@" in a URL. The first pattern finds the part of a word before its last "@", so nothing is read twice.
    .replace(/(?<![^\s"'])[^\s"']+@/g, (part) => {
      const shown = part.replace(/(:\/\/)[^\s/"'@:]*:(?!\d+\/)[^\s"']*@/g, `$1${HIDDEN}@`).replace(EMAIL_LOGIN, `@${HIDDEN}@`);
      return shown.includes("/") ? shown : shown.replace(LONG_LOGIN, `${HIDDEN}@`);
    })
    // A login without a scheme: "owner:abc@proxy:8080". "npm:name@1.0.0" is a package.
    .replace(/(?<![^\s"'/@])[^\s"'/@]+@(?=[\w[])/g, (part, at: number, all: string) => /[/@]/.test(all[at - 1] ?? "")
      ? `/${part}`.replace(BARE_LOGIN, `${HIDDEN}@`).slice(1) : part.replace(BARE_LOGIN, `${HIDDEN}@`))
    // The values in the address of a page: "?sig=abc&code=abc".
    .replace(/([?&][\w.%~[\]-]+=)[^\s&"'<>\\]+/g, `$1${HIDDEN}`)
    // "machine example.com login owner password abc" in a netrc file, "docker login -p abc" and "sshpass -p abc".
    .replace(/(\blogin[ \t]+\S+[ \t]+password[ \t]+)[^\n]+/gi, `$1${HIDDEN}`)
    .replace(/(\b(?:login|sshpass|mysql\w*|mariadb[\w-]*)\b[^\n]{0,300}?[ \t]-p[ \t=]*)[^\n]+/g, `$1${HIDDEN}`)
    // Warden agent tokens: "wdn_" and 43 characters. A cut token is also secret.
    .replace(/wdn_[\w-]{8,}/g, HIDDEN)
    // Tokens with a known form, without a name beside them.
    .replace(/\b(?:gh[a-z]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{16,}|npm_[A-Za-z0-9]{30,}|sk-[\w-]{16,}|xox[a-z]-[\w-]{10,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|eyJ[\w-]{8,}\.[\w.-]+)/g, HIDDEN);
  return redactSecrets(visible);
}
