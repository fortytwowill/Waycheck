'use client';

import { ActionIcon, Button, Group, Menu, Title, useMantineColorScheme } from '@mantine/core';
import { IconLogout, IconMenu2 } from '@tabler/icons-react';
import NextImage from 'next/image';
import Link from 'next/link';

import { SignOutButton, useSignOut } from '@/components/sign-out-button';
import { THEME_OPTIONS, ThemeToggle } from '@/components/theme-toggle';

/**
 * The Console's page header: logo, page title, links to the other pages, Sign
 * out and the theme choice. Every signed-in page uses it so the shell does not
 * change between pages.
 *
 * From Mantine's `sm` breakpoint up, the links, Sign out and the theme toggle
 * sit in a row beside the title. Below it (phones) the same things are in one
 * menu. On a touch screen every control is at least 44px, which makes that row
 * up to 441px wide, and a phone has 288 to 398px for it. A row wider than the
 * screen makes the whole page wider, and the browser then draws every dialog
 * for that wider page, with its buttons off the screen.
 *
 * Both versions are in the markup and CSS shows one of them (`visibleFrom`,
 * `hiddenFrom`), so the server and the browser render the same thing.
 *
 * The logo is next/image, not Mantine's Image: Mantine's is `width: 100%` in
 * CSS, which beats the width attribute, so inside this flex row it stretched,
 * drew the logo in the middle of a wide box and squeezed the title onto two
 * lines. `textWrap="nowrap"` keeps the title on one line at any width.
 */

export interface ConsoleLink {
  readonly href: string;
  readonly label: string;
}

interface ConsoleHeaderProps {
  readonly title: string;
  /** The other Console pages this page links to, in order. */
  readonly links: readonly ConsoleLink[];
}

export function ConsoleHeader({ title, links }: ConsoleHeaderProps) {
  return (
    <Group justify="space-between" align="center">
      <Group gap="sm" align="center" wrap="nowrap">
        <NextImage src="/icon.webp" alt="Waycheck" width={36} height={36} loading="eager" />
        <Title order={1} size="h2" textWrap="nowrap">
          {title}
        </Title>
      </Group>
      <Group gap="sm" wrap="nowrap" ml="auto" visibleFrom="sm">
        {links.map((link) => (
          <Button key={link.href} variant="light" size="compact-sm" component={Link} href={link.href}>
            {link.label}
          </Button>
        ))}
        <SignOutButton />
        <ThemeToggle />
      </Group>
      <PhoneMenu links={links} />
    </Group>
  );
}

/** The page links, the theme choice and Sign out behind one button. */
function PhoneMenu({ links }: { readonly links: readonly ConsoleLink[] }) {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const { busy, signOut } = useSignOut();

  return (
    <Menu position="bottom-end" width={200}>
      <Menu.Target>
        <ActionIcon variant="default" size="lg" ml="auto" hiddenFrom="sm" aria-label="Menu">
          <IconMenu2 size={18} />
        </ActionIcon>
      </Menu.Target>
      {/* A phone held sideways is about 360px tall, less than the seven entries: the list scrolls instead of running off the screen. */}
      <Menu.Dropdown mah="calc(100dvh - 6rem)" style={{ overflowY: 'auto' }}>
        {links.map((link) => (
          <Menu.Item key={link.href} component={Link} href={link.href}>
            {link.label}
          </Menu.Item>
        ))}
        <Menu.Divider />
        <Menu.Label>Theme</Menu.Label>
        <Menu.RadioGroup
          value={colorScheme}
          onChange={(value) => {
            const chosen = THEME_OPTIONS.find((option) => option.value === value);
            if (chosen) setColorScheme(chosen.value);
          }}
        >
          {THEME_OPTIONS.map((option) => (
            <Menu.RadioItem key={option.value} value={option.value} rightSection={option.icon}>
              {option.label}
            </Menu.RadioItem>
          ))}
        </Menu.RadioGroup>
        <Menu.Divider />
        {/* Stays open while the request is out, so the greyed entry shows the tap was taken. */}
        <Menu.Item
          leftSection={<IconLogout size={14} />}
          closeMenuOnClick={false}
          disabled={busy}
          onClick={() => void signOut()}
        >
          Sign out
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}
