import { MantineProvider } from '@mantine/core';
import { createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { NotFoundContent, type NotFoundContentProps } from '@/components/not-found-view';

/**
 * card:
 *   protects: the 404 page always names itself and offers a way home, and
 *     offers "Go back" only to someone who arrived from inside Waycheck
 *   fails_when: the heading or the link to `/` is missing, there is more than
 *     one h1, a direct visit is shown "Go back", an in-app arrival is not, or
 *     the button no longer steps the history back
 *   no_claim: no browser runs here. The markup comes from React's server
 *     renderer and the click is the button's own handler called directly, so
 *     this does not prove NotFoundView reads the browser's history correctly
 *     or that a real click reaches the handler. The browser check does.
 */

function render(props: NotFoundContentProps): string {
  return renderToStaticMarkup(
    createElement(MantineProvider, null, createElement(NotFoundContent, props)),
  );
}

interface Clickable {
  readonly children?: ReactNode;
  readonly onClick?: () => void;
}

/** The click handler of the control labelled `label`, read from the element tree. */
function clickHandlerOf(node: ReactNode, label: string): (() => void) | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = clickHandlerOf(child as ReactNode, label);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Clickable>(node)) return undefined;
  if (node.props.children === label) return node.props.onClick;
  return clickHandlerOf(node.props.children, label);
}

describe('the 404 page', () => {
  it('names itself and offers a way home, with no "Go back", on a direct visit', () => {
    const html = render({ path: '/console/nope', canGoBack: false, onGoBack: () => {} });

    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toMatch(/<h1\b[^>]*>Page not found<\/h1>/);
    expect(html).toMatch(/<a\b[^>]*href="\/"[^>]*>(?:<span[^>]*>)*Back to home/);
    expect(html).toMatch(/<code\b[^>]*>\/console\/nope<\/code>/);
    expect(html).not.toContain('Go back');
  });

  it('offers "Go back" to an arrival from inside Waycheck, and the button leaves the 404', () => {
    // Two entries, as after following a dead link from the Live Board.
    const entries = ['/console/live-board', '/console/nope'];
    let index = 1;
    const props: NotFoundContentProps = {
      path: '/console/nope',
      canGoBack: true,
      onGoBack: () => {
        index -= 1;
      },
    };

    expect(render(props)).toMatch(/<button\b[^>]*>(?:<span[^>]*>)*Go back/);

    const click = clickHandlerOf(NotFoundContent(props), 'Go back');
    expect(click).toBeDefined();
    click?.();
    expect(entries[index]).toBe('/console/live-board');
  });
});
