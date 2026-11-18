import { ROAD_EVENT_CORRIDOR_KM } from '../config';
import type {
  NightTravelAnswer,
  PhoneCoverage,
  RoadCondition,
  WeatherCondition,
} from '../db/schema';
import { formatWallTime } from './parse-time';
import { riskBreakdown, WEATHER_POINTS, type RiskFactor } from './risk-score';
import { isInTheDark, type SourceCheckResult } from './source-check';
import { MS_PER_MINUTE } from '../clock';

/**
 * A Traveller's risk evaluation (`docs/adr/0011`): for each question, what they
 * texted, the points it earned, and what the outside sources said for the
 * record, with a flag where the two disagree. The sources never change the
 * points. Pure: the route supplies the rows it read.
 */

export interface EvaluationRow {
  readonly factor: RiskFactor;
  readonly label: string;
  /** What the Traveller texted, in words. A dash when never answered. */
  readonly traveller: string;
  /** Null when the declaration is incomplete, so no score was made. */
  readonly points: number | null;
  /** Null when no outside source can answer the question. */
  readonly sources: readonly string[] | null;
  readonly flag: string | null;
}

export interface EvaluationInput {
  readonly zone: string;
  readonly departure: Date | null;
  readonly arrival: Date | null;
  readonly answers: {
    readonly minutesSlept: number | null;
    readonly physicalCondition: number | null;
    readonly mentalCondition: number | null;
    readonly declaredWeather: WeatherCondition | null;
    readonly declaredWeatherNote: string | null;
    readonly declaredRoad: RoadCondition | null;
    readonly declaredRoadNote: string | null;
    readonly nightTravel: NightTravelAnswer | null;
    readonly phoneCoverage: PhoneCoverage | null;
  };
  readonly sources: { readonly checkedAt: Date; readonly result: SourceCheckResult } | null;
}

const MINUTES_PER_HOUR = 60;
const DASH = '—';
const NOT_CHECKED: readonly string[] = ['Not checked.'];

const LABELS: Readonly<Record<RiskFactor, string>> = {
  sleep: 'Sleep last night',
  physical: 'Physical condition',
  mental: 'Mental condition',
  weather: 'Weather along the route',
  roads: 'Roads along the route',
  night: 'Driving in the dark',
  coverage: 'Phone coverage',
  duration: 'Journey length',
};

const PHYSICAL = ['Well rested', 'Tired', 'Unwell'] as const;
const MENTAL = ['Calm and focused', 'A little stressed', 'Very stressed'] as const;

const WEATHER_TEXT: Readonly<Record<WeatherCondition, string>> = {
  clear: 'Clear',
  rain: 'Rain',
  snow: 'Snow',
  fog_or_smoke: 'Fog or smoke',
  ice: 'Ice or freezing rain',
  wind: 'Strong wind',
  other: 'Other',
};

const ROAD_TEXT: Readonly<Record<RoadCondition, string>> = {
  dry: 'Dry',
  wet: 'Wet',
  snow: 'Snow or slush',
  ice: 'Icy',
  closure: 'Closure or construction',
  other: 'Other',
};

const NIGHT_TEXT: Readonly<Record<NightTravelAnswer, string>> = {
  yes: 'Yes',
  no: 'No',
  unsure: 'Unsure',
};

const COVERAGE_TEXT: Readonly<Record<PhoneCoverage, string>> = {
  yes: 'Yes, the whole way',
  no: 'No',
  unsure: 'Unsure',
};

const FEED_LABEL: Readonly<Record<SourceCheckResult['roads']['feeds'][number]['source'], string>> = {
  road_alberta: '511 Alberta',
  road_saskatchewan: 'Saskatchewan Highway Hotline',
  road_manitoba: 'Manitoba 511',
  road_bc: 'DriveBC',
};

/** "2 h 5 min", "2 h", "45 min": whole minutes, a zero part left out. */
function duration(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / MINUTES_PER_HOUR);
  const minutes = totalMinutes % MINUTES_PER_HOUR;
  return [hours > 0 ? `${String(hours)} h` : '', minutes > 0 || hours === 0 ? `${String(minutes)} min` : '']
    .filter((part) => part !== '')
    .join(' ');
}

function withNote(text: string, note: string | null): string {
  return note ? `${text}: ${note}` : text;
}

function sleepText(minutes: number): string {
  const hours = Number((minutes / MINUTES_PER_HOUR).toFixed(1));
  return `${String(hours)} ${hours === 1 ? 'hour' : 'hours'}`;
}

type Outcome = { readonly ok: boolean; readonly detail: string };

/**
 * One line per place. The place's own failure comes first because every other
 * check depended on it; then the check's failure; then the check's good news.
 */
function perPlace<T extends Outcome>(
  places: SourceCheckResult['places'],
  checks: { readonly start: T; readonly destination: T },
  good: (check: T) => string,
): string[] {
  return (['start', 'destination'] as const).map((which) => {
    const place = places[which];
    if (!place.ok) return `${place.query}: ${place.detail}`;
    const check = checks[which];
    return `${place.address ?? place.query}: ${check.ok ? good(check) : check.detail}`;
  });
}

interface Checked {
  readonly sources: readonly string[];
  readonly flag: string | null;
}

function weatherSources(
  result: SourceCheckResult,
  declared: WeatherCondition | null,
): Checked {
  const lines = perPlace(result.places, result.weather, (check) => {
    const text = check.description ?? check.detail;
    return check.temperatureC === undefined
      ? text
      : `${text}, ${String(Math.round(check.temperatureC))} °C`;
  });
  const worse =
    declared !== null &&
    [result.weather.start, result.weather.destination].some(
      (check) =>
        check.ok && check.condition !== undefined && WEATHER_POINTS[check.condition] > WEATHER_POINTS[declared],
    );
  return { sources: lines, flag: worse ? 'Sources report worse' : null };
}

function roadSources(result: SourceCheckResult, declared: RoadCondition | null): Checked {
  const { feeds, events } = result.roads;
  if (feeds.length === 0) {
    return { sources: ['No Road Conditions source is configured.'], flag: null };
  }

  const lines = [
    ...feeds
      .filter((feed) => !feed.ok)
      .map((feed) => `${FEED_LABEL[feed.source]}: ${feed.detail}`),
    ...events.map(
      (event) =>
        `${FEED_LABEL[event.source]}, ${event.road || 'road not named'}: ${event.description} (${String(event.distanceKm)} km from the Route)`,
    ),
  ];
  if (events.length === 0 && feeds.every((feed) => feed.ok)) {
    lines.push(`No events reported within ${String(ROAD_EVENT_CORRIDOR_KM)} km of the Route.`);
  }
  const flag = events.length > 0 && declared === 'dry' ? 'Events reported near the Route' : null;
  return { sources: lines, flag };
}

function nightSources(
  input: EvaluationInput,
  result: SourceCheckResult,
  declared: NightTravelAnswer | null,
): Checked {
  const { zone, departure, arrival } = input;
  const time = (iso: string | undefined): string =>
    iso === undefined ? DASH : formatWallTime(new Date(iso), zone);

  const lines = perPlace(
    result.places,
    result.daylight,
    (check) => `sunrise ${time(check.sunrise)}, sunset ${time(check.sunset)}`,
  );

  const { start, destination } = result.daylight;
  if (
    departure &&
    arrival &&
    start.ok &&
    destination.ok &&
    start.sunrise &&
    start.sunset &&
    destination.sunrise &&
    destination.sunset
  ) {
    const dark = isInTheDark({
      departure,
      arrival,
      startSunrise: new Date(start.sunrise),
      startSunset: new Date(start.sunset),
      destinationSunrise: new Date(destination.sunrise),
      destinationSunset: new Date(destination.sunset),
    });
    const span = `Departure ${formatWallTime(departure, zone)} and arrival ${formatWallTime(arrival, zone)}`;
    lines.push(dark ? `${span} are partly in the dark.` : `${span} are in daylight.`);
    const disagrees = (declared === 'no' && dark) || (declared === 'yes' && !dark);
    return { sources: lines, flag: disagrees ? 'Sources disagree' : null };
  }
  return { sources: lines, flag: null };
}

function durationSources(input: EvaluationInput, result: SourceCheckResult): Checked {
  const { route } = result;
  if (!route.ok || route.durationSec === undefined) {
    return { sources: [`Driving time: ${route.detail}`], flag: null };
  }
  const minutes = Math.round(route.durationSec / MINUTES_PER_HOUR);
  const distance = route.distanceKm === undefined ? '' : ` (${String(route.distanceKm)} km)`;
  const { departure, arrival } = input;
  const shorter =
    departure !== null &&
    arrival !== null &&
    arrival.getTime() - departure.getTime() < route.durationSec * 1000;
  return {
    sources: [`Google estimates ${duration(minutes)} of driving${distance}.`],
    flag: shorter ? 'Shorter than the drive' : null,
  };
}

export function buildRiskEvaluation(input: EvaluationInput): {
  readonly rows: readonly EvaluationRow[];
  readonly checkedAt: Date | null;
} {
  const { answers, departure, arrival, zone } = input;
  const result = input.sources?.result ?? null;

  const complete =
    answers.minutesSlept !== null &&
    answers.physicalCondition !== null &&
    answers.mentalCondition !== null &&
    answers.declaredWeather !== null &&
    answers.declaredRoad !== null &&
    answers.nightTravel !== null &&
    answers.phoneCoverage !== null &&
    departure !== null &&
    arrival !== null;
  const points = complete
    ? riskBreakdown({
        minutesSlept: answers.minutesSlept,
        physicalCondition: answers.physicalCondition,
        mentalCondition: answers.mentalCondition,
        declaredWeather: answers.declaredWeather,
        declaredRoad: answers.declaredRoad,
        nightTravel: answers.nightTravel,
        phoneCoverage: answers.phoneCoverage,
        durationMs: arrival.getTime() - departure.getTime(),
      })
    : null;

  const declaredDuration =
    departure && arrival
      ? `${duration(Math.round((arrival.getTime() - departure.getTime()) / MS_PER_MINUTE))}, ${formatWallTime(departure, zone)}–${formatWallTime(arrival, zone)}`
      : DASH;

  const said: Readonly<Record<RiskFactor, string>> = {
    sleep: answers.minutesSlept === null ? DASH : sleepText(answers.minutesSlept),
    physical: PHYSICAL[(answers.physicalCondition ?? 0) - 1] ?? DASH,
    mental: MENTAL[(answers.mentalCondition ?? 0) - 1] ?? DASH,
    weather: answers.declaredWeather
      ? withNote(WEATHER_TEXT[answers.declaredWeather], answers.declaredWeatherNote)
      : DASH,
    roads: answers.declaredRoad
      ? withNote(ROAD_TEXT[answers.declaredRoad], answers.declaredRoadNote)
      : DASH,
    night: answers.nightTravel ? NIGHT_TEXT[answers.nightTravel] : DASH,
    coverage: answers.phoneCoverage ? COVERAGE_TEXT[answers.phoneCoverage] : DASH,
    duration: declaredDuration,
  };

  // Questions an outside source can check; the rest only the Traveller can answer.
  const checked: Partial<Record<RiskFactor, Checked>> = result
    ? {
        weather: weatherSources(result, answers.declaredWeather),
        roads: roadSources(result, answers.declaredRoad),
        night: nightSources(input, result, answers.nightTravel),
        duration: durationSources(input, result),
      }
    : {
        weather: { sources: NOT_CHECKED, flag: null },
        roads: { sources: NOT_CHECKED, flag: null },
        night: { sources: NOT_CHECKED, flag: null },
        duration: { sources: NOT_CHECKED, flag: null },
      };

  const order: readonly RiskFactor[] = [
    'sleep',
    'physical',
    'mental',
    'weather',
    'roads',
    'night',
    'coverage',
    'duration',
  ];
  return {
    rows: order.map((factor) => ({
      factor,
      label: LABELS[factor],
      traveller: said[factor],
      points: points?.[factor] ?? null,
      sources: checked[factor]?.sources ?? null,
      flag: checked[factor]?.flag ?? null,
    })),
    checkedAt: input.sources?.checkedAt ?? null,
  };
}
