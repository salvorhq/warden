/**
 * OriginPolicy: which Host and Origin headers a transport accepts (refactor plan, section 4, "MCP path").
 * The two local policies hold the checks that src/http.ts and src/web/server.ts made inline before, with the same
 * status codes and the same messages. A hosted root passes its own policy.
 */
export interface OriginFacts {
  /** The Host header, as received. */
  host: string | undefined;
  /** The Origin header, as received. */
  origin: string | undefined;
  /** The Sec-Fetch-Site header. */
  fetchSite?: string | undefined;
  /** true when the browser reached Warden through TLS. */
  secure?: boolean;
}

export type OriginVerdict = { ok: true } | { ok: false; status: number; message: string };

export interface OriginPolicy {
  /** Is the Host header one that this listener serves? Every request passes this check first. */
  checkHost(facts: OriginFacts): OriginVerdict;
  /** May a request with this Origin act? The MCP transport checks every request. The web app checks every POST. */
  checkOrigin(facts: OriginFacts): OriginVerdict;
}

const OK: OriginVerdict = { ok: true };
const refuse = (status: number, message: string): OriginVerdict => ({ ok: false, status, message });

/**
 * MCP: the Host header must be one of the listener's own "address:port" values (exact text). A request with an
 * Origin header must name the same value over plain HTTP. A request with no Origin header (every MCP client that is
 * not a browser) passes.
 */
export class McpOriginPolicy implements OriginPolicy {
  constructor(private readonly hosts: ReadonlySet<string>) {}

  checkHost(facts: OriginFacts): OriginVerdict {
    return this.hosts.has(facts.host ?? "") ? OK : refuse(403, "host not allowed");
  }

  checkOrigin(facts: OriginFacts): OriginVerdict {
    const origin = facts.origin;
    if (origin && ![...this.hosts].some((host) => origin === `http://${host}`)) return refuse(403, "origin not allowed");
    return OK;
  }
}

/**
 * The owner web app: the Host header must be an allowed value (lower case). A state change must come from this exact
 * origin: the Origin header must equal scheme://host of this request, the host must be allowed, and Sec-Fetch-Site
 * must be "same-origin" or "none" when the browser sends it.
 */
export class WebOriginPolicy implements OriginPolicy {
  constructor(private readonly hosts: ReadonlySet<string>) {}

  checkHost(facts: OriginFacts): OriginVerdict {
    return this.hosts.has((facts.host ?? "").toLowerCase()) ? OK : refuse(421, "Host not allowed.");
  }

  checkOrigin(facts: OriginFacts): OriginVerdict {
    const scheme = facts.secure ? "https" : "http";
    const host = (facts.host ?? "").toLowerCase();
    if (facts.origin !== undefined) {
      const origin = facts.origin.toLowerCase();
      if (origin !== `${scheme}://${host}` || !this.hosts.has(origin.slice(scheme.length + 3))) return refuse(403, "Cross-origin request refused.");
    }
    const site = facts.fetchSite;
    if (site !== undefined && site !== "same-origin" && site !== "none") return refuse(403, "Cross-site request refused.");
    return OK;
  }
}
