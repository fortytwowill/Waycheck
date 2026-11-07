import { Card, Container, Stack, Text, Title } from '@mantine/core';

/**
 * Placeholder. The web console is out of scope for the thin slice; this page
 * exists so the Next.js app has a route and the Mantine provider is exercised.
 */
export default function HomePage() {
  return (
    <Container size="sm" py="xl">
      <Card variant="glass" p="lg">
        <Stack gap="xs">
          <Title order={1}>Waycheck</Title>
          <Text c="dimmed">
            Journey management by SMS for people who travel by road. There is no web console
            yet; the slice runs over text messages only.
          </Text>
        </Stack>
      </Card>
    </Container>
  );
}
