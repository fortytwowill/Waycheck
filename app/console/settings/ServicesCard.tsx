'use client';

import {
  Anchor,
  Button,
  Card,
  Group,
  PasswordInput,
  Stack,
  Switch,
  Text,
  Title,
} from '@mantine/core';
import { saveSetting } from '@/components/send-json';
import { IconCircleCheckFilled, IconCircleXFilled } from '@tabler/icons-react';
import { useCallback, useState } from 'react';

import type { SourcesJson } from './types';

export type TestableSource =
  | 'google_maps'
  | 'road_alberta'
  | 'road_saskatchewan'
  | 'road_manitoba'
  | 'road_bc'
  | 'sunrise_sunset'
  | 'email';

/**
 * A "Test" button that asks the server to probe the saved value and shows the
 * answer beside it. The result carries an icon and the words, so it never
 * relies on coloured text.
 */
export function SourceTestButton({
  source,
  disabled,
  label = 'Test',
}: {
  readonly source: TestableSource;
  readonly disabled?: boolean;
  readonly label?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; detail: string } | null>(null);

  const run = useCallback(async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/console/settings/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source }),
      });
      const body = (await response.json().catch(() => null)) as {
        ok?: boolean;
        detail?: string;
        error?: string;
      } | null;
      setResult(
        response.ok && body
          ? { ok: body.ok === true, detail: body.detail ?? '' }
          : { ok: false, detail: body?.error ?? `The test answered ${String(response.status)}.` },
      );
    } finally {
      setBusy(false);
    }
  }, [source]);

  return (
    <Group gap="xs" wrap="nowrap" align="flex-start">
      <Button variant="default" size="compact-sm" loading={busy} disabled={disabled === true} onClick={() => void run()}>
        {label}
      </Button>
      {result && (
        <Group gap={6} wrap="nowrap" align="flex-start" role="status">
          {result.ok ? (
            <IconCircleCheckFilled size={18} color="var(--mantine-color-green-8)" aria-label="Worked" />
          ) : (
            <IconCircleXFilled size={18} color="var(--mantine-color-red-8)" aria-label="Failed" />
          )}
          <Text size="sm">{result.detail}</Text>
        </Group>
      )}
    </Group>
  );
}

interface Props {
  readonly sources: SourcesJson;
  readonly onSaved: () => Promise<void>;
}

/** Keys for the services Waycheck reads for Routes, weather, Road Conditions and daylight. */
export function ServicesCard({ sources, onSaved }: Props) {
  const [googleMapsKey, setGoogleMapsKey] = useState('');
  const [roadAlbertaKey, setRoadAlbertaKey] = useState('');
  const [roadSaskatchewanKey, setRoadSaskatchewanKey] = useState('');
  const [roadManitobaKey, setRoadManitobaKey] = useState('');
  const [roadBcEnabled, setRoadBcEnabled] = useState(sources.roadBcEnabled);
  const [saving, setSaving] = useState(false);

  const save = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const body: Record<string, string | boolean> = {};
      if (googleMapsKey.trim()) body.googleMapsKey = googleMapsKey.trim();
      if (roadAlbertaKey.trim()) body.roadAlbertaKey = roadAlbertaKey.trim();
      if (roadSaskatchewanKey.trim()) body.roadSaskatchewanKey = roadSaskatchewanKey.trim();
      if (roadManitobaKey.trim()) body.roadManitobaKey = roadManitobaKey.trim();
      if (roadBcEnabled !== sources.roadBcEnabled) body.roadBcEnabled = roadBcEnabled;

      setSaving(true);
      try {
        const saved = await saveSetting('/api/console/settings/sources', body, 'Services saved.');
        if (!saved) return;
        setGoogleMapsKey('');
        setRoadAlbertaKey('');
        setRoadSaskatchewanKey('');
        setRoadManitobaKey('');
        await onSaved();
      } finally {
        setSaving(false);
      }
    },
    [googleMapsKey, roadAlbertaKey, roadSaskatchewanKey, roadManitobaKey, roadBcEnabled, sources, onSaved],
  );

  const placeholder = (saved: boolean, empty: string) => (saved ? 'Saved — leave blank to keep' : empty);

  return (
    <Card withBorder p="lg">
      <Stack gap="sm">
        <Title order={2} size="h4">Outside services</Title>
        <Text size="sm" c="dimmed">
          Waycheck uses these for Routes, weather, Road Conditions and daylight. Keys are sealed
          when saved and never shown again.
        </Text>
        <form onSubmit={save}>
          <Stack gap="md">
            <Stack gap={6}>
              <PasswordInput
                label="Google Maps Platform key"
                description="Used for Routes, Geocoding and Weather. Turn on those three APIs for this key in Google Cloud."
                placeholder={placeholder(sources.googleMaps, 'AIza…')}
                value={googleMapsKey}
                onChange={(event) => setGoogleMapsKey(event.currentTarget.value)}
              />
              <SourceTestButton source="google_maps" disabled={!sources.googleMaps} />
            </Stack>

            <Text fw={600}>Road Conditions</Text>
            <Stack gap={6}>
              <PasswordInput
                label="511 Alberta key"
                description="Free from 511.alberta.ca/developers."
                placeholder={placeholder(sources.roadAlberta, 'paste the key')}
                value={roadAlbertaKey}
                onChange={(event) => setRoadAlbertaKey(event.currentTarget.value)}
              />
              <SourceTestButton source="road_alberta" disabled={!sources.roadAlberta} />
            </Stack>
            <Stack gap={6}>
              <PasswordInput
                label="Saskatchewan Highway Hotline key"
                description="Saskatchewan's developer page was offline on 7 November 2026; paste a key it issued if you have one."
                placeholder={placeholder(sources.roadSaskatchewan, 'paste the key')}
                value={roadSaskatchewanKey}
                onChange={(event) => setRoadSaskatchewanKey(event.currentTarget.value)}
              />
              <SourceTestButton source="road_saskatchewan" disabled={!sources.roadSaskatchewan} />
            </Stack>
            <Stack gap={6}>
              <PasswordInput
                label="Manitoba 511 key"
                description="Free from manitoba511.ca/developers."
                placeholder={placeholder(sources.roadManitoba, 'paste the key')}
                value={roadManitobaKey}
                onChange={(event) => setRoadManitobaKey(event.currentTarget.value)}
              />
              <SourceTestButton source="road_manitoba" disabled={!sources.roadManitoba} />
            </Stack>
            <Stack gap={6}>
              <Switch
                label="DriveBC (British Columbia)"
                description="Open data, no key needed."
                checked={roadBcEnabled}
                onChange={(event) => setRoadBcEnabled(event.currentTarget.checked)}
              />
              <SourceTestButton source="road_bc" />
            </Stack>

            <Stack gap={6}>
              <Text fw={600}>Daylight Window</Text>
              <Text size="sm">
                Sunrise and sunset times come from{' '}
                <Anchor href="https://sunrise-sunset.org" target="_blank" rel="noreferrer">
                  sunrise-sunset.org
                </Anchor>{' '}
                (no key needed).
              </Text>
              <SourceTestButton source="sunrise_sunset" />
            </Stack>

            <Group justify="flex-end">
              <Button type="submit" loading={saving}>
                Save services
              </Button>
            </Group>
          </Stack>
        </form>
      </Stack>
    </Card>
  );
}
