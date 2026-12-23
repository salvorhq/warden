import { describe, expect, it } from "vitest";
import { overviewPage, type OverviewView } from "../src/web/overview.js";

const now = Date.parse("2026-11-11T12:00:00Z");
const banner = "Nothing waits for you.";
const granola: OverviewView["connectors"] = [{ id: "granola", state: "ok" }];

function dashboard(view: Partial<OverviewView>) {
  return overviewPage({
    agents: 0, connectors: [], attention: [], approvals: [], clientPending: 0, audit: [], csrf: "c", ...view,
  }, now).html;
}

describe("Dashboard idle banner", () => {
  it("hides the banner without agents or integrations", () => {
    expect(dashboard({})).not.toContain("needs-none");
  });

  it("hides the banner with an agent but no connected integration", () => {
    expect(dashboard({ agents: 1, connectors: [{ id: "granola", state: "off" }] })).not.toContain("needs-none");
  });

  it("hides the banner with a connected integration but no agent", () => {
    expect(dashboard({ connectors: granola })).not.toContain("needs-none");
  });

  it("shows the banner with an agent, a connected integration and no approvals", () => {
    const page = dashboard({ agents: 1, connectors: granola });
    expect(page).toContain('<p class="needs-none">');
    expect(page).toContain(banner);
  });

  it("shows the approval card even without agents or integrations", () => {
    const page = dashboard({ approvals: [{
      id: "req_demo", agent: "demo-agent", approval_mode: "owner", question: "Which meetings?", purpose: "Prepare notes",
      created_at: "2026-11-11T11:00:00Z", expires_at: "2026-11-12T11:00:00Z", task_id: null, operation: null, items: [],
    }] });
    expect(page).toContain('data-request aria-label="Pending approval"');
    expect(page).toContain("<h2>Which meetings?</h2>");
    expect(page).not.toContain(banner);
  });

  it("counts WhatsApp only in self-hosted mode", () => {
    const connectors: OverviewView["connectors"] = [{ id: "whatsapp", state: "ok" }];
    expect(dashboard({ agents: 1, connectors, hosted: true })).not.toContain("needs-none");
    expect(dashboard({ agents: 1, connectors, hosted: false })).toContain(banner);
  });
});
