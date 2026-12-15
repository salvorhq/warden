import { describe, expect, it } from "vitest";
import { buildCatalog } from "../src/catalog.js";
import { parseCliValue, VaultSource } from "../src/vault.js";
import { FICTIONAL, seededVault, tempDb } from "./helpers.js";

describe("catalog", () => {
  it("has 22 resources with unique keys and URIs", () => {
    const c = buildCatalog("Alex");
    expect(c).toHaveLength(22);
    expect(new Set(c.map((r) => r.key)).size).toBe(22);
    expect(new Set(c.map((r) => r.uri)).size).toBe(22);
    expect(c.find((r) => r.key === "person_dob")?.description).toBe("Alex's date of birth");
  });
});

describe("VaultSource", () => {
  it("lists only resources with a value", () => {
    const vault = seededVault(tempDb());
    expect(vault.list().map((r) => r.key).sort()).toEqual(Object.keys(FICTIONAL).sort());
    expect(vault.all()).toHaveLength(22);
  });

  it("reads values by URI with their JSON type", async () => {
    const vault = seededVault(tempDb());
    expect(await vault.read("vault://family/children_names")).toEqual(["Sam Example", "Kim Example"]);
    expect(await vault.read("vault://person/dob")).toBe("1980-02-29");
    expect(await vault.read("vault://finance/tax_id")).toBeUndefined();
  });

  it("seed does not overwrite existing values", async () => {
    const db = tempDb();
    const vault = seededVault(db);
    vault.seed(buildCatalog("Alex"));
    expect(await vault.read("vault://person/dob")).toBe("1980-02-29");
  });

  it("rejects unknown keys", () => {
    const vault = seededVault(tempDb());
    expect(() => vault.set("shoe_size", "44")).toThrow(/Unknown resource/);
  });

  it("clear hides a resource", () => {
    const vault = seededVault(tempDb());
    vault.clear("person_dob");
    expect(vault.list().some((r) => r.key === "person_dob")).toBe(false);
  });

  it("rejects undefined data and URI keys in an import", async () => {
    const vault = seededVault(tempDb());
    expect(() => vault.set("person_dob", undefined)).toThrow(/JSON/);
    expect(() => vault.importYaml('"vault://person/dob": test')).toThrow(/Unknown resource/);
    expect(await vault.read("vault://person/dob")).toBe("1980-02-29");
  });

  it("getMeta accepts a key or a URI", () => {
    const vault = seededVault(tempDb());
    expect(vault.getMeta("person_dob")?.uri).toBe("vault://person/dob");
    expect(vault.getMeta("vault://person/dob")?.key).toBe("person_dob");
  });

  it("imports YAML and rejects unknown keys before writing", async () => {
    const vault = new VaultSource(tempDb());
    vault.seed(buildCatalog("Alex"));
    expect(vault.importYaml("person_phone: '+00 000 000'\npref_hotels: [quiet rooms]\n")).toBe(2);
    expect(await vault.read("vault://preferences/hotels")).toEqual(["quiet rooms"]);
    expect(() => vault.importYaml("person_email: a@b.c\nshoe_size: 44\n")).toThrow(/shoe_size/);
    expect(await vault.read("vault://person/email")).toBeUndefined();
  });
});

describe("parseCliValue", () => {
  it("parses JSON arrays and objects, keeps everything else as text", () => {
    expect(parseCliValue('["a","b"]')).toEqual(["a", "b"]);
    expect(parseCliValue('{"x":1}')).toEqual({ x: 1 });
    expect(parseCliValue("123456789")).toBe("123456789");
    expect(parseCliValue("1980-02-29")).toBe("1980-02-29");
  });
});
