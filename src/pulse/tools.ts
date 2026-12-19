/** Pulse tools registered in the registry (source "pulse"). Output text from radio is untrusted. */
import type { RailIndex } from '../rail/index.js';
import { plainLineName, type TrackNames } from '../rail/names.js';
import { metaFor } from '../tools/tags.js';
import type { ToolDef, ToolOutput } from '../tools/types.js';
import { PulseClient, PulseHttpError, PulseUnavailableError } from './client.js';
import {
  assess,
  checkVerdict,
  feedKind,
  feedsOfKind,
  isExampleFeed,
  lineLabel,
  matchCoverageLine,
  parseFeedsStatus,
  parseVerdicts,
  pulseCoveredFor,
  railVerdictSentence,
  reportsCoverage,
  verdictSentence,
  type FeedsStatus,
  type PulseVerdicts,
} from './coverage.js';

const LATLON = {
  lat: { type: 'number', minimum: -90, maximum: 90 },
  lon: { type: 'number', minimum: -180, maximum: 180 },
};
const SINCE = (def: number, max: number) => ({
  type: 'integer',
  minimum: 1,
  maximum: max,
  description: `Look back this many minutes (default ${def})`,
});
/** How far back Pulse's archive reaches (its text retention, 365 days, plus a day). */
export const ARCHIVE_MINUTES = 366 * 1440;
/** One rail_history call (Pulse caps it at 31 days). */
const HISTORY_MINUTES = 31 * 1440;
const ISO_TIME = {
  type: 'string',
  minLength: 10,
  maxLength: 40,
  pattern: '^\\d{4}-\\d{2}-\\d{2}([T ]\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?)?(Z|[+-]\\d{2}:?\\d{2})?$',
};
/** Absolute window bounds: any archived window, in Detroit local time unless an offset is given. */
const WINDOW = {
  start: {
    ...ISO_TIME,
    description:
      'Window start, ISO 8601 (e.g. 2026-12-17T18:00). Without an offset it is local time in America/Detroit. With start, since_minutes is ignored.',
  },
  end: {
    ...ISO_TIME,
    description:
      'Window end, ISO 8601 (local America/Detroit without an offset). Omit for "until now". A past end gives the archived answer for that window.',
  },
};
const CURSOR = {
  cursor: {
    type: 'string',
    minLength: 1,
    maxLength: 4000,
    pattern: '^[A-Za-z0-9_-]+$',
    description: 'next_cursor from the previous page of the same query, to get the next page',
  },
};

/** Pulse's window (contract additions, docs/pulse-api-contract.md): `window` {start, end, start_local, end_local}. */
function windowOf(
  j: Json,
): { start: string; end: string; minutes: number; label: string } | undefined {
  const w = (j.window && typeof j.window === 'object' ? j.window : undefined) as Json | undefined;
  if (typeof w?.start !== 'string' || typeof w.end !== 'string') return undefined;
  const minutes = Math.round((Date.parse(w.end) - Date.parse(w.start)) / 60_000);
  if (!Number.isFinite(minutes)) return undefined;
  const local = typeof w.start_local === 'string' && typeof w.end_local === 'string';
  // "2026-12-17T19:00:00-05:00" -> "2026-12-17 19:00"
  const short = (v: string) =>
    v.replace('T', ' ').replace(/:\d{2}(\.\d+)?([+-]\d{2}:\d{2}|Z)$/, '');
  const label = local
    ? `between ${short(w.start_local as string)} and ${short(w.end_local as string)} (America/Detroit)`
    : `between ${short(w.start)} and ${short(w.end)} UTC`;
  return { start: w.start, end: w.end, minutes, label };
}

const MORE =
  ' More results: call again with the same arguments and cursor set to data.next_cursor.';

/** A past window asked of a Pulse that answered without one (it predates the archive). */
function noWindowSupport(): ToolOutput {
  return {
    summary:
      'This Detroit Pulse answered without a window: it predates the long-term archive, so it can only answer for the last few hours. Update Pulse to ask about past times.',
    isError: true,
    errorKind: 'upstream',
  };
}

type Json = Record<string, unknown>;

function errorOutput(err: unknown): ToolOutput {
  if (err instanceof PulseUnavailableError) {
    return {
      summary: `${err.message}. Detroit Pulse has not been started on this server yet, so there is no scanner or rail-radio data.`,
      isError: true,
      errorKind: 'unavailable',
    };
  }
  if (err instanceof PulseHttpError) {
    return {
      summary: err.message,
      isError: true,
      errorKind: err.status === 404 ? 'not_found' : 'upstream',
    };
  }
  throw err;
}

type FeedsResult = { ok: true; status: FeedsStatus } | { ok: false; err: unknown };

async function call(
  client: PulseClient,
  path: string,
  query: Json,
  signal: AbortSignal,
  summarize: (j: Json) => string,
): Promise<ToolOutput> {
  try {
    const j = await client.get<Json>(
      path,
      query as Record<string, string | number | boolean | undefined>,
      signal,
    );
    return {
      summary: summarize(j),
      data: j,
      observedAt: typeof j.generated_at === 'string' ? j.generated_at : undefined,
    };
  } catch (err) {
    return errorOutput(err);
  }
}

const count = (v: unknown) => (Array.isArray(v) ? v.length : 0);

/**
 * ", N low-confidence" for the transcripts Pulse marks low_confidence (Whisper's own score was
 * low: the words are likely mis-heard or made up). Empty when there are none or Pulse is older.
 */
function lowConfidence(v: unknown): string {
  const n = Array.isArray(v)
    ? v.filter((t) => Boolean(t) && (t as { low_confidence?: unknown }).low_confidence === true)
        .length
    : 0;
  return n ? ` (${n} low-confidence: Whisper was unsure, so treat their words as a guess)` : '';
}

/** What rail_activity_near says per kind, and what it adds to Pulse's data. */
interface Judged {
  summary: string;
  data: Json;
  check: Record<string, unknown>;
}

/**
 * rail/activity's coverage.recordings_without_text (Pulse 888cb0a and later): recordings on the
 * covering channels in the window with no text yet (queued or transcribing), whose
 * transcription failed, or with no speech. Traffic, never quiet. Undefined when not sent.
 */
function recordingsWithoutText(
  cov: Json,
): { total: number; pending: number; error: number; no_speech: number } | undefined {
  const r = cov.recordings_without_text;
  if (!r || typeof r !== 'object') return undefined;
  const n = (k: string) => {
    const v = (r as Json)[k];
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
  };
  const out = { pending: n('pending'), error: n('error'), no_speech: n('no_speech') };
  return { ...out, total: out.pending + out.error + out.no_speech };
}

const coverageOf = (j: Json): Json =>
  (j.coverage && typeof j.coverage === 'object' ? j.coverage : {}) as Json;

/** A sentence that calls channels quiet ("they were quiet", "that channel was quiet"). */
const QUIET_CLAIM = /\b(?:was|were|is|are)\s+quiet\b/i;

/**
 * Pulse's coverage.note may call channels quiet: an older Pulse does on "online now", and v1.2
 * does for the proven channels of a point it can't call quiet as a whole. Unless the rail voice
 * answer here is quiet, those sentences are withheld, so the data never says quiet where the
 * answer doesn't. Returns the coverage to report, or undefined to keep Pulse's.
 */
function withholdQuiet(cov: Json, quiet: boolean): Json | undefined {
  const note = typeof cov.note === 'string' ? cov.note : undefined;
  if (quiet || !note || !QUIET_CLAIM.test(note)) return undefined;
  const kept = note.split(/(?<=\.)\s+/).filter((s) => !QUIET_CLAIM.test(s));
  return {
    ...cov,
    note: [
      ...kept,
      "(The gateway withheld Pulse's sentence calling channels quiet: that is not confirmed for this point; see coverage_check.)",
    ].join(' '),
  };
}

/**
 * Contract v1.2: Pulse's own verdicts decide. The gateway relays them and only turns a quiet
 * into unknown when its checks disagree (checkVerdict); the counts are Pulse's, for the channels
 * that cover the point.
 */
function fromVerdicts(
  j: Json,
  verdicts: PulseVerdicts,
  o: {
    status?: FeedsStatus;
    tracks: TrackNames[];
    since: number;
    railroad?: string;
    here: string;
    /** "in the last N min", or the absolute window's label */
    when?: string;
    historical?: boolean;
  },
): Judged {
  const rec = recordingsWithoutText(coverageOf(j));
  const rail = checkVerdict('rail_radio', verdicts.rail_radio, {
    status: o.status,
    tracks: o.tracks,
    window_min: o.since,
    listed: count(j.transcripts) + count(j.detector_readouts) + (rec?.total ?? 0),
    historical: o.historical,
  });
  const eot = checkVerdict('eot', verdicts.eot, {
    status: o.status,
    window_min: o.since,
    listed: count(j.eot_hot),
    historical: o.historical,
  });
  const vc = rail.counts;
  const counts =
    `${vc?.transcripts ?? count(j.transcripts)} rail transmission(s)${lowConfidence(j.transcripts)}, ` +
    `${vc?.detector_readouts ?? count(j.detector_readouts)} detector readout(s), ` +
    `${vc?.recordings_without_text ?? rec?.total ?? 0} recording(s) without text (not transcribed yet, failed or no speech), ` +
    `${eot.counts?.eot_packets ?? count(j.eot_hot)} EOT/HOT packet(s) ${o.when ?? `in the last ${o.since} min`} on the channels that cover this point.`;
  const only = o.railroad ? ` (${o.railroad} channels only, as asked)` : '';
  const coverage = withholdQuiet(coverageOf(j), rail.state === 'quiet');
  return {
    summary: `${counts} Rail radio${only}: ${railVerdictSentence(rail, o.here)} EOT/HOT: ${railVerdictSentence(eot)}`,
    data: coverage ? { coverage } : {},
    check: { rail_radio: rail, eot },
  };
}

/**
 * A Pulse without verdicts (older than v1.2): the gateway judges from feeds/status and the
 * channels rail/activity lists for the point, and never says quiet (assess). Recordings without
 * text count as traffic. EOT/HOT packets are never activity at the point: such a Pulse lists an
 * EOT/HOT receiver by a fixed 25 km, whatever its own range, so they are reported as heard but
 * not placed (and moved to `eot_hot_not_placed`).
 */
function withoutVerdicts(
  j: Json,
  o: { status?: FeedsStatus; tracks: TrackNames[]; since: number; here: string; now: number },
): Judged {
  const { status, since } = o;
  const cov = coverageOf(j);
  const rec = recordingsWithoutText(cov);
  const voice = count(j.transcripts) + count(j.detector_readouts) + (rec?.total ?? 0);
  const packets = count(j.eot_hot);
  const chans = (Array.isArray(cov.channels) ? (cov.channels as unknown[]) : []).filter(
    (c): c is { channel: string; kind?: unknown } =>
      Boolean(c) &&
      typeof c === 'object' &&
      typeof (c as { channel?: unknown }).channel === 'string',
  );
  // The channels Pulse lists for THIS point, per kind. Voice: only these were searched for
  // transcripts here. EOT: it lists one only when its receiver is within range of the point or
  // has no location set. v1.1 always sends the list, so there a missing list means none.
  const known = Array.isArray(cov.channels) || Boolean(status && reportsCoverage(status));
  const pulseVoice = known
    ? chans.filter((c) => c.kind !== 'eot').map((c) => c.channel)
    : undefined;
  const pulseEot = known ? chans.filter((c) => c.kind === 'eot').map((c) => c.channel) : undefined;
  // Pulse's `covered` lumps voice and EOT together: split it so that a reported EOT receiver
  // doesn't make voice covered, nor the reverse.
  const railVerdict = assess('rail_radio', status, {
    messages: voice,
    window_min: since,
    tracks: o.tracks,
    pulseChannels: pulseVoice,
    pulseCovered: pulseCoveredFor('rail_radio', cov, status),
  });
  const eotVerdict = assess('eot', status, {
    messages: packets,
    window_min: since,
    pulseChannels: pulseEot,
    pulseCovered: pulseCoveredFor('eot', cov, status),
  });
  // Packets no receiver covering this point heard are not activity here, and without verdicts
  // nothing places the packets a listed receiver heard at the point either.
  const ignored = eotVerdict.state === 'no_receiver' ? (eotVerdict.ignored_messages ?? 0) : 0;
  const unplaced = eotVerdict.state === 'unplaced' ? packets : 0;
  const eotCount = unplaced
    ? `${unplaced} EOT/HOT packet(s) heard but not placed at this point`
    : `${packets - ignored} EOT/HOT packet(s)${ignored ? ` (${ignored} ignored: no EOT/HOT receiver that covers this point heard ${ignored === 1 ? 'it' : 'them'})` : ''}`;
  const unread = rec
    ? `, ${rec.total} recording(s) without text (${rec.pending} not transcribed yet, ${rec.error} failed, ${rec.no_speech} no speech)`
    : '';
  const counts = `${count(j.transcripts)} rail transmission(s)${lowConfidence(j.transcripts)}, ${count(j.detector_readouts)} detector readout(s)${unread}, ${eotCount} in the last ${since} min.`;
  // Never quiet without verdicts, so a note calling channels quiet is withheld.
  const withheld = withholdQuiet(cov, false);
  const old =
    !reportsCoverage(status ?? { feeds: [] }) && cov.covered === false
      ? ' Pulse says no monitored channel covers this line yet.'
      : '';
  return {
    summary: `${counts} Rail radio: ${verdictSentence(railVerdict, o.now, o.here)}${old} EOT/HOT: ${verdictSentence(eotVerdict, o.now)}`,
    data: {
      ...(ignored ? { eot_hot: [], eot_hot_not_near_point: j.eot_hot } : {}),
      ...(unplaced ? { eot_hot: [], eot_hot_not_placed: j.eot_hot } : {}),
      ...(withheld ? { coverage: withheld } : {}),
    },
    check: {
      rail_radio: { basis: 'gateway_without_verdicts', ...railVerdict },
      eot: { basis: 'gateway_without_verdicts', ...eotVerdict },
    },
  };
}

export interface PulseToolOptions {
  /** Rail index: every name the datasets give the track at a point, for coverage matching. */
  rail?: RailIndex;
  /** How long one feeds/status answer is reused (whats_happening_here asks twice at once). */
  feedsCacheMs?: number;
  now?: () => number;
}

export function pulseTools(client: PulseClient, opts: PulseToolOptions = {}): ToolDef[] {
  const now = opts.now ?? Date.now;
  const cacheMs = opts.feedsCacheMs ?? 10_000;
  let cached: { at: number; p: Promise<FeedsResult> } | undefined;
  /** feeds/status, shared by concurrent callers (not tied to one caller's abort signal). */
  const feeds = (): Promise<FeedsResult> => {
    const t = now();
    if (cached && t - cached.at <= cacheMs) return cached.p;
    const p = client.get<unknown>('v1/feeds/status').then(
      (j): FeedsResult => ({ ok: true, status: parseFeedsStatus(j) }),
      (err: unknown): FeedsResult => ({ ok: false, err }),
    );
    cached = { at: t, p };
    return p;
  };
  const base = (name: string) => ({
    source: 'pulse' as const,
    family: 'pulse',
    tags: metaFor(name).tags,
    untrustedText: true,
    attribution: 'Detroit Pulse (scanner-radio transcripts; machine-generated, may be wrong)',
  });
  return [
    {
      ...base('incidents_near'),
      name: 'incidents_near',
      title: 'Scanner incidents near a point',
      description:
        'Police/fire/EMS incidents Detroit Pulse derived from scanner radio near a point within a time window, nearest first, with type, status, address, units and a machine summary.',
      inputSchema: {
        type: 'object',
        properties: {
          ...LATLON,
          radius_km: { type: 'number', minimum: 0.1, maximum: 50 },
          since_minutes: SINCE(60, 1440),
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['lat', 'lon'],
        additionalProperties: false,
      },
      async run(a, ctx) {
        const since = (a.since_minutes as number | undefined) ?? 60;
        const [out, st] = await Promise.all([
          call(
            client,
            'v1/incidents/near',
            { radius_km: 3, since_minutes: 60, ...a },
            ctx.signal,
            (j) => {
              const n = count(j.incidents);
              return n
                ? `${n} incident(s) within ${j.radius_km ?? a.radius_km ?? 3} km in the last ${j.since_minutes ?? since} min.`
                : 'No scanner incidents in range for that window.';
            },
          ),
          feeds(),
        ]);
        if (out.isError) return out;
        const j = (out.data ?? {}) as Json;
        const verdict = assess('public_safety', st.ok ? st.status : undefined, {
          messages: count(j.incidents),
          window_min: since,
        });
        return {
          ...out,
          summary: `${out.summary} ${verdictSentence(verdict, now(), 'this area')}`,
          data: { ...j, coverage_check: { public_safety: verdict } },
        };
      },
    },
    {
      ...base('incident_detail'),
      name: 'incident_detail',
      title: 'Incident detail',
      description: 'One Pulse incident with its timeline of radio transcript chunks.',
      inputSchema: {
        type: 'object',
        properties: {
          incident_id: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9-]+$' },
        },
        required: ['incident_id'],
        additionalProperties: false,
      },
      run: (a, ctx) =>
        call(
          client,
          `v1/incidents/${encodeURIComponent(String(a.incident_id))}`,
          {},
          ctx.signal,
          (j) => `Incident with ${count(j.transcripts)} transcript chunk(s).`,
        ),
    },
    {
      ...base('search_transcripts'),
      name: 'search_transcripts',
      title: 'Search radio transcripts',
      description:
        'Full-text search of scanner/rail radio transcripts, newest first, optionally limited to one channel. Recent by default (since_minutes, 60); start/end search any archived window (a year back), e.g. a past evening. Long results are paged (data.next_cursor).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          since_minutes: SINCE(60, ARCHIVE_MINUTES),
          ...WINDOW,
          channel: { type: 'string', minLength: 1, maxLength: 80 },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          ...CURSOR,
        },
        required: ['query'],
        additionalProperties: false,
      },
      async run(a, ctx) {
        const absolute = typeof a.start === 'string' || typeof a.end === 'string';
        const out = await call(
          client,
          'v1/transcripts/search',
          {
            q: a.query as string,
            since_minutes: (a.since_minutes as number | undefined) ?? 60,
            channel: a.channel as string | undefined,
            limit: a.limit as number | undefined,
            start: a.start as string | undefined,
            end: a.end as string | undefined,
            cursor: a.cursor as string | undefined,
          },
          ctx.signal,
          (j) => {
            const w = windowOf(j);
            return `${count(j.results)} transcript match(es)${w ? ` ${w.label}` : ''}.${j.next_cursor ? MORE : ''}`;
          },
        );
        if (!out.isError && absolute && !windowOf((out.data ?? {}) as Json))
          return noWindowSupport();
        return out;
      },
    },
    {
      ...base('rail_activity_near'),
      name: 'rail_activity_near',
      title: 'Rail radio activity near a point',
      description:
        "Railroad radio for the rail line near a point: road/dispatcher transcripts, defect-detector readouts, recordings not transcribed yet, EOT/HOT telemetry and labels for why a train is stopped. Recent by default (since_minutes, 30); start/end ask about any archived window (a year back), judged from Pulse's archived receiver history. For rail voice and EOT/HOT it relays Pulse's verdict: activity found, quiet (only when Pulse proves every channel covering the point was listened to for the whole window), no coverage, or can't confirm, so 0 messages is never mistaken for a quiet line. Lists hold at most `limit` items (default 100); data.next_cursor pages on. For a timeline with stops and starts, use rail_history.",
      inputSchema: {
        type: 'object',
        properties: {
          ...LATLON,
          since_minutes: SINCE(30, ARCHIVE_MINUTES),
          ...WINDOW,
          subdivision: { type: 'string', maxLength: 80 },
          railroad: { type: 'string', maxLength: 20 },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
          ...CURSOR,
        },
        required: ['lat', 'lon'],
        additionalProperties: false,
      },
      async run(a, ctx) {
        const lat = a.lat as number;
        const lon = a.lon as number;
        const asked = (a.since_minutes as number | undefined) ?? 30;
        const absolute = typeof a.start === 'string' || typeof a.end === 'string';
        // Every name the datasets give the track here, plus the caller's hint.
        const tracks: TrackNames[] = opts.rail ? opts.rail.tracksNear(lat, lon) : [];
        if (typeof a.subdivision === 'string' && a.subdivision.trim())
          tracks.push({
            label: 'caller hint',
            names: [{ dataset: 'caller', name: a.subdivision.trim() }],
            railroads: typeof a.railroad === 'string' ? [a.railroad] : [],
          });
        const st = await feeds();
        // Pulse down: same answer as before, without a second timeout.
        if (!st.ok && st.err instanceof PulseUnavailableError) return errorOutput(st.err);
        const status = st.ok ? st.status : undefined;
        // The subdivision hint is the name Pulse's own config uses for this track when one of
        // its aliases matches, else a plain name; Pulse uses it for its note, never to pick
        // channels. The railroad hint narrows the channels Pulse checks, so only the caller's.
        const match = status ? matchCoverageLine(status, tracks) : undefined;
        const firstName = tracks.find((t) => t.names.length)?.names[0]?.name;
        const hint =
          match?.line.name ??
          (typeof a.subdivision === 'string' && a.subdivision.trim()
            ? plainLineName(a.subdivision)
            : firstName
              ? plainLineName(firstName)
              : undefined);
        const railroad = (typeof a.railroad === 'string' && a.railroad.trim()) || undefined;
        let j: Json;
        try {
          j = await client.get<Json>(
            'v1/rail/activity',
            {
              lat,
              lon,
              since_minutes: asked,
              subdivision: hint,
              railroad,
              start: a.start as string | undefined,
              end: a.end as string | undefined,
              limit: a.limit as number | undefined,
              cursor: a.cursor as string | undefined,
            },
            ctx.signal,
          );
        } catch (err) {
          return errorOutput(err);
        }
        const win = windowOf(j);
        if (absolute && !win) return noWindowSupport();
        const since = win && (absolute || a.cursor) ? win.minutes : asked;
        const when = win && (absolute || a.cursor) ? win.label : `in the last ${since} min`;
        const historical = j.historical === true;
        const here = tracks.length ? lineLabel(tracks) : 'this point';
        const verdicts = parseVerdicts(j.verdicts);
        const judged = verdicts
          ? fromVerdicts(j, verdicts, { status, tracks, since, railroad, here, when, historical })
          : withoutVerdicts(j, { status, tracks, since, here, now: now() });
        // Labels are machine-derived from radio: cap how many and how long (review MCP-3).
        const all = Array.isArray(j.reason_labels)
          ? (j.reason_labels as Array<{ label?: unknown }>).map((l) => String(l?.label ?? ''))
          : [];
        const labels = all.slice(0, 10).map((l) => (l.length > 80 ? l.slice(0, 79) + '…' : l));
        const more = all.length > labels.length ? ` (+${all.length - labels.length} more)` : '';
        const why = labels.length
          ? ` Machine-labelled likely reason: ${labels.join(', ')}${more}.`
          : '';
        return {
          summary: `${judged.summary}${why}${j.next_cursor ? MORE : ''}`,
          data: {
            ...j,
            ...judged.data,
            line_names_checked: tracks.map((t) => ({ track: t.label, names: t.names })),
            pulse_subdivision_hint: hint,
            coverage_check: judged.check,
          },
          observedAt: typeof j.generated_at === 'string' ? j.generated_at : undefined,
        };
      },
    },
    {
      ...base('rail_history'),
      name: 'rail_history',
      title: 'Rail history timeline',
      description:
        "What happened on a rail line over a time range, as one timeline in time order: rail radio transcripts, EOT/HOT status changes (moving, stopped with brakes released, stopped with brakes applied, emergency) and defect-detector readouts, with a short summary of each EOT unit's stops and starts, Pulse's verdicts for the window and when each receiver was listening, so a quiet stretch can be told from no coverage for past times too. Place: lat/lon, or a subdivision name (e.g. 'Plymouth Sub'). Times: ISO 8601, America/Detroit local time without an offset (e.g. start 2026-12-17T18:00, end 2026-12-18T00:00); default the last 12 hours. At most 31 days per call; data.next_cursor pages on.",
      inputSchema: {
        type: 'object',
        properties: {
          ...WINDOW,
          since_minutes: SINCE(720, HISTORY_MINUTES),
          ...LATLON,
          subdivision: { type: 'string', minLength: 1, maxLength: 80 },
          railroad: { type: 'string', maxLength: 20 },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
          ...CURSOR,
        },
        additionalProperties: false,
      },
      async run(a, ctx) {
        const hasLat = typeof a.lat === 'number';
        if (hasLat !== (typeof a.lon === 'number'))
          return {
            summary: 'Give both lat and lon, or neither.',
            isError: true,
            errorKind: 'bad_request',
          };
        const sub = typeof a.subdivision === 'string' ? a.subdivision.trim() : '';
        if (!hasLat && !sub)
          return {
            summary:
              "Give a place: lat and lon, or a subdivision name (for example 'Plymouth Sub').",
            isError: true,
            errorKind: 'bad_request',
          };
        let j: Json;
        try {
          j = await client.get<Json>(
            'v1/rail/history',
            {
              start: a.start as string | undefined,
              end: a.end as string | undefined,
              since_minutes: a.since_minutes as number | undefined,
              lat: a.lat as number | undefined,
              lon: a.lon as number | undefined,
              subdivision: sub || undefined,
              railroad: a.railroad as string | undefined,
              limit: a.limit as number | undefined,
              cursor: a.cursor as string | undefined,
            },
            ctx.signal,
          );
        } catch (err) {
          return errorOutput(err);
        }
        const win = windowOf(j);
        const historical = j.historical === true;
        const counts = (j.counts && typeof j.counts === 'object' ? j.counts : {}) as Json;
        const n = (k: string) => (typeof counts[k] === 'number' ? (counts[k] as number) : 0);
        const verdicts = parseVerdicts(j.verdicts);
        const st = historical ? undefined : await feeds();
        const status = st?.ok ? st.status : undefined;
        const window_min = win?.minutes ?? (a.since_minutes as number | undefined) ?? 720;
        const rail = checkVerdict('rail_radio', verdicts?.rail_radio, {
          status,
          window_min,
          listed: n('transcripts') + n('detector_readouts') + n('recordings_without_text'),
          historical,
        });
        const eot = checkVerdict('eot', verdicts?.eot, {
          status,
          window_min,
          listed: n('eot_packets'),
          historical,
        });
        const place = (j.place && typeof j.place === 'object' ? j.place : {}) as Json;
        const here =
          typeof place.subdivision === 'string' ? `the ${place.subdivision}` : 'this point';
        const summary = (j.summary && typeof j.summary === 'object' ? j.summary : {}) as Json;
        // Pulse's own text ends with its verdict states; the gateway's sentences replace them.
        const pulseText = (typeof summary.text === 'string' ? summary.text : '').replace(
          /\s*Rail voice: \w+; EOT\/HOT: \w+\.$/,
          '',
        );
        return {
          summary: `${pulseText} Rail radio: ${railVerdictSentence(rail, here)} EOT/HOT: ${railVerdictSentence(eot, here)}${j.next_cursor ? MORE : ''}`,
          data: { ...j, coverage_check: { rail_radio: rail, eot } },
          observedAt: typeof j.generated_at === 'string' ? j.generated_at : undefined,
        };
      },
    },
    {
      ...base('eot_unit_timeline'),
      name: 'eot_unit_timeline',
      title: 'EOT unit timeline',
      description:
        "Every packet from one EOT/HOT unit id (from rail_activity_near, rail_history or a past answer) over a time range, collapsed into status changes: moving, stopped with brakes released, stopped with brakes applied, emergency (or no air, for an uncharged EOT), with brake pipe pressure, times and the unit's stops and starts. detail=packets lists the packets themselves. Times: ISO 8601, America/Detroit local without an offset; default the last 24 hours, any archived window (a year back). data.next_cursor pages on. Says when the EOT receiver was listening, so no packets can be told from no coverage.",
      inputSchema: {
        type: 'object',
        properties: {
          unit_id: { type: 'integer', minimum: 0, maximum: 2147483647 },
          ...WINDOW,
          since_minutes: SINCE(1440, ARCHIVE_MINUTES),
          detail: { type: 'string', enum: ['segments', 'packets'] },
          limit: { type: 'integer', minimum: 1, maximum: 1000 },
          ...CURSOR,
        },
        required: ['unit_id'],
        additionalProperties: false,
      },
      async run(a, ctx) {
        let j: Json;
        try {
          j = await client.get<Json>(
            `v1/rail/eot/${encodeURIComponent(String(a.unit_id))}/timeline`,
            {
              start: a.start as string | undefined,
              end: a.end as string | undefined,
              since_minutes: a.since_minutes as number | undefined,
              detail: a.detail as string | undefined,
              limit: a.limit as number | undefined,
              cursor: a.cursor as string | undefined,
            },
            ctx.signal,
          );
        } catch (err) {
          return errorOutput(err);
        }
        const summary = (j.summary && typeof j.summary === 'object' ? j.summary : {}) as Json;
        const cov = (j.coverage && typeof j.coverage === 'object' ? j.coverage : {}) as Json;
        const comps = Array.isArray(cov.components) ? (cov.components as Json[]) : [];
        const rx = comps.find(
          (c) => typeof c.component === 'string' && c.component.startsWith('receiver:'),
        );
        const pct = typeof rx?.covered_pct === 'number' ? rx.covered_pct : undefined;
        const gaps = Array.isArray(rx?.gaps) ? (rx.gaps as Json[]) : [];
        const coverage =
          pct === undefined
            ? " Pulse's heartbeat history has no record of the EOT receiver in this window: no packets means no coverage, not that the unit wasn't there."
            : pct >= 100
              ? ' The EOT receiver was listening for the whole window.'
              : ` The EOT receiver's history covers ${pct}% of the window (${gaps.length} gap(s), see data.coverage): no packets inside a gap means no coverage.`;
        return {
          summary: `${typeof summary.text === 'string' ? summary.text : ''}${coverage}${j.next_cursor ? MORE : ''}`,
          data: j,
          observedAt: typeof j.generated_at === 'string' ? j.generated_at : undefined,
        };
      },
    },
    {
      ...base('feeds_status'),
      name: 'feeds_status',
      title: 'Pulse feed status',
      description:
        'Which scanner and rail radio feeds Pulse is monitoring, whether each is up, whether a receiver is installed/online for it, and which area or rail lines it covers. Example placeholder feeds are marked and never count as coverage.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run(_a, ctx) {
        let j: Json;
        try {
          j = await client.get<Json>('v1/feeds/status', {}, ctx.signal);
        } catch (err) {
          return errorOutput(err);
        }
        const status = parseFeedsStatus(j);
        const examples = status.feeds.filter(isExampleFeed);
        const real = status.feeds.filter((f) => !isExampleFeed(f));
        const parts = [
          `${real.length} feed(s): ${real.filter((f) => f.state === 'up').length} up.`,
        ];
        if (examples.length)
          parts.push(
            `${examples.length} example placeholder feed(s) ignored (${examples
              .slice(0, 5)
              .map((f) => f.feed_id)
              .join(', ')}).`,
          );
        if (reportsCoverage(status)) {
          const label = { rail_radio: 'rail radio', eot: 'EOT/HOT', public_safety: 'scanner' };
          const kinds = (['rail_radio', 'eot', 'public_safety'] as const).map((k) => {
            const st = status.coverage_summary?.[k];
            const fs = feedsOfKind(status, k);
            const own = fs.length
              ? fs
                  .map((f) => f.receiver?.state ?? 'unknown')
                  .reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {})
              : {};
            const detail = Object.entries(own)
              .map(([x, n]) => `${n} ${x}`)
              .join(', ');
            return `${label[k]}: ${st ?? (fs.length ? 'see feeds' : 'not_configured')}${detail ? ` (${detail})` : ''}`;
          });
          parts.push(`Coverage: ${kinds.join('; ')}.`);
        } else {
          parts.push(
            'This Pulse does not report receivers or coverage (older version), so a feed with no recent audio may be quiet or uncovered.',
          );
        }
        // Mark examples even if this Pulse didn't, so nothing downstream counts them.
        const feedsOut = (Array.isArray(j.feeds) ? (j.feeds as Json[]) : []).map((f) =>
          f &&
          typeof f === 'object' &&
          isExampleFeed({ feed_id: String(f.feed_id ?? ''), example: f.example === true })
            ? { ...f, example: true }
            : f,
        );
        return {
          summary: parts.join(' '),
          data: {
            ...j,
            feeds: feedsOut,
            kinds: real.map((f) => ({ feed_id: f.feed_id, kind: feedKind(f) ?? 'other' })),
          },
          observedAt: typeof j.generated_at === 'string' ? j.generated_at : undefined,
        };
      },
    },
  ];
}
