/**
 * The text of an HTML email for the approval and the forward of a Gmail change. It reads tags as the HTML standard does
 * (WHATWG HTML, 13.2.5). It reads no CSS, so a text that a style hides is in it too. The read tools have htmlToText.
 * Where the standard hides all text after a tag, a comment or a <style> that never closes, this text stays.
 */

/** The names of U+00A0 to U+00FF, in their order. HTML reads them, and the names in BASIC, also without the semicolon. */
const LATIN = ("nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest "
  + "Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig "
  + "agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml").split(" ");
const BASIC: Array<[string, string]> = [["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["AMP", "&"], ["LT", "<"], ["GT", ">"], ["QUOT", '"'], ["COPY", "\u00a9"], ["REG", "\u00ae"]];
/** The other names of HTML 4, and the names of ASCII characters. Each one needs its semicolon. */
const OTHER = "apos:27 excl:21 num:23 dollar:24 percnt:25 lpar:28 rpar:29 ast:2a plus:2b comma:2c period:2e sol:2f colon:3a semi:3b equals:3d quest:3f commat:40 lbrack:5b lsqb:5b bsol:5c rbrack:5d rsqb:5d Hat:5e lowbar:5f grave:60 lbrace:7b lcub:7b verbar:7c vert:7c rbrace:7d rcub:7d Tab:9 NewLine:a "
  + "OElig:152 oelig:153 Scaron:160 scaron:161 Yuml:178 fnof:192 circ:2c6 tilde:2dc "
  + "Alpha:391 Beta:392 Gamma:393 Delta:394 Epsilon:395 Zeta:396 Eta:397 Theta:398 Iota:399 Kappa:39a Lambda:39b Mu:39c Nu:39d Xi:39e Omicron:39f Pi:3a0 Rho:3a1 Sigma:3a3 Tau:3a4 Upsilon:3a5 Phi:3a6 Chi:3a7 Psi:3a8 Omega:3a9 "
  + "alpha:3b1 beta:3b2 gamma:3b3 delta:3b4 epsilon:3b5 zeta:3b6 eta:3b7 theta:3b8 iota:3b9 kappa:3ba lambda:3bb mu:3bc nu:3bd xi:3be omicron:3bf pi:3c0 rho:3c1 sigmaf:3c2 sigma:3c3 tau:3c4 upsilon:3c5 phi:3c6 chi:3c7 psi:3c8 omega:3c9 thetasym:3d1 upsih:3d2 piv:3d6 "
  + "ensp:2002 emsp:2003 thinsp:2009 ZeroWidthSpace:200b zwnj:200c zwj:200d lrm:200e rlm:200f hyphen:2010 ndash:2013 mdash:2014 lsquo:2018 rsquo:2019 sbquo:201a ldquo:201c rdquo:201d bdquo:201e dagger:2020 Dagger:2021 bull:2022 hellip:2026 permil:2030 prime:2032 Prime:2033 lsaquo:2039 rsaquo:203a oline:203e frasl:2044 NoBreak:2060 euro:20ac "
  + "image:2111 weierp:2118 real:211c trade:2122 alefsym:2135 larr:2190 uarr:2191 rarr:2192 darr:2193 harr:2194 crarr:21b5 lArr:21d0 uArr:21d1 rArr:21d2 dArr:21d3 hArr:21d4 "
  + "forall:2200 part:2202 exist:2203 empty:2205 nabla:2207 isin:2208 notin:2209 ni:220b prod:220f sum:2211 minus:2212 lowast:2217 radic:221a prop:221d infin:221e ang:2220 and:2227 or:2228 cap:2229 cup:222a int:222b there4:2234 sim:223c cong:2245 asymp:2248 ne:2260 equiv:2261 le:2264 ge:2265 "
  + "sub:2282 sup:2283 nsub:2284 sube:2286 supe:2287 oplus:2295 otimes:2297 perp:22a5 sdot:22c5 lceil:2308 rceil:2309 lfloor:230a rfloor:230b lang:27e8 rang:27e9 loz:25ca check:2713 cross:2717 spades:2660 clubs:2663 hearts:2665 diams:2666";
/** The names that work without a semicolon. */
const SHORT: ReadonlyMap<string, string> = new Map([...LATIN.map((name, i): [string, string] => [name, String.fromCharCode(0xa0 + i)]), ...BASIC]);
const NAMED: ReadonlyMap<string, string> = new Map([...SHORT, ...OTHER.split(" ").map((entry): [string, string] => { const [name, hex] = entry.split(":"); return [name!, String.fromCodePoint(Number.parseInt(hex!, 16))]; })]);
/** The numbers 128 to 159 are characters of windows-1252. 0: the number stays. */
const WINDOWS = [0x20ac, 0, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0, 0x17d, 0, 0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0, 0x17e, 0x178] as const;

function numbered(digits: string): string {
  const code = /^x/i.test(digits) ? Number.parseInt(digits.slice(1), 16) : Number.parseInt(digits, 10);
  if (!code || code > 0x10ffff || code >= 0xd800 && code <= 0xdfff) return "\ufffd";
  return String.fromCodePoint(WINDOWS[code - 128] || code);
}
/** An unknown name stays as it is, so the owner sees it. `attribute`: in a link, "&copy=1" is a parameter and not a sign. */
function decode(text: string, attribute = false): string {
  return text.replace(/&(?:#(\d+|x[0-9a-f]+);?|([a-z][a-z0-9]*)(;?))/gi, (whole: string, digits: string | undefined, name: string, end: string, at: number) => {
    if (digits !== undefined) return numbered(digits);
    const full = end ? NAMED.get(name) : undefined;
    if (full !== undefined) return full;
    for (let size = Math.min(name.length, 6); size > 1; size--) {
      const char = SHORT.get(name.slice(0, size));
      if (char === undefined) continue;
      if (attribute && (size < name.length || !end && text[at + whole.length] === "=")) return whole;
      return char + name.slice(size) + end;
    }
    return whole;
  });
}

/** An element that starts and ends a line. */
const BLOCKS: ReadonlySet<string> = new Set(("address article aside blockquote body center dd details dialog dir div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hr html legend li "
  + "listing main menu nav ol optgroup option p pre search section summary textarea title ul xmp").split(" "));
/** An element that keeps the spaces and line breaks of its text. */
const EXACT: ReadonlySet<string> = new Set(["listing", "pre", "textarea", "xmp"]);
/** An element without tags in it: only its own end tag ends it. "hidden": a mail reader does not show the text. */
const RAW: ReadonlyMap<string, "hidden" | "entities" | "plain"> = new Map([["script", "hidden"], ["style", "hidden"], ["title", "hidden"], ["textarea", "entities"], ["xmp", "plain"]]);

/** The text as it grows, with the white space rules of a mail reader. */
class Layout {
  out = "";
  /** The current line has no character. */
  private empty = true;
  /** No text since the start of the line or of the cell, so a space or the start of a block changes nothing. */
  private fresh = true;
  private space = false;
  /** A line break that comes before the next text. "row": it is there also when the next cell has no text. */
  private pending: null | "block" | "row" = null;

  private add(text: string): void {
    this.out += text;
    this.empty = text.endsWith("\n");
    this.fresh = this.empty;
    this.space = false;
  }
  private flush(): void {
    if (this.pending) this.add("\n");
    this.pending = null;
  }
  exact(text: string): void {
    if (!text) return;
    this.flush();
    this.add(text);
  }
  /** HTML shows a run of white space as one space. A no-break space is a character. */
  text(text: string): void {
    const words = text.replace(/[ \t\n\f\r]+/g, " ");
    if (words.startsWith(" ") && !this.fresh) this.space = true;
    const start = words.startsWith(" ") ? 1 : 0;
    const end = words.endsWith(" ") ? words.length - 1 : words.length;
    if (end <= start) return;
    const gap = this.space && !this.pending ? " " : "";
    this.flush();
    this.add(gap + words.slice(start, end));
    this.space = end < words.length;
  }
  /** An explicit line break. Each one counts. */
  br(): void { this.flush(); this.add("\n"); }
  block(): void { if (!this.fresh) this.pending ??= "block"; this.space = false; }
  /** The end of a table row. `from`: the length of the text at the start of the row. A row without text is an empty line. */
  rowEnd(from: number): void {
    if (this.out.length === from) { this.flush(); this.pending = "row"; }
    else if (!this.empty) this.pending = "row";
    this.space = false;
  }
  /** Text before the table is not in its first cell. */
  rowStart(): void { this.block(); if (this.pending) this.pending = "row"; }
  /** The boundary between two cells. */
  cell(): void {
    if (this.pending === "row") this.flush();
    this.pending = null;
    this.add("\t");
    this.empty = false;
    this.fresh = true;
  }
  /** The address of a link, right after its label. `from`: the length of the text before the label. */
  address(href: string, from: number): void {
    if (this.out.length === from) this.flush();
    const { space, pending } = this;
    this.add(`${this.fresh ? "" : " "}(${href})`);
    this.space = space && !pending;
  }
}

/** The end of the tag whose attributes start at `at`, and its href. null: no ">" outside a quoted value. */
function attributes(html: string, at: number): { end: number; href: string | undefined } | null {
  // A quote that never closes is a usual character. A quote inside an unquoted value, such as a=it's, is one too.
  const next = /[\s/]*(?:([^\s/>][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*))?)?)?/y;
  let href: string | undefined;
  for (;;) {
    next.lastIndex = at;
    const found = next.exec(html)!;
    at = next.lastIndex;
    const name = found[1]?.toLowerCase();
    if (name === "href") href ??= found[2] ?? found[3] ?? found[4] ?? "";
    if (html[at] === ">") return { end: at + 1, href };
    if (at >= html.length || !found[0]) return null;
  }
}

/** The text of the HTML. Images, scripts, styles and comments go. A link has its address after it. A tab is between two cells of a row. */
export function htmlToExactText(source: string): string {
  const html = source.replace(/\r\n?/g, "\n");
  const lastEnd = html.lastIndexOf(">");
  const layout = new Layout();
  /** The end tags and comment ends that are not there any more. One failed search is enough, so a long text stays fast. */
  const missing = new Set<string>();
  const search = (name: string, pattern: RegExp, from: number): RegExpExecArray | null => {
    if (missing.has(name)) return null;
    pattern.lastIndex = from;
    const found = pattern.exec(html);
    if (!found) missing.add(name);
    return found;
  };
  let exact = 0;
  let link: { href: string; from: number } | null = null;
  const endLink = () => { if (link) layout.address(link.href, link.from); link = null; };
  // The first entry is for rows without a <table>.
  const tables = [{ open: false, cells: 0, from: 0 }];
  const endRow = () => { const table = tables.at(-1)!; if (table.open) layout.rowEnd(table.from); table.open = false; table.cells = 0; };
  const startRow = () => { endRow(); layout.rowStart(); Object.assign(tables.at(-1)!, { open: true, from: layout.out.length }); };
  const write = (text: string) => { if (exact) layout.exact(text); else layout.text(text); };

  let at = 0;
  /** The start of the text that is not written yet. */
  let from = 0;
  while (at < html.length) {
    const start = html.indexOf("<", at);
    // Without a later ">" there is no tag any more.
    if (start < 0 || start > lastEnd) break;
    at = start + 1;
    const mark = html[at] ?? "";
    const closing = mark === "/";
    const letter = closing ? html[at + 1] ?? "" : mark;
    let end: number;
    let name = "";
    let href: string | undefined;
    if (/[a-z]/i.test(letter)) {
      const pattern = /[^\s/>]+/y;
      pattern.lastIndex = closing ? at + 1 : at;
      name = pattern.exec(html)![0].toLowerCase();
      const tag: ReturnType<typeof attributes> = missing.has(">") ? null : attributes(html, pattern.lastIndex);
      if (!tag) missing.add(">");
      end = tag?.end ?? html.indexOf(">", pattern.lastIndex) + 1;
      href = tag?.href;
    } else if (html.startsWith("!--", at)) {
      // "<!-->" and "<!--->" are whole comments. "<!--!>" is not one.
      const found = search("--", /(?<!<!)--!>|-->/g, at + 1);
      if (!found) continue;
      end = found.index + found[0].length;
    } else if (closing || mark === "!" || mark === "?") end = html.indexOf(">", at) + 1;
    // "<" before another character is text, as in "1 < 2".
    else continue;

    write(decode(html.slice(from, start)));
    at = from = end;
    if (!name) continue;

    if (name === "br") layout.br();
    else if (name === "a") {
      endLink();
      if (!closing && href !== undefined) link = { href: decode(href, true).replace(/[\t\n\r]/g, "").trim(), from: layout.out.length };
    } else if (name === "table") {
      if (closing) { endRow(); if (tables.length > 1) tables.pop(); layout.block(); }
      else { layout.block(); tables.push({ open: false, cells: 0, from: 0 }); }
    } else if (name === "tr") { if (closing) endRow(); else startRow(); }
    else if (name === "tbody" || name === "thead" || name === "tfoot" || name === "caption") { endRow(); layout.block(); }
    else if (name === "td" || name === "th") {
      if (closing) continue;
      if (!tables.at(-1)!.open) startRow();
      if (tables.at(-1)!.cells++) layout.cell();
    } else if (BLOCKS.has(name)) layout.block();

    if (EXACT.has(name)) {
      exact = Math.max(0, exact + (closing ? -1 : 1));
      // HTML ignores one line break of the source right after the tag.
      if (!closing && name !== "xmp" && html[at] === "\n") at = from = at + 1;
    }
    const raw = closing ? undefined : RAW.get(name);
    const close = raw && search(name, new RegExp(`</${name}(?=[\\s/>])`, "gi"), at);
    if (raw && close) {
      const text = html.slice(at, close.index);
      if (raw !== "hidden") write(raw === "plain" ? text : decode(text));
      at = from = close.index;
    }
  }
  write(decode(html.slice(from)));
  endLink();
  return layout.out;
}
