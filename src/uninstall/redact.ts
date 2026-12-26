export function ascii(text: string): string {
  return text.replace(/[^\x20-\x7e]/gu, "?");
}

export function redactSecrets(text: string): string {
  return text
    // The lookbehind only saves time: without it, the search starts again at each letter of a long word.
    .replace(/((?<!\w)\w+:\/\/)[^\s/]*@/gi, "$1")
    .replace(/(\bBearer\s+)[^\s,;"']+/gi, "$1[redacted]")
    .replace(/((?:token|key|secret|password|authorization)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s,;"'&]+/gi, "$1[redacted]")
    .replace(/((?:bearer|token|key|secret|password|authorization)[\s:._=-]+)[\w-]{16,}={0,2}/gi, "$1[redacted]");
}

export function quote(word: string): string {
  return /^[a-zA-Z0-9_./@-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'";
}

export function shellPath(path: string, home: string): string {
  return path.startsWith(home + "/") ? "~/" + quote(path.slice(home.length + 1)) : quote(path);
}
