/**
 * Whether `named`, the server a request says it is for, is this one. Case doesn't count: a host is a
 * DNS name, and the client has it from what a person typed or a directory listed.
 */
export function isThisServer(named: string, config: { readonly host: string }): boolean {
  return named.toLowerCase() === config.host.toLowerCase();
}

/** The sentence a request for another server is refused with. */
export function notForThisServer(named: string, config: { readonly host: string }): string {
  return `this request is for ${named}, and this server is ${config.host}`;
}
