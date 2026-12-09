// Canonical taxonomy discovery is a Predictefy extension to the normalized
// exchange surface. These tests pin the venue/router paths and response DTOs.
import { describe, expect, it } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import type { CanonicalCategory, CanonicalTag } from '../src/types.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const category: CanonicalCategory = {
  slug: 'sports',
  label: 'Sports',
  marketCount: 42,
  volume24h: 1250.5,
};

const tag: CanonicalTag = {
  slug: 'nfl',
  label: 'NFL',
  category: 'sports',
  marketCount: 12,
};

describe('canonical taxonomy discovery', () => {
  it('fetchCategories GETs the venue extension verb and returns its typed rows', async () => {
    const { fn, calls } = fakeFetch(ok([category]));
    const client = new Predictefy({ apiKey: 'pk_test_taxonomy', fetch: fn });

    const rows = await client.polymarket.fetchCategories();

    expect(parseUrl(calls[0]!.url).path).toBe('/api/polymarket/fetchCategories');
    expect(rows).toEqual([category]);
  });

  it('fetchTags supports router discovery and the optional category filter', async () => {
    const { fn, calls } = fakeFetch(ok([tag]), ok([tag]));
    const client = new Predictefy({ apiKey: 'pk_test_taxonomy', fetch: fn });

    await client.router.fetchTags();
    const rows = await client.router.fetchTags({ category: 'sports' });

    expect(calls[0]!.url).toBe('https://data.predictefy.com/api/router/fetchTags');
    const filtered = parseUrl(calls[1]!.url);
    expect(filtered.path).toBe('/api/router/fetchTags');
    expect(filtered.params.get('category')).toBe('sports');
    expect(rows).toEqual([tag]);
  });
});
