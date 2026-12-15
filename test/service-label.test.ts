import { describe, expect, it } from "vitest";
import { serviceLabel } from "../src/config.js";

describe("serviceLabel", () => {
  it("uses dev.warden by default", () => {
    expect(serviceLabel("server", {})).toBe("dev.warden.server");
    expect(serviceLabel("proxy", { WARDEN_SERVICE_PREFIX: " " })).toBe("dev.warden.proxy");
  });

  it("uses WARDEN_SERVICE_PREFIX for a second install", () => {
    expect(serviceLabel("server", { WARDEN_SERVICE_PREFIX: "dev.warden-test" })).toBe("dev.warden-test.server");
  });

  it("refuses a prefix that is not a plain label", () => {
    for (const bad of ["../x", "a b", "a/b", "-x", "a<b"]) {
      expect(() => serviceLabel("server", { WARDEN_SERVICE_PREFIX: bad })).toThrow(/WARDEN_SERVICE_PREFIX/);
    }
  });
});
