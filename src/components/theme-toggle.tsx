'use client';

import { Button, Tooltip } from '@mantine/core';
import { IconDeviceLaptop, IconMoon, IconSun } from '@tabler/icons-react';
import { useMantineColorScheme, type MantineColorScheme } from '@mantine/core';
import { useSyncExternalStore, type ReactNode } from 'react';

/**
 * The light / system / dark toggle, in the iCTRL and Grapplr pattern: a small
 * segmented control that persists the choice through Mantine's color scheme
 * manager (localStorage), with "system" following the device setting.
 */

/** The three choices. The Console header's phone menu lists the same ones. */
export const THEME_OPTIONS: ReadonlyArray<{
  value: MantineColorScheme;
  label: string;
  icon: ReactNode;
}> = [
  { value: 'light', label: 'Light', icon: <IconSun size={14} /> },
  { value: 'auto', label: 'System', icon: <IconDeviceLaptop size={14} /> },
  { value: 'dark', label: 'Dark', icon: <IconMoon size={14} /> },
];

// False while the server renders and while the browser hydrates, true after:
// the toggle can then show the stored choice without a hydration mismatch.
const subscribeNever = () => () => {};

export function ThemeToggle() {
  const { colorScheme: stored, setColorScheme } = useMantineColorScheme();
  // Mantine reads localStorage during the first client render, but the server
  // cannot, so a person who picked light or dark would hydrate against HTML
  // that says "System". Until mounted, show what the server showed.
  const mounted = useSyncExternalStore(subscribeNever, () => true, () => false);
  const colorScheme = mounted ? stored : 'auto';

  return (
    <Tooltip label="Theme: light, system or dark" position="bottom">
      <Button.Group variant="segmented">
        {THEME_OPTIONS.map((option) => (
          <Button
            key={option.value}
            variant={colorScheme === option.value ? 'light' : 'default'}
            color={colorScheme === option.value ? 'blue' : 'gray'}
            size="compact-sm"
            aria-label={option.label}
            aria-pressed={colorScheme === option.value}
            onClick={() => setColorScheme(option.value)}
          >
            {option.icon}
          </Button>
        ))}
      </Button.Group>
    </Tooltip>
  );
}
