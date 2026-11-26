import { jest } from '@jest/globals';

// resolveArtistGeo talks to MusicBrainz, so stub that module before importing geo.js.
const lookupArtistGeo = jest.fn();
const lookupArtistByDiscogsId = jest.fn();
jest.unstable_mockModule('../musicbrainz.js', () => ({ lookupArtistGeo, lookupArtistByDiscogsId }));

const {
  resolveArtistGeo, geoSongFields, isGeoResolved, withoutManualFields, GEO_VERSION, AMBIGUOUS_SOURCE,
} = await import('../geo.js');

// Minimal Firestore stand-in: artistMeta docs live in `docs`, keyed by doc id.
function mkDb(docs = {}) {
  const writes = [];
  return {
    writes,
    collection: () => ({
      doc: (id) => ({
        get: async () => ({ exists: docs[id] != null, data: () => docs[id] }),
        set: async (data) => { writes.push({ id, data }); docs[id] = { ...docs[id], ...data }; },
      }),
    }),
  };
}

beforeEach(() => {
  lookupArtistGeo.mockReset();
  lookupArtistByDiscogsId.mockReset();
});

describe('isGeoResolved', () => {
  test('true only at the current version with a real source', () => {
    expect(isGeoResolved({ geoV: GEO_VERSION, source: 'discogs+musicbrainz' })).toBe(true);
    expect(isGeoResolved({ geoV: GEO_VERSION, geoSource: 'discogs-bio' })).toBe(true);
  });
  test("false for a 'none' result even at the current version", () => {
    expect(isGeoResolved({ geoV: GEO_VERSION, source: 'none' })).toBe(false);
    expect(isGeoResolved({ geoV: GEO_VERSION, geoSource: 'none' })).toBe(false);
  });
  test('false for an older version, a missing source, or no doc', () => {
    expect(isGeoResolved({ geoV: GEO_VERSION - 1, source: 'musicbrainz' })).toBe(false);
    expect(isGeoResolved({ geoV: GEO_VERSION })).toBe(false);
    expect(isGeoResolved(null)).toBe(false);
  });
});

describe('resolveArtistGeo cache freshness', () => {
  test('reuses a cached hit without hitting MusicBrainz', async () => {
    const db = mkDb({ 'discogs-42': { artist: 'Taxi', country: 'Peru', countryCode: 'PE', source: 'discogs+musicbrainz', geoV: GEO_VERSION } });
    const geo = await resolveArtistGeo(db, 'Taxi', { discogsArtistId: 42 });
    expect(geo.countryCode).toBe('PE');
    expect(lookupArtistByDiscogsId).not.toHaveBeenCalled();
    expect(lookupArtistGeo).not.toHaveBeenCalled();
  });

  test("retries a cached 'none' — a failed lookup is not permanent", async () => {
    const db = mkDb({ 'discogs-42': { artist: 'Taxi', source: 'none', geoV: GEO_VERSION } });
    lookupArtistByDiscogsId.mockResolvedValue({ source: 'discogs+musicbrainz', country: 'Peru', countryCode: 'PE' });
    const geo = await resolveArtistGeo(db, 'Taxi', { discogsArtistId: 42 });
    expect(lookupArtistByDiscogsId).toHaveBeenCalledWith(42, expect.anything());
    expect(geo.countryCode).toBe('PE');
    expect(geo.source).toBe('discogs+musicbrainz');
  });

  test("a still-failing retry stays retryable (source 'none' at the current version)", async () => {
    const db = mkDb();
    lookupArtistByDiscogsId.mockResolvedValue(null);
    lookupArtistGeo.mockResolvedValue(null);
    const geo = await resolveArtistGeo(db, 'Unknown Band', { discogsArtistId: 7 });
    expect(geo.source).toBe('none');
    expect(isGeoResolved(geo)).toBe(false);
    expect(isGeoResolved(geoSongFields(geo))).toBe(false);
  });
});

describe('one failing lookup does not suppress the fallbacks', () => {
  test('a throwing Discogs-id lookup still lets the name search run', async () => {
    // The real Taxi/EV case: MB 404s on the Discogs URL. Before, the shared
    // try/catch swallowed the throw AND skipped the name search → no country.
    const db = mkDb();
    lookupArtistByDiscogsId.mockRejectedValue(new Error('MusicBrainz 404: Not Found'));
    lookupArtistGeo.mockResolvedValue({ source: 'musicbrainz', mbid: 'ro', country: 'Romania', countryCode: 'RO' });
    const geo = await resolveArtistGeo(db, 'Taxi', { discogsArtistId: 3101298 });
    expect(lookupArtistGeo).toHaveBeenCalled();
    expect(geo.countryCode).toBe('RO');
  });

  test('a throwing name search still leaves the Discogs bio as a last resort', async () => {
    const db = mkDb();
    lookupArtistByDiscogsId.mockResolvedValue(null);
    lookupArtistGeo.mockRejectedValue(new Error('MusicBrainz 503 (rate limited)'));
    const geo = await resolveArtistGeo(db, 'Taxi', {
      discogsArtistId: 3101298,
      discogsFallback: { artistCountry: 'Peru', artistTown: 'Chimbote' },
    });
    expect(geo.source).toBe('discogs-bio');
    expect(geo.country).toBe('Peru');
  });

  test('both lookups failing with no bio yields a retryable none', async () => {
    const db = mkDb();
    lookupArtistByDiscogsId.mockRejectedValue(new Error('MusicBrainz 404: Not Found'));
    lookupArtistGeo.mockRejectedValue(new Error('MusicBrainz 503 (rate limited)'));
    const geo = await resolveArtistGeo(db, 'Taxi', { discogsArtistId: 3101298 });
    expect(geo.source).toBe('none');
    expect(isGeoResolved(geo)).toBe(false);
  });
});

describe('ambiguous name matches', () => {
  // What MusicBrainz gives us for "SOAPBOX": Sweden wins on score, Glasgow is the
  // real band, and there's no Discogs id to settle it (the release was a nomatch).
  const AMBIGUOUS_HIT = {
    source: 'musicbrainz', mbid: 'se', country: 'Sweden', countryCode: 'SE',
    region: 'Stockholms län', regionCode: null, town: null,
    ambiguous: true, alternatives: ['SOAPBOX — Glasgow (Scottish punk band)'],
  };

  test('records the guess as provisional, with the rivals, and stays retryable', async () => {
    const db = mkDb();
    lookupArtistGeo.mockResolvedValue(AMBIGUOUS_HIT);
    const geo = await resolveArtistGeo(db, 'SOAPBOX');

    expect(geo.countryCode).toBe('SE'); // best guess is still stored
    expect(geo.source).toBe(AMBIGUOUS_SOURCE);
    expect(geo.alternatives).toEqual(['SOAPBOX — Glasgow (Scottish punk band)']);
    expect(isGeoResolved(geo)).toBe(false); // → re-resolved on the next run

    const fields = geoSongFields(geo);
    expect(fields.geoSource).toBe(AMBIGUOUS_SOURCE);
    expect(fields.geoAlternatives).toEqual(['SOAPBOX — Glasgow (Scottish punk band)']);
    expect(isGeoResolved(fields)).toBe(false); // → shows up in /validate
  });

  test('a cached ambiguous entry is retried, not served', async () => {
    const db = mkDb({ soapbox: { artist: 'SOAPBOX', countryCode: 'SE', source: AMBIGUOUS_SOURCE, geoV: GEO_VERSION } });
    lookupArtistGeo.mockResolvedValue({ source: 'musicbrainz', mbid: 'gb', country: 'United Kingdom', countryCode: 'GB' });
    const geo = await resolveArtistGeo(db, 'SOAPBOX');
    expect(lookupArtistGeo).toHaveBeenCalled();
    expect(geo.countryCode).toBe('GB');
    expect(geo.source).toBe('musicbrainz');
  });

  test('a corroborating Discogs bio settles the tie', async () => {
    const db = mkDb();
    lookupArtistGeo.mockResolvedValue({ ...AMBIGUOUS_HIT, country: 'Peru', countryCode: 'PE' });
    const geo = await resolveArtistGeo(db, 'Taxi', { discogsFallback: { artistCountry: 'Peru' } });
    expect(geo.source).toBe('musicbrainz'); // no longer provisional
    expect(geo.alternatives).toBeNull();
    expect(isGeoResolved(geo)).toBe(true);
  });

  test('a contradicting Discogs bio wins over the name match', async () => {
    const db = mkDb();
    lookupArtistGeo.mockResolvedValue({ ...AMBIGUOUS_HIT, country: 'Romania', countryCode: 'RO' });
    const geo = await resolveArtistGeo(db, 'Taxi', { discogsFallback: { artistCountry: 'Peru', artistTown: 'Chimbote' } });
    expect(geo.source).toBe('discogs-bio');
    expect(geo.country).toBe('Peru');
    expect(geo.town).toBe('Chimbote');
  });
});

describe('geoSongFields', () => {
  test('a resolved artist reads as done', () => {
    const fields = geoSongFields({ source: 'musicbrainz', country: 'Germany', countryCode: 'DE' });
    expect(fields).toMatchObject({ artistCountry: 'Germany', artistCountryCode: 'DE', geoSource: 'musicbrainz', geoV: GEO_VERSION });
    expect(isGeoResolved(fields)).toBe(true);
  });
  test('null geo nulls every field and reads as not done', () => {
    const fields = geoSongFields(null);
    expect(fields.artistCountry).toBeNull();
    expect(fields.geoSource).toBe('none');
    expect(isGeoResolved(fields)).toBe(false);
  });
});

describe('withoutManualFields', () => {
  const patch = {
    year: 1979, label: 'Factory', artistBio: 'bio',
    ...geoSongFields({ country: 'France', countryCode: 'FR', region: 'IDF', town: 'Paris', source: 'musicbrainz' }),
  };

  test('passes everything through when nothing was set by hand', () => {
    expect(withoutManualFields(patch, {})).toEqual(patch);
    expect(withoutManualFields(patch, undefined)).toEqual(patch);
  });

  test('keeps a hand-set year', () => {
    const out = withoutManualFields(patch, { yearManual: true });
    expect(out).not.toHaveProperty('year');
    expect(out.artistCountryCode).toBe('FR');
  });

  test('keeps every hand-set geo field, but still applies year/label/bio', () => {
    const out = withoutManualFields(patch, { geoManual: true });
    for (const k of ['artistCountry', 'artistCountryCode', 'artistRegion', 'artistRegionCode',
      'artistTown', 'geoSource', 'geoAlternatives', 'geoV']) {
      expect(out).not.toHaveProperty(k);
    }
    expect(out).toMatchObject({ year: 1979, label: 'Factory', artistBio: 'bio' });
  });

  test('does not mutate its input', () => {
    withoutManualFields(patch, { yearManual: true, geoManual: true });
    expect(patch.year).toBe(1979);
    expect(patch.artistCountryCode).toBe('FR');
  });
});
