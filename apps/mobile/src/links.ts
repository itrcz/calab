import { hostLinkRoute } from '../../desktop/src/shared/hostActivity';
import { isAppUrl } from './navigation';

/**
 * Incoming links (ADR-0142): what the OS hands the app through `Linking` — a universal link / app
 * link of a web host, or the product scheme — mapped to the web client's own URL for the same
 * route, `${origin}/<kind>/<code>`. Only a task, a workspace invite and a room link are accepted;
 * everything else (other paths, hosts, ports, credentials, encodings) is null and the app ignores it.
 *
 * Parsed with one strict pattern, not `URL`: React Native's URL is a regex approximation that
 * disagrees with WHATWG parsing (hosts with `@`, ports, backslashes), so the same input must give
 * the same answer in Hermes and in Node tests. Query and fragment are dropped, as `takeDeepLink`
 * reads only `location.pathname` — but a message link's `?thread=<reply>` (ADR-0192 §3), which the
 * web's `takeDeepLink` reads too.
 */

/** `scheme://authority/path` with an optional `?query` / `#fragment`, nothing before or around. */
const LINK = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(\/[^?#]*)?(\?[^#]*)?(?:#.*)?$/s;
/** The `thread=<reply>` of a message link's query (ADR-0192 §3) — the one parameter a route keeps. */
const THREAD = /(?:^\?|&)thread=([0-9a-fA-F-]{36})(?:&|$)/;
/** `calab://`, and `calaba://` from before the rename — as on the desktop (main/deeplink.ts). */
const SCHEMES = new Set(['calab', 'calaba']);

export function appUrlForLink(raw: string, origin: string, hosts: readonly string[]): string | null {
  const m = LINK.exec(raw);
  if (!m?.[1]) return null;
  const scheme = m[1].toLowerCase();
  const authority = m[2] ?? '';
  const thread = THREAD.exec(m[4] ?? '')?.[1];
  // A thread reply (`/m/<room>/<root>?thread=<reply>`) keeps its reply; the path alone is the root.
  const routeOf = (p: string): string | null => (thread && hostLinkRoute(`${p}?thread=${thread}`)) || hostLinkRoute(p);
  const path = m[3] ?? '';
  // calab://t/INV-820: the route kind is the authority of a custom-scheme URL.
  const route = SCHEMES.has(scheme) ? routeOf(`/${authority}${path}`)
    : scheme === 'https' && hosts.includes(authority.toLowerCase()) ? routeOf(path)
      : null;
  return route ? `${origin}${route}` : null;
}

/** What to do with a link the OS handed over but `appUrlForLink` rejected. */
export type LinkFallback = { kind: 'webview'; url: string } | { kind: 'external'; url: string };

/** A bare lowercase hostname: no userinfo, port, percent-encoding or non-ASCII. */
const PLAIN_HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

/**
 * A link the OS delivered to the app (universal link / app link) must not vanish when it is not an
 * app route (e.g. the public `/e/<id>/rsvp` page while an older AASA is still cached, or a path a
 * newer web serves). An https URL of the app's origin or of a link host (`hosts`, the same web under
 * another name) loads in the WebView as `${origin}<path>?<query>` — never the system browser, since
 * the OS would route a link host's URL straight back to this app (Android matches the host for any
 * port and userinfo too), an endless ping-pong. Any other https URL with a plain host goes to the
 * system browser. Custom schemes, non-https, credentials, ports and odd hosts are dropped.
 */
export function linkFallback(raw: string, origin: string, hosts: readonly string[]): LinkFallback | null {
  const m = LINK.exec(raw);
  if (!m?.[1] || m[1].toLowerCase() !== 'https' || !m[2] || /[\\\s]/.test(raw)) return null;
  const authority = m[2].toLowerCase();
  const hash = raw.indexOf('#');
  const noFragment = hash < 0 ? raw : raw.slice(0, hash);
  const q = noFragment.indexOf('?');
  const rest = `${m[3] ?? '/'}${q < 0 ? '' : noFragment.slice(q)}`;
  if (authority === new URL(origin).host || (PLAIN_HOST.test(authority) && hosts.includes(authority))) {
    const url = `${origin}${rest}`;
    return isAppUrl(url, origin) ? { kind: 'webview', url } : null;
  }
  return PLAIN_HOST.test(authority) ? { kind: 'external', url: `https://${authority}${rest}` } : null;
}
