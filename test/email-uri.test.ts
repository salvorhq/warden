import { describe, expect, it } from "vitest";
import {
  accountScope, addrUri, domainOf, domainUri, isEmailResource, messageUri, normalizeAddress, parseAddress,
  parseMessageUri, parseSelector, threadUri,
} from "../src/messages/email/uri.js";
import { LabelStore } from "../src/messages/labels.js";
import { isMessageResource, isWhatsAppResource } from "../src/messages/types.js";
import { tempDb } from "./helpers.js";

describe("addresses", () => {
  it("normalizes and parses", () => {
    expect(normalizeAddress(" Marta@LawFirm.Example ")).toBe("marta@lawfirm.example");
    expect(normalizeAddress("not an address")).toBeNull();
    expect(parseAddress('"Marta Example" <marta@lawfirm.example>')).toEqual({ address: "marta@lawfirm.example", name: "Marta Example" });
    expect(parseAddress("sam@school.example")).toEqual({ address: "sam@school.example", name: null });
    expect(domainOf("marta@lawfirm.example")).toBe("lawfirm.example");
    expect(parseAddress("lawyer@denied.example (Lawyer)")?.address).toBe("lawyer@denied.example");
  });
});

describe("URIs", () => {
  it("builds and parses", () => {
    expect(addrUri("Marta@lawfirm.example")).toBe("email://addr/marta@lawfirm.example");
    expect(domainUri("LawFirm.example")).toBe("email://domain/lawfirm.example");
    expect(accountScope("salvor")).toBe("email:salvor:*");
    expect(messageUri("salvor", "18f2a")).toBe("email://salvor/msg/18f2a");
    expect(threadUri("salvor", "18f29")).toBe("email://salvor/thread/18f29");
    expect(parseMessageUri("email://salvor/msg/18f2a")).toEqual({ account: "salvor", id: "18f2a" });
    expect(parseMessageUri("whatsapp://chat/1@s.whatsapp.net/msg/x")).toBeNull();
  });

  it("parses selectors", () => {
    expect(parseSelector("marta@lawfirm.example")).toEqual({ kind: "addr", uri: "email://addr/marta@lawfirm.example", address: "marta@lawfirm.example" });
    expect(parseSelector("@lawfirm.example")).toEqual({ kind: "domain", uri: "email://domain/lawfirm.example", domain: "lawfirm.example" });
    expect(parseSelector("email://domain/lawfirm.example")).toEqual({ kind: "domain", uri: "email://domain/lawfirm.example", domain: "lawfirm.example" });
    expect(parseSelector("Marta")).toEqual({ kind: "name", name: "Marta" });
  });

  it("knows the rule targets of each source", () => {
    for (const r of ["email:*", "email:salvor:*", "email://addr/marta@lawfirm.example", "email://domain/lawfirm.example", "label:legal"]) {
      expect(isEmailResource(r)).toBe(true);
      expect(isMessageResource(r)).toBe(true);
    }
    expect(isWhatsAppResource("email:*")).toBe(false);
    expect(isEmailResource("whatsapp:*")).toBe(false);
    expect(isEmailResource("email:Bad_ID:*")).toBe(false);
  });
});

describe("labels", () => {
  it("accept correspondents and domains", () => {
    const labels = new LabelStore(tempDb());
    labels.add("email://addr/marta@lawfirm.example", "legal");
    labels.add("email://domain/lawfirm.example", "legal");
    expect(labels.chatsOf("legal")).toEqual(["email://addr/marta@lawfirm.example", "email://domain/lawfirm.example"]);
    expect(() => labels.add("email://addr/not-an-address", "legal")).toThrow();
  });
});

it("rejects a complete field when one address is malformed or unsupported", async () => {
  const { parseAddressList } = await import("../src/messages/email/uri.js");
  expect(parseAddressList("Allowed: sam@school.example; , Legal: lawyer@denied.example (Lawyer);")?.map((a) => a.address))
    .toEqual(["sam@school.example", "lawyer@denied.example"]);
  for (const raw of ["sam@school.example, broken address", 'sam@school.example, "space local"@denied.example', "sam@school.example trailing junk"]) {
    expect(parseAddressList(raw)).toBeNull();
  }
});
