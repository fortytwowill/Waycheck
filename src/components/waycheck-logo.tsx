/**
 * Waycheck's logo as inline SVG. Static: the app plays no autoplaying motion.
 *
 * Source of truth: `app/icon.png` (the same picture, lossless, at `public/icon.webp`). The
 * logo exists only as that picture, so these shapes were traced from it on its
 * own 512 x 512 pixel grid. The picture and this file must change together.
 *
 * Two things differ from the picture on purpose. The pale one-pixel fringe on
 * its two left corners is left out: it is a leftover from cutting the icon out
 * of its background. And the left road edge runs 3 px underneath the check
 * where the two touch, so no dark hairline shows between them.
 */

const NAVY = '#011034';
const WHITE = '#FEFDFD';
const ORANGE = '#FE9703';

const ROAD_EDGES =
  'M124.6 363L128.5 361.3L148 311.5L146.3 307.6L177.1 228.9L201.7 167.4L220.8 119.8C224.7 109.9 231.7 90.4 236.1 81.9C238 78.3 240.6 75.3 243.1 72.2C236.4 72.2 228.7 70.9 222.3 73.3C217.6 75 213.3 78.5 210.3 82.5C207 87.1 204.6 92.6 201.9 97.6L181.9 134.3C158.8 176.6 136.7 219.5 114.9 262.5C108.7 274.7 95.5 300.2 92.3 312.4C91.3 315.9 90.9 319.8 91.1 323.4C91.2 327.4 92.3 331.6 94.2 335.1C97.8 341.8 112.1 355.1 118.5 359.6L124.6 363Z' +
  'M273.5 72.2C276.7 76.1 279.7 80.1 281.8 84.8L292.2 111L311.3 157.8C324.6 191 338.6 224 351.4 257.3L384 225.3L327.2 121.4L312.2 94.1L306.6 83.4C305 80.8 302.6 78.2 300.2 76.3C292.4 70.5 282.6 72.2 273.5 72.2Z';

const LANE_DASHES =
  'M250.8 93A2.1 2.1 0 0 1 252.9 91.2L263.5 91.2A2.1 2.1 0 0 1 265.6 93L268.7 115.3A2.1 2.1 0 0 1 266.7 117.7L249.7 117.7A2.1 2.1 0 0 1 247.6 115.3Z' +
  'M244.6 140.4A2.4 2.4 0 0 1 247 138.3L269.3 138.3A2.4 2.4 0 0 1 271.7 140.4L276.4 176.4A2.4 2.4 0 0 1 274 179.1L242.2 179.1A2.4 2.4 0 0 1 239.8 176.3Z' +
  'M235.5 212.2A3 3 0 0 1 238.5 209.6L277.7 209.6A3 3 0 0 1 280.6 212.2L289.7 280.7A3 3 0 0 1 286.7 284.1L229.5 284.1A3 3 0 0 1 226.5 280.7Z';

const CHECK =
  'M251 369.4L220.2 339.8C213.3 333.1 198.3 317.5 191.6 312.4C188.4 309.9 184.7 307.7 180.8 306.3C169.6 302.2 157.6 303.6 146.6 307.7L124.7 363.1C134.3 364.9 143.2 363.2 151.2 365.2C156 366.4 160.5 369.2 164.5 372.3C171.1 377.4 204.8 413 212.6 421.5C217.4 426.6 235.5 446.7 239.5 449.6C243.6 452.4 249.1 453.8 254 452.7C256.7 452 259.6 450.6 261.8 448.8C266.2 445.1 273.2 435.9 277.4 431.3L304 401.3C346.1 353.4 388.8 306 430.4 257.6C436.2 250.8 475.2 207.2 476.7 204.2C478.1 201.5 478.3 198 476.5 195.5C474 191.9 468 192.3 464.1 192C458.6 191.6 453.1 190.8 447.6 190.9C431.2 191.5 421.4 200.4 410.3 211.1C356.3 263 303.7 316.3 251 369.4Z';

interface WaycheckLogoProps {
  /** `loading`: the full logo. `missing`: the check is gone and its dashed outline stands in its place. */
  readonly state: 'loading' | 'missing';
  /** Width and height in CSS pixels. */
  readonly size: number;
}

export function WaycheckLogo({ state, size }: WaycheckLogoProps) {
  return (
    <svg className="waycheck-logo" viewBox="0 0 512 512" width={size} height={size} aria-hidden="true" focusable="false">
      <rect width="512" height="512" rx="115.5" fill={NAVY} />
      <path d={ROAD_EDGES} fill={WHITE} />
      <path d={LANE_DASHES} fill={ORANGE} />
      {state === 'missing' ? (
        <path
          d={CHECK}
          fill="none"
          stroke={ORANGE}
          strokeWidth={10}
          strokeDasharray="26 16"
          strokeLinejoin="round"
        />
      ) : (
        <path d={CHECK} fill={ORANGE} />
      )}
    </svg>
  );
}
