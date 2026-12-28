import { describe, expect, it } from "vitest";
import { bodyText, decodeBase64Url, htmlToText } from "../src/messages/email/body.js";
import { htmlToExactText } from "../src/gmail/html.js";
import { folderOf, splitAddressList } from "../src/messages/email/adapter.js";

describe("body text", () => {
  it("decodes base64url", () => {
    expect(decodeBase64Url(Buffer.from("Olá, mundo").toString("base64url"))).toBe("Olá, mundo");
  });
  it("turns HTML into plain text without scripts, styles or images", () => {
    expect(htmlToText('<style>p{}</style><p>Hi&nbsp;<b>Alex</b></p><script>x()</script><img src="t.gif"><br>See <a href="https://x.example">link</a>'))
      .toBe("Hi Alex\nSee link (https://x.example)");
  });
  it("the exact text keeps <pre>, its links and its entities, and changes nothing else", () => {
    const html = '<p>Hi  <b>Alex</b></p><PRE>a\r\n\r\n  b <a href="https://x.example">link</a>\n&lt;pre&gt;  c</PRE><p>x   &lt;/pre&gt;   y</p>';
    expect(htmlToExactText(html)).toBe("Hi Alex\na\n\n  b link (https://x.example)\n<pre>  c\nx </pre> y");
    expect(htmlToExactText("<pre>   </pre>")).toBe("   ");
    // Only a line break of the source right after the tag does not count.
    expect(htmlToExactText("<pre><br>line</pre>")).toBe("\nline");
    for (const lf of ["\n", "\r\n"]) {
      expect(htmlToExactText(`<pre class="x">${lf}line</pre>`)).toBe("line");
      expect(htmlToExactText(`<pre>${lf}<br>line</pre>`)).toBe("\nline");
      expect(htmlToExactText(`<pre>${lf}${lf}line</pre>`)).toBe("\nline");
    }
    // A <br> with attributes is a line break too, and another tag is not.
    expect(htmlToExactText('<pre><br class="line">line</pre>')).toBe("\nline");
    expect(htmlToExactText('<pre>one<br class="line">two</pre>')).toBe("one\ntwo");
    expect(htmlToExactText('<p>one<BR\nclear="all" />two<br/>three<br >four<brx>five</p>')).toBe("one\ntwo\nthree\nfourfive");
    // A ">" in a quoted attribute does not end the tag. A quote in an unquoted value takes no text.
    expect(htmlToExactText('<pre>one<br title="1 > 0">two</pre>')).toBe("one\ntwo");
    expect(htmlToExactText(`<pre>one<br title='a "b" > c'id="x">two</pre>`)).toBe("one\ntwo");
    expect(htmlToExactText("<pre>one<br a=it's>two don't <b>three</b></pre>")).toBe("one\ntwo don't three");
    expect(htmlToExactText('<pre>one<br title="open>two</pre>')).toBe("one\ntwo");
    expect(htmlToExactText(`<pre>one<br ${"a".repeat(50_000)}`)).toContain("one");
    expect(htmlToText('one<br title="1 > 0">two')).toBe('one 0">two');
    expect(htmlToText('one<br class="line">two')).toBe("onetwo");
    expect(htmlToExactText("<pre>open\n  end")).toBe("open\n  end");
    expect(htmlToExactText("<p>a</p>\n\n<div>b  c</div>")).toBe(htmlToText("<p>a</p>\n\n<div>b  c</div>"));
    // The read tools, also of the hosted service, keep their text.
    expect(htmlToText("<pre>a\n\n  b</pre>")).toBe("a\nb");
  });
  it("the exact text keeps each explicit line break and each cell", () => {
    expect(htmlToExactText("A<br><br>B")).toBe("A\n\nB");
    expect(htmlToExactText("<div>A</div><div><br></div><div>B<br></div><div>C</div>")).toBe("A\n\nB\nC");
    expect(htmlToExactText(`A${"<br>".repeat(200_000)}B`)).toHaveLength(200_002);
    expect(htmlToExactText("A&nbsp;&nbsp;B")).toBe("A\u00a0\u00a0B");
    expect(htmlToExactText("<tr><td>12</td><td>34</td></tr>")).toBe("12\t34");
    expect(htmlToExactText("<table>\n<tr>\n<th><p>a</p></th>\n<th><p>b</p></th>\n</tr>\n<tr><td></td><td>2</td></tr></table>end")).toBe("a\tb\n\t2\nend");
    // An empty last cell, and the end tags that HTML does not need.
    expect(htmlToExactText("Total<table><tr><td>1<td><tr><td><td>2</table>")).toBe("Total\n1\t\n\t2");
    expect(htmlToExactText("<table><tr><td>1</td><td><table><tr><td>2</td><td>3</td></tr><tr><td>4</td><td>5</td></tr></table></td></tr><tr><td>6</td><td>7</td></tr></table>")).toBe("1\t2\t3\n4\t5\n6\t7");
  });
  it("the exact text keeps an empty table row", () => {
    const row = (text: string) => `<tr><td>${text}</td></tr>`;
    expect(htmlToExactText(`<table>${row("12")}${row("")}${row("34")}</table>`)).toBe("12\n\n34");
    expect(htmlToExactText(`<table>\n${row("12")}\n${row(" ")}\n${row("")}\n${row("34")}\n</table>`)).toBe("12\n\n\n34");
    expect(htmlToExactText(`<table>${row("")}${row("1")}</table>`)).toBe("\n1");
    expect(htmlToExactText(`Total<table>${row("")}${row("1")}${row("")}</table>end`)).toBe("Total\n\n1\n\nend");
    expect(htmlToExactText("<table><tr><td>1<tr><td><tr><td>2</table>")).toBe("1\n\n2");
    // A cell with text or a <br> adds no other line.
    expect(htmlToExactText(`<table>${row("<p>1</p>")}${row("<br>")}${row("2<br>")}${row("3")}</table>`)).toBe("1\n\n2\n3");
  });
  it("the exact text ignores CSS, so a text that a style hides stays", () => {
    expect(htmlToExactText('<style>.x{visibility:hidden}</style><p style="display:none">a</p><p class=">" style="white-space: pre">b  c</p>')).toBe("a\nb c");
  });
  it("the exact text reads tags as HTML does", () => {
    expect(htmlToExactText("<pre>Cost < 20 and quantity > 3</pre>")).toBe("Cost < 20 and quantity > 3");
    expect(htmlToExactText("<p>1 <2 and 3> 2 & 4 <</p>")).toBe("1 <2 and 3> 2 & 4 <");
    expect(htmlToExactText('<pre title="1 > 0">one<br>two</pre>')).toBe("one\ntwo");
    expect(htmlToExactText(`<p data-x='a>b' title="</p>">one</p>`)).toBe("one");
    // Comments, also the short ones and the ones with tags or ">" in them.
    expect(htmlToExactText("a<!-- <b>x</b> > y -->b<!-->c<!--->d<!-- x --!>e<!doctype html><?xml x?></ x>f<![if !mso]>g<![endif]>")).toBe("abcdefg");
    expect(htmlToExactText('<style>p > a { content: "<b>x</b>" }</style>a<script>if (1 < 2) x("</p>")</script >b<STYLE>x</sTyle>c')).toBe("abc");
    expect(htmlToExactText("<html><head><title>T <b></title><style>x</style></head><body>a</body></html>")).toBe("a");
    // A mail reader shows a text in <head>. Something that never closes hides no text.
    expect(htmlToExactText("<head>Pay now</head>")).toBe("Pay now");
    expect(htmlToExactText("a<style>b")).toBe("ab");
    expect(htmlToExactText("a<!-- b")).toBe("a<!-- b");
    expect(htmlToExactText("a<header>b</header><styled>c</styled>")).toBe("a\nb\nc");
    expect(htmlToExactText("<textarea>  <b>\n&lt;</textarea>")).toBe("  <b>\n<");
  });
  it("the exact text decodes entities one time, and keeps a name that it does not know", () => {
    expect(htmlToExactText("&pound;5 &euro;6 &lt;b&gt; &amp;lt; &#x41;&#66; &AMP; &copy 2026 &#128; &#0;")).toBe("\u00a35 \u20ac6 <b> &lt; AB & \u00a9 2026 \u20ac \ufffd");
    expect(htmlToExactText("&nosuchname; &constructor; & &; &#; &#x;")).toBe("&nosuchname; &constructor; & &; &#; &#x;");
    expect(htmlToExactText('<a href="https://x.example/?a=1&copy=2&amp;b=3">link</a> <a title=">" href=/y>z</a><a name=x>w</a>')).toBe("link (https://x.example/?a=1&copy=2&b=3) z (/y)w");
    expect(htmlToExactText('<p>a</p><a href="u"><div>b</div></a><a href="v"><img src=x></a>')).toBe("a\nb (u)\n(v)");
  });
  it("the exact text of hostile HTML takes linear time", () => {
    const started = performance.now();
    for (const piece of ["<a ", '<a b=">" ', "<a b='>", '<a b=">', "<!--", "<style>", "<style>/*", '<p style="/*">', "<tr><td>", "<script", "</", "<", "&", "&#", "<br", "<td>", "<table>", "<pre>", "<a href=x>", " \n", "<p>", "= ", "&amp"]) htmlToExactText(piece.repeat(100_000));
    expect(performance.now() - started).toBeLessThan(10_000);
  });
  it("prefers plain text and truncates", () => {
    expect(bodyText({ text: "abcdef", html: "<p>z</p>" }, 4)).toEqual({ text: "abcd", truncated: true });
    expect(bodyText({ text: "", html: "<p>z</p>" }, 100)).toEqual({ text: "z", truncated: false });
  });
});

describe("addresses and folders", () => {
  it("splits address lists with quoted commas", () => {
    expect(splitAddressList('"Example, Marta" <marta@lawfirm.example>, sam@school.example')).toEqual([
      { address: "marta@lawfirm.example", name: "Example, Marta" }, { address: "sam@school.example", name: null },
    ]);
  });
  it("keeps group members and refuses partial address lists", () => {
    expect(splitAddressList("Legal: marta@lawfirm.example, lawyer@denied.example;"))
      .toEqual([{ address: "marta@lawfirm.example", name: null }, { address: "lawyer@denied.example", name: null }]);
    expect(splitAddressList("marta@lawfirm.example, broken address")).toBeNull();
    expect(splitAddressList("")).toEqual([]);
  });
  it("derives the folder from system labels", () => {
    expect(folderOf(["DRAFT"], false)).toBe("drafts");
    expect(folderOf(["INBOX"], true)).toBe("spam");
    expect(folderOf(["SPAM"], false)).toBe("spam");
    expect(folderOf(["TRASH", "INBOX"], false)).toBe("trash");
    expect(folderOf(["SENT"], false)).toBe("sent");
    expect(folderOf(["INBOX", "CATEGORY_UPDATES"], false)).toBe("inbox");
    expect(folderOf(["CATEGORY_PERSONAL"], false)).toBe("archived");
  });
});

it("keeps malformed entities without a crash and decodes valid numeric entities", () => {
  expect(htmlToText("<p>&#x1F642; &#169; &#999999999; &#xZZ;</p>")).toBe("🙂 © &#999999999; &#xZZ;");
});

it.each([
  '<a href="https://example.test/action">Open <b>the report</b></a>',
  "<a href='https://example.test/action'>Open <b>the report</b></a>",
  '<a href=https://example.test/action>Open <b>the report</b></a>',
  '<a class="button" href = "https://example.test/action" target="_blank">Open <b>the report</b></a>',
  "<a href \t=\n 'https://example.test/action'>Open <b>the report</b></a>",
  '<a href = https://example.test/action class=button>Open <b>the report</b></a>',
])("preserves the destination for valid HTML attributes: %s", (html) => {
  expect(htmlToText(html)).toBe("Open the report (https://example.test/action)");
});


it("uses the href attribute rather than text inside another attribute", () => {
  expect(htmlToText(`<a data-href="https://wrong.example" title="href='https://also-wrong.example'" HREF='https://right.example?a=1&amp;b=2'>Report</a>`))
    .toBe("Report (https://right.example?a=1&b=2)");
  expect(htmlToText('<a data-href="https://wrong.example">Report</a>')).toBe("Report");
});
