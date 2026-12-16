// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const tokensFile = join(root, 'src/styles/tokens.css');

type Theme = 'light' | 'dark';

/** The colour tokens of tokens.css: one `light-dark(#light, #dark)` pair each. */
function colourTokens(): Map<string, Record<Theme, string>> {
  const pairs = readFileSync(tokensFile, 'utf8').matchAll(
    /--([a-z-]+):\s*light-dark\(\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s*\)/g,
  );
  return new Map([...pairs].map(([, name = '', light = '', dark = '']) => [name, { light, dark }]));
}

/** Relative luminance of an sRGB colour (WCAG 2.2). */
function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05);
}

const GROUNDS = ['paper', 'surface', 'surface-sunken'];
const WASHES = ['accent-wash', 'allow-wash', 'deny-wash', 'warn-wash'];

/** Every pair that carries text somewhere in the app: [text, ground]. */
const TEXT_PAIRS: readonly (readonly [string, string])[] = [
  ...['ink', 'ink-soft', 'ink-faint'].flatMap((ink) =>
    [...GROUNDS, ...WASHES].map((ground) => [ink, ground] as const),
  ),
  ...['accent', 'allow', 'deny', 'warn'].flatMap((colour) =>
    GROUNDS.map((ground) => [colour, ground] as const),
  ),
  ['accent', 'accent-wash'],
  ['allow', 'allow-wash'],
  ['deny', 'deny-wash'],
  ['warn', 'warn-wash'],
  ['accent-ink', 'accent'],
  // The primary button on hover, and the danger button, invert ink and paper.
  ['paper', 'ink'],
  ['surface', 'deny'],
];

/** Pairs that carry meaning without text (a control's border, a hollow waypoint, a mark): [mark, ground]. */
const MARK_PAIRS: readonly (readonly [string, string])[] = [
  ...['line-strong', 'accent', 'allow', 'deny', 'warn'].flatMap((mark) =>
    GROUNDS.map((ground) => [mark, ground] as const),
  ),
];

describe('the colour tokens', () => {
  const tokens = colourTokens();
  const ratio = (theme: Theme, [front, back]: readonly [string, string]) => {
    const a = tokens.get(front)?.[theme];
    const b = tokens.get(back)?.[theme];
    if (a === undefined || b === undefined) {
      throw new Error(`tokens.css has no colour pair for --${a === undefined ? front : back}`);
    }
    return contrast(a, b);
  };

  it('are all defined for both themes', () => {
    expect([...tokens.keys()].sort()).toEqual(
      [
        ...GROUNDS,
        ...WASHES,
        'ink',
        'ink-soft',
        'ink-faint',
        'line',
        'line-strong',
        'accent',
        'accent-ink',
        'allow',
        'deny',
        'warn',
      ].sort(),
    );
  });

  it.each(['light', 'dark'] as const)('give text at least 4.5:1 in the %s theme (WCAG AA)', (theme) => {
    const failing = TEXT_PAIRS.map((pair) => ({ pair: pair.join(' on '), ratio: ratio(theme, pair) })).filter(
      (entry) => entry.ratio < 4.5,
    );
    expect(failing).toEqual([]);
  });

  it.each(['light', 'dark'] as const)(
    'give meaningful marks and borders at least 3:1 in the %s theme',
    (theme) => {
      const failing = MARK_PAIRS.map((pair) => ({
        pair: pair.join(' on '),
        ratio: ratio(theme, pair),
      })).filter((entry) => entry.ratio < 3);
      expect(failing).toEqual([]);
    },
  );

  it('match the values written in DESIGN.md', () => {
    const design = readFileSync(join(root, 'DESIGN.md'), 'utf8').toLowerCase();
    const missing = [...tokens].flatMap(([name, pair]) =>
      [pair.light, pair.dark]
        .filter((value) => !design.includes(value))
        .map((value) => `--${name}: ${value}`),
    );
    expect(missing).toEqual([]);
  });
});

function cssFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return cssFiles(path);
    }
    return entry.name.endsWith('.css') ? [path] : [];
  });
}

const LITERAL =
  /#[0-9a-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab)\(|(?<![\w.-])\d*\.?\d+(?:px|rem|em|ms|s|vh|vw|dvh|ch|pt)\b/i;

describe('component CSS', () => {
  it('holds no literal colour, size or duration: tokens only', () => {
    const files = [...cssFiles(join(root, 'src')), ...cssFiles(join(root, 'preview'))].filter(
      (file) => file !== tokensFile,
    );
    expect(files.length).toBeGreaterThan(20);
    const offences = files.flatMap((file) =>
      readFileSync(file, 'utf8')
        .replaceAll(/\/\*[\s\S]*?\*\//g, (comment) => comment.replaceAll(/[^\n]/g, ' '))
        .split('\n')
        .flatMap((line, index) => {
          // A media or container condition cannot read a custom property; an import names a package.
          const checked = /^\s*@(?:media|container|import)\b/.test(line) ? '' : line;
          return LITERAL.test(checked) ? [`${relative(root, file)}:${index + 1}: ${line.trim()}`] : [];
        }),
    );
    expect(offences).toEqual([]);
  });
});
