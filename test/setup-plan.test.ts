import { describe, expect, it } from "vitest";
import { defaultChoice, detectOs, isPackagedInstall, nodeMajor, nodeSuitable, parseChoice, parseOsRelease, parseSkip, parseYesNo, setupMode } from "../src/setup/plan.js";

describe("OS and distro detection", () => {
  it("reads macOS from the platform", () => {
    expect(detectOs("darwin")).toEqual({ kind: "macos", distro: "", like: [], arch: false });
  });
  it("marks other systems as unsupported", () => {
    expect(detectOs("win32").kind).toBe("other");
    expect(detectOs("freebsd").kind).toBe("other");
  });
  it("finds Arch by ID", () => {
    expect(detectOs("linux", 'NAME="Arch Linux"\nID=arch\n')).toMatchObject({ kind: "linux", distro: "arch", arch: true });
  });
  it("finds an Arch based distro by ID_LIKE, such as Omarchy", () => {
    expect(detectOs("linux", 'ID=omarchy\nID_LIKE="arch"\n')).toMatchObject({ distro: "omarchy", like: ["arch"], arch: true });
    expect(detectOs("linux", "ID=endeavouros\nID_LIKE='arch manjaro'\n").arch).toBe(true);
  });
  it("does not mark Debian or Ubuntu as Arch", () => {
    expect(detectOs("linux", "ID=ubuntu\nID_LIKE=debian\n")).toMatchObject({ distro: "ubuntu", like: ["debian"], arch: false });
    expect(detectOs("linux", "").arch).toBe(false);
  });
  it("skips comments and lines without a key", () => {
    expect(parseOsRelease("# c\n\n=x\nID=arch\nVERSION_ID=\"1\"")).toEqual({ ID: "arch", VERSION_ID: "1" });
  });
});

describe("Node suitability", () => {
  it("reads the major version", () => {
    expect(nodeMajor("v24.22.1")).toBe(24);
    expect(nodeMajor("26.1.0")).toBe(26);
    expect(nodeMajor("garbage")).toBeNaN();
  });
  it("needs 24 or later", () => {
    expect(nodeSuitable("v24.0.0")).toBe(true);
    expect(nodeSuitable("v26.1.0")).toBe(true);
    expect(nodeSuitable("v22.11.0")).toBe(false);
    expect(nodeSuitable("")).toBe(false);
  });
});

describe("setup steps", () => {
  it("accepts step names and numbers, also with commas", () => {
    expect([...parseSkip(["services", "4,agent"])]).toEqual(["services", "connect", "agent"]);
    expect([...parseSkip([])]).toEqual([]);
  });
  it("refuses an unknown step", () => {
    expect(() => parseSkip(["webapp"])).toThrow(/Unknown setup step "webapp"/);
    expect(() => parseSkip(["7"])).toThrow(/Unknown setup step/);
  });
  it("defaults to skip for a complete step and to do for an open step", () => {
    expect(defaultChoice(true)).toBe("skip");
    expect(defaultChoice(false)).toBe("do");
  });
  it("parses do, skip and quit answers", () => {
    expect(parseChoice("", "skip")).toBe("skip");
    expect(parseChoice("D", "skip")).toBe("do");
    expect(parseChoice(" skip ", "do")).toBe("skip");
    expect(parseChoice("q", "do")).toBe("quit");
    expect(parseChoice("maybe", "do")).toBeNull();
  });
  it("parses yes and no answers", () => {
    expect(parseYesNo("", false)).toBe(false);
    expect(parseYesNo("Y", false)).toBe(true);
    expect(parseYesNo("no", true)).toBe(false);
    expect(parseYesNo("x", true)).toBeNull();
  });
});

describe("setup mode", () => {
  const tty = { stdinTty: true, stdoutTty: true };
  it("is interactive in a terminal with no flags", () => {
    expect(setupMode({ flags: {}, ...tty })).toBe("interactive");
  });
  it("is scripted without a terminal", () => {
    expect(setupMode({ flags: {}, stdinTty: false, stdoutTty: true })).toBe("scripted");
  });
  it("keeps the scripted setup for every flag that existed before", () => {
    for (const flag of ["name", "no-prompt", "no-service", "funnel-port", "agent", "api-key-file", "bin-dir", "client-rules", "port", "owner-approval", "no-install", "replace-command"]) {
      expect(setupMode({ flags: { [flag]: flag === "name" ? "Ann" : true }, ...tty })).toBe("scripted");
    }
    expect(setupMode({ flags: { "no-interactive": true }, ...tty })).toBe("scripted");
  });
  it("is interactive with --interactive, --defaults or --skip, also without a terminal", () => {
    const pipe = { stdinTty: false, stdoutTty: false };
    expect(setupMode({ flags: { interactive: true, name: "Ann" }, ...pipe })).toBe("interactive");
    expect(setupMode({ flags: { defaults: true }, ...pipe })).toBe("interactive");
    expect(setupMode({ flags: { skip: ["services"] }, ...pipe })).toBe("interactive");
    expect(setupMode({ flags: { skip: [] }, ...pipe })).toBe("scripted");
  });
  it("tells a package install from a checkout", () => {
    expect(isPackagedInstall({ src: false, distCli: true })).toBe(true);
    expect(isPackagedInstall({ src: true, distCli: true })).toBe(false);
    expect(isPackagedInstall({ src: false, distCli: false })).toBe(false);
  });
});
