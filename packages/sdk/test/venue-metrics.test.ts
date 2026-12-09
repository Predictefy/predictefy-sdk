import { describe, expect, it } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import type { VenueMetricsResponse } from '../src/types.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const metrics: VenueMetricsResponse = {
  venues: {
    polymarket: {
      daily_volume: { value: 120, asOf: '2026-08-01', source: 'defillama' },
    },
  },
};

describe('venue metrics', () => {
  it('GETs the top-level route and supports the optional venue filter', async () => {
    const { fn, calls } = fakeFetch(ok(metrics), ok(metrics));
    const client = new Predictefy({ apiKey: 'pk_test_metrics', fetch: fn });

    expect(await client.fetchVenueMetrics()).toEqual(metrics);
    expect(parseUrl(calls[0]!.url).path).toBe('/v1/venues/metrics');
    expect(parseUrl(calls[0]!.url).params.size).toBe(0);

    expect(await client.fetchVenueMetrics({ venue: 'polymarket' })).toEqual(metrics);
    expect(parseUrl(calls[1]!.url).params.get('venue')).toBe('polymarket');
  });

  it('sends the daily-series range and metric filter', async () => {
    const series: VenueMetricsResponse = {
      venues: {},
      from: '2026-07-31',
      to: '2026-08-02',
      series: [
        {
          venue: 'polymarket',
          date: '2026-07-31',
          metrics: {
            daily_volume: { value: 100, asOf: '2026-07-31', source: 'defillama' },
            daily_fees: { value: null, asOf: null, source: null, reason: 'no_stored_value' },
          },
        },
      ],
    };
    const { fn, calls } = fakeFetch(ok(series));
    const client = new Predictefy({ apiKey: 'pk_test_metrics', fetch: fn });

    expect(
      await client.fetchVenueMetrics({
        venue: 'polymarket',
        metric: 'daily_volume',
        from: '2026-07-31',
        to: '2026-08-02',
      }),
    ).toEqual(series);
    const { params } = parseUrl(calls[0]!.url);
    expect(params.get('venue')).toBe('polymarket');
    expect(params.get('metric')).toBe('daily_volume');
    expect(params.get('from')).toBe('2026-07-31');
    expect(params.get('to')).toBe('2026-08-02');
  });

  it('pins the response key sets shared with the Python SDK', () => {
    expect(Object.keys(metrics)).toEqual(['venues']);
    expect(Object.keys(metrics.venues.polymarket!.daily_volume!).sort()).toEqual([
      'asOf',
      'source',
      'value',
    ]);
  });
});
