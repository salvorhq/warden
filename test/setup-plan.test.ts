import { describe, expect, it } from "vitest";
import { detectOs, gecosName, googleAccountId, isPackagedInstall, keyPlan, LINUX_NOTE, maskKey, nodeMajor, nodeSuitable, ownerNameDefault, parseOsRelease, parseSkip, profileLineFor, profileTarget,
  connectSources, parseSourcePicks, parseYesNo, progress, questionsHeader, scriptedNote, serviceAction, setupMode, skippedSteps, sourceList, wardenCommand } from "../src/setup/plan.js";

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
  it("is interactive with a flag of the redesigned setup, also without a terminal", () => {
    const pipe = { stdinTty: false, stdoutTty: false };
    for (const flag of ["use-shell-key", "connect", "google-address", "linger", "no-linger", "dashboard", "no-dashboard", "after-install"]) {
      expect(setupMode({ flags: { [flag]: true }, ...pipe })).toBe("interactive");
    }
  });
  it("is interactive with --interactive, --defaults or --skip, also without a terminal", () => {
    const pipe = { stdinTty: false, stdoutTty: false };
    expect(setupMode({ flags: { interactive: true, name: "Ann" }, ...pipe })).toBe("interactive");
    expect(setupMode({ flags: { defaults: true }, ...pipe })).toBe("interactive");
    expect(setupMode({ flags: { skip: ["services"] }, ...pipe })).toBe("interactive");
    expect(setupMode({ flags: { skip: [] }, ...pipe })).toBe("scripted");
  });
  it("stays scripted with --no-interactive or --non-interactive in every combination", () => {
    for (const off of ["no-interactive", "non-interactive"]) {
      for (const more of [{ connect: ["google"] }, { "no-dashboard": true }, { defaults: true }, { skip: ["agent"] }, { interactive: true }, { "no-service": true, connect: ["google"], defaults: true }]) {
        expect(setupMode({ flags: { [off]: true, ...more }, ...tty })).toBe("scripted");
      }
    }
  });
  it("skips the services for --no-service with any other flag", () => {
    for (const more of [{}, { connect: ["google"] }, { "no-dashboard": true }, { defaults: true }]) expect([...skippedSteps({ "no-service": true, ...more })]).toEqual(["services"]);
    expect([...skippedSteps({ "no-service": true, skip: ["agent"] })].sort()).toEqual(["agent", "services"]);
    expect([...skippedSteps({ defaults: true })]).toEqual([]);
  });
  it("names the flags that the scripted setup does not use", () => {
    expect(scriptedNote({ "no-service": true, "no-dashboard": true })).toBeUndefined();
    expect(scriptedNote({ connect: ["google"], "google-address": "a@example.com" })).toContain("--connect, --google-address");
    expect(scriptedNote({ skip: ["home"] })).toContain("--skip home");
  });
  it("quotes the data folder in a command", () => {
    expect(wardenCommand("doctor")).toBe("warden doctor");
    expect(wardenCommand("doctor", "/tmp/my  data's")).toBe("WARDEN_HOME='/tmp/my  data'\\''s' warden doctor");
  });
  it("tells a package install from a checkout", () => {
    expect(isPackagedInstall({ src: false, distCli: true })).toBe(true);
    expect(isPackagedInstall({ src: true, distCli: true })).toBe(false);
    expect(isPackagedInstall({ src: false, distCli: false })).toBe(false);
  });
});

describe("progress lines", () => {
  it("numbers the steps out of 5", () => {
    expect(progress(3, "Setting up your data folder")).toBe("[3/5] Setting up your data folder...");
  });
  it("names the number of grouped questions", () => {
    expect(questionsHeader(1)).toBe("One quick question:");
    expect(questionsHeader(2)).toBe("Two quick questions:");
    expect(questionsHeader(3)).toBe("Three quick questions:");
    expect(questionsHeader(9)).toBe("A few quick questions:");
  });
  it("has the Linux note with the issues address", () => {
    expect(LINUX_NOTE).toBe("Warden on Linux is new. Please report problems at https://github.com/salvorhq/warden/issues.");
  });
});

describe("maskKey", () => {
  it("shows at most the last 4 characters", () => {
    expect(maskKey("sk-or-v1-0123456789abcd")).toBe("****abcd");
    expect(maskKey("12345")).toBe("****2345");
  });
  it("shows no characters for a key shorter than 5 characters", () => {
    expect(maskKey("1234")).toBe("****");
    expect(maskKey("a")).toBe("****");
    expect(maskKey("")).toBe("****");
  });
  it("trims spaces before it masks", () => {
    expect(maskKey("  sk-abcdef  ")).toBe("****cdef");
  });
});

describe("owner name default", () => {
  it("reads the full name from the gecos field", () => {
    expect(gecosName("ann:x:1000:1000:Ann Example,Room 1,555:/home/ann:/bin/bash")).toBe("Ann Example");
    expect(gecosName("ann:x:1000:1000::/home/ann:/bin/bash")).toBe("");
    expect(gecosName("")).toBe("");
  });
  it("uses the full name of the account", () => {
    expect(ownerNameDefault({ fullName: "Ann Example", username: "ann" })).toBe("Ann Example");
  });
  it("falls back to the user name", () => {
    expect(ownerNameDefault({ fullName: null, username: "ann" })).toBe("ann");
    expect(ownerNameDefault({ fullName: "  ", username: "ann" })).toBe("ann");
    expect(ownerNameDefault({ username: "ann" })).toBe("ann");
  });
});

describe("the API key plan", () => {
  it("keeps a saved key and asks nothing", () => {
    expect(keyPlan({ saved: true, file: "/k", shellKey: "sk-abcdef" })).toEqual({ kind: "saved" });
  });
  it("prefers --api-key-file over the shell", () => {
    expect(keyPlan({ saved: false, file: "/k", shellKey: "sk-abcdef" })).toEqual({ kind: "file", path: "/k" });
  });
  it("offers the shell key masked, and never the whole key", () => {
    const plan = keyPlan({ saved: false, shellKey: "sk-or-secret-wxyz" });
    expect(plan).toEqual({ kind: "shell", masked: "****wxyz" });
    expect(JSON.stringify(plan)).not.toContain("secret");
  });
  it("asks when there is no key", () => {
    expect(keyPlan({ saved: false })).toEqual({ kind: "ask" });
    expect(keyPlan({ saved: false, shellKey: "  " })).toEqual({ kind: "ask" });
  });
});

describe("the service start decision", () => {
  const base = { owner: "free" as const, running: false, needsKey: true, hasKey: false };
  it("installs the server without a start when the API key is missing", () => {
    expect(serviceAction(base)).toBe("install-only");
  });
  it("installs and starts the server when the key exists", () => {
    expect(serviceAction({ ...base, hasKey: true })).toBe("install-and-start");
  });
  it("starts the dashboard without a key", () => {
    expect(serviceAction({ ...base, needsKey: false })).toBe("install-and-start");
  });
  it("leaves a running service of this install alone", () => {
    expect(serviceAction({ ...base, owner: "ours", running: true, hasKey: true })).toBe("none");
  });
  it("starts an installed server once the key exists, and waits without it", () => {
    expect(serviceAction({ ...base, owner: "ours", hasKey: true })).toBe("install-and-start");
    expect(serviceAction({ ...base, owner: "ours" })).toBe("none");
  });
  it("refuses a service of another install", () => {
    expect(serviceAction({ ...base, owner: "other", hasKey: true })).toBe("refuse");
  });
});

describe("the optional sources", () => {
  const mac = sourceList("macos", false);
  it("lists WhatsApp on macOS only", () => {
    expect(mac.map((s) => s.id)).toEqual(["google", "granola", "notion", "superlist", "whatsapp"]);
    expect(mac[4]!.label).toContain("needs Rust");
    expect(sourceList("macos", true)[4]!.label).toBe("WhatsApp");
    expect(sourceList("linux", false).map((s) => s.id)).toEqual(["google", "granola", "notion", "superlist"]);
  });
  it("reads numbers and names, with spaces or commas", () => {
    expect(parseSourcePicks("1 3", mac)!.map((s) => s.id)).toEqual(["google", "notion"]);
    expect(parseSourcePicks("notion,google", mac)!.map((s) => s.id)).toEqual(["google", "notion"]);
    expect(parseSourcePicks("2 2", mac)!.map((s) => s.id)).toEqual(["granola"]);
    expect(parseSourcePicks("", mac)).toEqual([]);
  });
  it("keeps the number of each source in --connect, on each OS (review 4 M3)", () => {
    for (const list of [mac, sourceList("linux", false)]) {
      expect(["1", "2", "3", "4", "5"].map((n) => parseSourcePicks(n, connectSources(list))![0]!.id)).toEqual(["google", "granola", "notion", "whatsapp", "superlist"]);
      expect(parseSourcePicks("6", connectSources(list))).toBeNull();
    }
  });
  it("refuses an unknown pick", () => {
    expect(parseSourcePicks("6", mac)).toBeNull();
    expect(parseSourcePicks("5", sourceList("linux", false))).toBeNull();
    expect(parseSourcePicks("slack", mac)).toBeNull();
  });
  it("derives the Google account ID from the address", () => {
    expect(googleAccountId("Ann.Example@example.com")).toBe("ann-example");
    expect(googleAccountId("_alex@example.com")).toBe("alex");
  });
});

describe("shell profile", () => {
  it("picks the profile file of bash, zsh and fish", () => {
    expect(profileTarget("/bin/bash")?.file).toBe(".bashrc");
    expect(profileTarget("/usr/bin/zsh")?.file).toBe(".zshrc");
    expect(profileTarget("/usr/bin/fish")?.file).toBe(".config/fish/config.fish");
    expect(profileTarget("/bin/dash")).toBeUndefined();
  });
  it("uses fish_add_path for fish and keeps the line for bash", () => {
    const line = 'export PATH="$HOME/.local/bin:$PATH"';
    expect(profileLineFor(line, "fish")).toBe("fish_add_path $HOME/.local/bin");
    expect(profileLineFor(line, "bash")).toBe(line);
  });
});
