/**
 * OAuthFlow: how the owner's browser sign-in at a provider comes back to Warden (refactor plan, section 4,
 * "OAuth callbacks"). The steps before and after are the same for every deployment: discover, register, PKCE,
 * exchange the code, store the tokens encrypted. Only this part differs:
 *  - Local: a listener on 127.0.0.1 with a random port, or the owner pastes the redirect address (src/upstream/local-flow.ts).
 *  - Hosted: a fixed callback address of the hosted service. It is not in this repository (src/adapters/oauth/hosted.ts refuses).
 *
 * The state and the PKCE verifier stay with the caller. A flow never sees the verifier, a token or a client secret.
 */
export interface OAuthSignIn {
  /** The provider's name in messages, such as "Notion". */
  label: string;
  /** The command that the owner runs again after a failure, such as "warden notion connect". */
  connectCommand: string;
  /** The state of this attempt. Only an answer that carries it counts. */
  state: string;
}

export interface OAuthAttempt {
  /** The redirect address that the provider must use for this attempt. */
  readonly redirectUri: string;
  /**
   * Shows the sign-in link to the owner and waits for the authorization code of this attempt.
   * `bareCode`: the server lists PKCE S256, so a code with no state is safe to accept from a paste.
   */
  receive(link: { url: string; bareCode: boolean }): Promise<string>;
  /** Frees the listener and each timer. Safe to call more than once. */
  close(): Promise<void>;
}

export interface OAuthFlow {
  begin(signIn: OAuthSignIn): Promise<OAuthAttempt>;
}

/** Where a provider sends the browser after the sign-in. Local: a loopback or tailnet address. Hosted: a fixed address. */
export interface RedirectPolicy {
  /** The callback address on this machine's loopback interface. */
  loopback(port: number): string;
  /** The callback address behind the local TLS proxy of the tailnet. */
  tailnet(host: string): string;
}
