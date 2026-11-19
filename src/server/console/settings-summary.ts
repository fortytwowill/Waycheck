import type { CompanyCredential } from '../db/schema';

/** What Settings may say about saved secrets: that they exist, never what they are. */

export function sourcesSummary(row: CompanyCredential | undefined) {
  return {
    googleMaps: Boolean(row?.googleMapsKeyEncrypted),
    roadAlberta: Boolean(row?.roadAlbertaKeyEncrypted),
    roadSaskatchewan: Boolean(row?.roadSaskatchewanKeyEncrypted),
    roadManitoba: Boolean(row?.roadManitobaKeyEncrypted),
    roadBcEnabled: row?.roadBcEnabled ?? false,
  };
}

export function emailSummary(row: CompanyCredential | undefined) {
  return {
    configured: Boolean(row?.resendApiKeyEncrypted && row.resendFrom),
    from: row?.resendFrom ?? null,
  };
}

export function sentrySummary(row: CompanyCredential | undefined) {
  return {
    configured: Boolean(row?.sentryDsnEncrypted),
  };
}
