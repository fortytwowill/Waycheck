import { Card, createTheme } from '@mantine/core';
import surfaces from './components/ui/surfaces.module.css';

/**
 * Copied from the iCTRL theme per docs/FRONTEND.md. The code is unchanged; the
 * comments are rewritten for Waycheck, since the originals described that
 * project's history and its item codes.
 *
 * The mono family is not decoration: phone numbers and times are compared by
 * eye across rows on the Live Board, and even character widths are what make
 * that possible.
 */
const FONT_SANS = '"Outfit", system-ui, -apple-system, "Segoe UI", sans-serif';
const FONT_MONO = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

/**
 * The brand gradient, kept exactly as iCTRL defines it.
 * Use with <Text variant="gradient" gradient={BRAND_GRADIENT}>.
 */
export const BRAND_GRADIENT = {
  from: 'hsl(208, 90%, 52%)',
  to: 'hsl(28, 92%, 54%)',
  deg: 105,
};

export const theme = createTheme({
  primaryColor: 'blue',
  fontFamily: FONT_SANS,
  fontFamilyMonospace: FONT_MONO,
  headings: {
    fontFamily: FONT_SANS,
    fontWeight: '600',
  },
  components: {
    Button: {
      defaultProps: {
        radius: 'md',
      },
    },
    Card: Card.extend({
      defaultProps: {
        radius: 'md',
        withBorder: true,
      },
      // variant="glass" has one definition, here, so the treatment themes with
      // the rest of the app and can be retired in one edit.
      classNames: (_theme, props: { variant?: string }) =>
        props.variant === 'glass' ? { root: surfaces.glass } : {},
    }),
    TextInput: {
      defaultProps: {
        radius: 'md',
      },
    },
    Select: {
      defaultProps: {
        radius: 'md',
      },
    },
  },
});
