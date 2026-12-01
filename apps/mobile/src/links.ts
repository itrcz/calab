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
 * reads only `location.pathname`.
 */

/** `scheme://authority/path` with an optional `?query` / `#fragment`, nothing before or around. */
const LINK = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(\/[^?#]*)?(?:[?#].*)?$/s;
/** `calab://`, and `calaba://` from before the rename — as on the desktop (main/deeplink.ts). */
const SCHEMES = new Set(['calab', 'calaba']);

export function appUrlForLink(raw: string, origin: string, hosts: readonly string[]): string | null {
  const m = LINK.exec(raw);
  if (!m?.[1]) return null;
  const scheme = m[1].toLowerCase();
  const authority = m[2] ?? '';
  const path = m[3] ?? '';
  // calab://t/INV-820: the route kind is the authority of a custom-scheme URL.
  const route = SCHEMES.has(scheme) ? hostLinkRoute(`/${authority}${path}`)
    : scheme === 'https' && hosts.includes(authority.toLowerCase()) ? hostLinkRoute(path)
      : null;
  return route ? `${origin}${route}` : null;
}

/** What to do with a link the OS handed over but `appUrlForLink` rejected. */
export type LinkFallback = { kind: 'webview'; url: string } | { kind: 'external'; url: string };

/**
 * A link the OS delivered to the app (universal link / app link) must not vanish when it is not an
 * app route (e.g. the public `/e/<id>/rsvp` page, or a path a newer web serves): an https URL on the
 * app's own origin loads in the WebView as a normal navigation, any other https URL goes to the
 * system browser. Custom-scheme and non-https links are dropped (nothing sensible to open).
 */
export function linkFallback(raw: string, origin: string): LinkFallback | null {
  const m = LINK.exec(raw);
  if (!m?.[1] || m[1].toLowerCase() !== 'https' || !m[2] || /[\\\s]/.test(raw)) return null;
  const hash = raw.indexOf('#');
  const noFragment = hash < 0 ? raw : raw.slice(0, hash);
  const q = noFragment.indexOf('?');
  const url = `https://${m[2].toLowerCase()}${m[3] ?? '/'}${q < 0 ? '' : noFragment.slice(q)}`;
  return { kind: isAppUrl(url, origin) ? 'webview' : 'external', url };
}
