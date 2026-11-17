import { Badge, Group, Stack, Text } from '@mantine/core';

import { RISK_SCORE_MAX, RISK_SCORE_THRESHOLD_DEFAULT } from '@/server/config';
import { riskBand, type RiskBand } from '@/server/domain/risk-score';

/**
 * The Risk Score as a coloured number (`SPEC.md` Risk Score). Dark text on all
 * three fills: contrast 6.70 green, 11.45 yellow, 5.61 red, so the number reads
 * without relying on the colour alone.
 */

const BAND_COLOUR: Record<RiskBand, string> = {
  low: 'green.7',
  near: 'yellow.5',
  above: 'red.6',
};

const BAND_LABEL: Record<RiskBand, string> = {
  low: 'Low',
  near: 'Near the threshold',
  above: 'Above the threshold',
};

const DARK_TEXT = () => ({ root: { '--badge-color': 'var(--mantine-color-dark-9)' } });

export function RiskScoreBadge({ score }: { score: number | null }) {
  if (score === null) {
    return (
      <Text span c="dimmed" title="Not scored">
        —
      </Text>
    );
  }
  const band = riskBand(score, RISK_SCORE_THRESHOLD_DEFAULT);
  return (
    <Badge
      circle
      size="lg"
      color={BAND_COLOUR[band]}
      vars={DARK_TEXT}
      aria-label={`Risk Score ${String(score)}, ${BAND_LABEL[band].toLowerCase()}`}
    >
      {score}
    </Badge>
  );
}

/** Range of scores in each band, derived from the threshold. */
const RANGES: Record<RiskBand, string> = {
  low: `0–${String(RISK_SCORE_THRESHOLD_DEFAULT - 2)}`,
  near: `${String(RISK_SCORE_THRESHOLD_DEFAULT - 1)}–${String(RISK_SCORE_THRESHOLD_DEFAULT)}`,
  above: `${String(RISK_SCORE_THRESHOLD_DEFAULT + 1)}–${String(RISK_SCORE_MAX)}`,
};

export function RiskScoreLegend() {
  return (
    <Stack gap={4}>
      <Group gap="md">
        {(['low', 'near', 'above'] as const).map((band) => (
          <Group key={band} gap={6}>
            <Badge color={BAND_COLOUR[band]} vars={DARK_TEXT}>
              {RANGES[band]}
            </Badge>
            <Text size="xs">{BAND_LABEL[band]}</Text>
          </Group>
        ))}
      </Group>
      <Text size="xs">
        Points come only from the Traveller&apos;s answers. Sleep under 6 hours 1, under 4 hours 2.
        Tired or a little stressed 1, unwell or very stressed 2. Weather along the route: rain, wind
        or other 1; snow, fog or smoke 2; ice 3. Roads: wet or other 1; snow, slush, closure or
        construction 2; icy 3. Driving in the dark, or unsure, 1. Phone coverage unsure 1, none 2. A
        declared Journey over 4 hours 1. The threshold is {RISK_SCORE_THRESHOLD_DEFAULT}.
      </Text>
      <Text size="xs" c="dimmed">
        Outside sources are stored for the record.
      </Text>
    </Stack>
  );
}
