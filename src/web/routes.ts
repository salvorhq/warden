/**
 * The route table of the owner web app (refactor plan, section 4, "Web API").
 * One row names one route: its method, its path, who can reach it and its handler. The server walks the table in order.
 *
 * Access:
 *  - "public": no owner session. Only the static files, the sign-in form and one old redirect.
 *  - "owner": the server finds the owner session first. For a POST it reads the form and checks the CSRF token of the
 *    session before it looks for the route. So no handler of an owner route runs without both checks.
 *  - "device": a paired iPhone, with JSON in and out (src/web/device-api.ts). The owner session is never read there.
 * No route takes an agent token. An agent token is not a session cookie, so it gives no owner session.
 */
export type RouteMethod = "GET" | "POST" | "ANY";
export type RouteAccess = "public" | "owner" | "device";

/** A handler returns PASS when the route does not apply after all. The server then tries the next row. */
export const PASS = Symbol("pass");
export type RouteResult = void | typeof PASS;

export interface RouteInfo {
  /** A stable name for tests and reports. */
  name: string;
  /** "GET" also serves HEAD. "ANY" serves GET, HEAD and POST. */
  method: RouteMethod;
  /** The path, with ":id" (a number), ":request" (a request ID), ":session" (a pairing session), ":device" (a paired iPhone) or a final "*". */
  path: string;
  access: RouteAccess;
}

export interface Route<Public, Owner> extends RouteInfo {
  handle(context: Public & Owner, params: string[]): RouteResult | Promise<RouteResult>;
}

/** A positive number with at most 16 digits and no leading zero, as the old expressions had it. */
const NUMBER = "([1-9][0-9]{0,15})";
/** A request ID: "req_" and URL-safe base64 characters. */
const REQUEST = "(req_[A-Za-z0-9_-]{1,64})";
const SESSION = "(pair_[A-Za-z0-9_-]{1,64})";
const DEVICE = "(dev_[A-Za-z0-9_-]{1,64})";
const PARAMETERS: Readonly<Record<string, string>> = Object.freeze({ ":id": NUMBER, ":request": REQUEST, ":session": SESSION, ":device": DEVICE, "*": "(.*)" });

/** The expression for a route path. Every other character must match exactly. */
export function pathPattern(path: string): RegExp {
  const source = path.split(/(:id|:request|:session|:device|\*$)/).map((part) =>
    Object.hasOwn(PARAMETERS, part) ? PARAMETERS[part]! : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
  return new RegExp(`^${source}$`);
}

export class RouteTable<Public, Owner> {
  private readonly rows: Array<{ route: Route<Public, Owner>; pattern: RegExp }> = [];

  add(route: Route<Public, Owner>): this {
    if (this.rows.some((row) => row.route.name === route.name)) throw new Error(`Duplicate route name: ${route.name}`);
    this.rows.push({ route, pattern: pathPattern(route.path) });
    return this;
  }

  /** The routes that fit, in table order, each with the values of its path parameters. */
  *matches(access: RouteAccess, isPost: boolean, path: string): Generator<{ route: Route<Public, Owner>; params: string[] }> {
    for (const { route, pattern } of this.rows) {
      if (route.access !== access) continue;
      if (route.method !== "ANY" && (route.method === "POST") !== isPost) continue;
      const found = pattern.exec(path);
      if (found) yield { route, params: found.slice(1) };
    }
  }

  list(): RouteInfo[] {
    return this.rows.map(({ route: { name, method, path, access } }) => ({ name, method, path, access }));
  }
}
