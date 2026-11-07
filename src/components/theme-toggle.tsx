'use client';

import { Button, Tooltip } from '@mantine/core';
import { IconDeviceLaptop, IconMoon, IconSun } from '@tabler/icons-react';
import { useMantineColorScheme, type MantineColorScheme } from '@mantine/core';
import type { ReactNode } from 'react';

/**
 * The light / system / dark toggle, in the iCTRL and Grapplr pattern: a small
 * segmented control that persists the choice through Mantine's color scheme
 * manager (localStorage), with "system" following the device setting.
 */

const OPTIONS: ReadonlyArray<{
  value: MantineColorScheme;
  label: string;
  icon: ReactNode;
}> = [
  { value: 'light', label: 'Light', icon: <IconSun size={14} /> },
  { value: 'auto', label: 'System', icon: <IconDeviceLaptop size={14} /> },
  { value: 'dark', label: 'Dark', icon: <IconMoon size={14} /> },
];

export function ThemeToggle() {
  const { colorScheme, setColorScheme } = useMantineColorScheme();

  return (
    <Tooltip label="Theme: light, system or dark" position="bottom">
      <Button.Group variant="segmented">
        {OPTIONS.map((option) => (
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
