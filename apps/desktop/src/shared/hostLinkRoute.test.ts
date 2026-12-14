import { describe, expect, it } from 'vitest';
import { hostLinkRoute } from './hostActivity';

const B = '11111111-1111-4111-8111-111111111111';
const M = '22222222-2222-4222-8222-222222222222';
const R = '33333333-3333-4333-8333-333333333333';

// The phone host hands the page a link route (ADR-0142); a thread reply keeps `?thread=` (ADR-0192 §3).
describe('hostLinkRoute', () => {
  it('a message, with and without its thread reply', () => {
    expect(hostLinkRoute(`/m/${B}/${M}`)).toBe(`/m/${B}/${M}`);
    expect(hostLinkRoute(`/m/${B}/${M}/`)).toBe(`/m/${B}/${M}`);
    expect(hostLinkRoute(`/m/${B}/${M}?thread=${R}`)).toBe(`/m/${B}/${M}?thread=${R}`);
  });
  it('anything else in the query is no route', () => {
    expect(hostLinkRoute(`/m/${B}/${M}?thread=nope`)).toBeNull();
    expect(hostLinkRoute(`/m/${B}/${M}?thread=${R}&x=1`)).toBeNull();
    expect(hostLinkRoute(`/m/${B}/${M}?x=1`)).toBeNull();
    expect(hostLinkRoute(`/t/ABC-1?thread=${R}`)).toBeNull();
    expect(hostLinkRoute('/t/ABC-1')).toBe('/t/ABC-1');
  });
});
