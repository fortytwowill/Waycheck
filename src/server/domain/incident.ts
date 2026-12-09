import { parseChoice } from './declaration';

/**
 * The numbered list a Traveller picks from after `INCIDENT` (`docs/adr/0015`).
 * Order is the number they reply with: 1 breakdown, 2 road closure, and so on.
 */
export const INCIDENT_TYPES = ['breakdown', 'road_closure', 'accident', 'weather_change', 'other'] as const;

export type IncidentType = (typeof INCIDENT_TYPES)[number];

export const INCIDENT_TYPE_LABEL: Readonly<Record<IncidentType, string>> = {
  breakdown: 'breakdown',
  road_closure: 'road closure',
  accident: 'accident',
  weather_change: 'weather change',
  other: 'other',
};

/** The type a reply names, or `undefined` when it names none. A number alone or a free word is not a type. */
export function parseIncidentType(body: string): IncidentType | undefined {
  return parseChoice(body, INCIDENT_TYPES)?.value;
}
