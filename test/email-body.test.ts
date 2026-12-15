import { describe, expect, it } from "vitest";
import { bodyText, decodeBase64Url, htmlToText } from "../src/messages/email/body.js";
import { folderOf, splitAddressList } from "../src/messages/email/adapter.js";

describe("body text", () => {
  it("decodes base64url", () => {
    expect(decodeBase64Url(Buffer.from("Olá, mundo").toString("base64url"))).toBe("Olá, mundo");
  });
  it("turns HTML into plain text without scripts, styles or images", () => {
    expect(htmlToText('<style>p{}</style><p>Hi&nbsp;<b>Alex</b></p><script>x()</script><img src="t.gif"><br>See <a href="https://x.example">link</a>'))
      .toBe("Hi Alex\nSee link (https://x.example)");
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
