import { describe, expect, it } from "vitest";
import { buildGmailQuery } from "../src/messages/email/query.js";

const base = { categories: null, excludes: [], maxExcludes: 100 };

describe("buildGmailQuery", () => {
  it("covers all folders by default", () => {
    expect(buildGmailQuery({ ...base, query: "SPA draft" }).q).toBe("(SPA draft) in:anywhere");
  });

  it("keeps an OR inside the agent group", () => {
    expect(buildGmailQuery({ ...base, query: "x OR in:inbox", categories: ["primary"] }).q).toBe("(x OR in:inbox) in:anywhere {category:primary}");
  });

  it("removes brackets so the agent cannot close Warden's group", () => {
    expect(buildGmailQuery({ ...base, query: "a) OR (b {c}" }).q).toBe("(a OR b c) in:anywhere");
  });

  it("drops unbalanced quotes", () => {
    expect(buildGmailQuery({ ...base, query: '"SPA draft' }).q).toBe("(SPA draft) in:anywhere");
    expect(buildGmailQuery({ ...base, query: '"SPA draft"' }).q).toBe('("SPA draft") in:anywhere');
  });

  it("adds selectors, sender, times and categories", () => {
    const r = buildGmailQuery({ ...base, selector: { kind: "addr", address: "marta@lawfirm.example" }, from: "me",
      since: "2026-10-12T00:00:00.000Z", until: "2026-10-13T00:00:00.000Z", categories: ["primary", "updates"] });
    expect(r.q).toBe("in:anywhere {category:primary category:updates} {from:marta@lawfirm.example to:marta@lawfirm.example cc:marta@lawfirm.example bcc:marta@lawfirm.example} from:me after:1791763200 before:1791849600");
  });

  it("quotes names and adds a domain selector", () => {
    expect(buildGmailQuery({ ...base, selector: { kind: "name", name: 'Marta "M" Example' } }).q)
      .toBe('in:anywhere {from:"Marta M Example" to:"Marta M Example" cc:"Marta M Example" bcc:"Marta M Example"}');
    expect(buildGmailQuery({ ...base, selector: { kind: "domain", domain: "lawfirm.example" } }).q)
      .toBe("in:anywhere {from:lawfirm.example to:lawfirm.example cc:lawfirm.example bcc:lawfirm.example}");
  });

  it("limits the inbox when asked and caps the negative filter", () => {
    const r = buildGmailQuery({ ...base, inboxOnly: true, excludes: ["a@x.example", "y.example", "b@z.example"], maxExcludes: 2 });
    expect(r).toEqual({ q: "in:inbox -from:a@x.example -to:a@x.example -cc:a@x.example -from:y.example -to:y.example -cc:y.example", excluded: 2 });
  });

  it("all five categories need no filter", () => {
    expect(buildGmailQuery({ ...base, categories: ["primary", "promotions", "social", "updates", "forums"] }).q).toBe("in:anywhere");
  });
});
