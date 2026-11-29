import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

/**
 * card:
 *   protects: the third layer of off switch in docs/DEVTOOLS.md. Only src/dev,
 *     app/dev and app/api/dev import development tools, so retiring them is a
 *     delete of three folders (acceptance criterion 21)
 *   fails_when: the lint rule is removed or narrowed so that a file outside
 *     those folders can import src/dev and still lint clean, or the rule is
 *     widened so dev code cannot import its own modules
 *   no_claim: does not prove the folders are actually deletable; that is checked
 *     by inspection, and this rule is what keeps it true
 */

const RULE = 'import/no-restricted-paths';

async function lint(filePath: string, code: string): Promise<readonly string[]> {
  const eslint = new ESLint();
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).map((message) => message.ruleId ?? 'fatal');
}

describe('dev isolation lint rule', () => {
  it('fails a file outside the dev folders that imports from src/dev', async () => {
    const rules = await lint(
      'src/server/dev-isolation-probe.ts',
      "import { isLocalHost } from '@/dev/guard';\nexport const probe = isLocalHost;\n",
    );
    expect(rules).toContain(RULE);
  }, 20000);

  it('fails a relative import too, not only the @/ alias', async () => {
    const rules = await lint(
      'src/server/dev-isolation-probe.ts',
      "import { isLocalHost } from '../dev/guard';\nexport const probe = isLocalHost;\n",
    );
    expect(rules).toContain(RULE);
  });

  it('allows dev code to import its own modules', async () => {
    const rules = await lint(
      'src/dev/dev-isolation-probe.ts',
      "import { isLocalHost } from '@/dev/guard';\nexport const probe = isLocalHost;\n",
    );
    expect(rules).not.toContain(RULE);
  });

  it('allows a dev route to import the dev folder', async () => {
    const rules = await lint(
      'app/api/dev/probe/route.ts',
      "import { isLocalHost } from '@/dev/guard';\nexport const probe = isLocalHost;\n",
    );
    expect(rules).not.toContain(RULE);
  });
});
