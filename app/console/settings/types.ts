/** JSON shapes `/api/console/settings` answers with, shared by the Settings cards. */

/** One person on the Monitor or Approver list. Position 1 is the Monitor or Approver. */
export interface ListEntryJson {
  readonly personId: string;
  readonly name: string;
  readonly phone: string;
  readonly email: string | null;
  readonly position: number;
}

export type Ladder = 'monitor' | 'approver';

export type CredentialsJson =
  | { readonly configured: false }
  | {
      readonly configured: true;
      readonly twilioAccountSid: string;
      readonly twilioFromNumber: string;
      readonly updatedAt: string;
    };

export interface SourcesJson {
  readonly googleMaps: boolean;
  readonly roadAlberta: boolean;
  readonly roadSaskatchewan: boolean;
  readonly roadManitoba: boolean;
  readonly roadBcEnabled: boolean;
}

export interface EmailJson {
  readonly configured: boolean;
  readonly from: string | null;
}

export interface SentryJson {
  readonly configured: boolean;
}

export interface WatchdogJson {
  readonly intervalSec: number;
  readonly minSec: number;
  readonly maxSec: number;
  readonly editable: boolean;
}

export interface SettingsJson {
  readonly credentials: CredentialsJson;
  readonly watchdog: WatchdogJson;
  readonly sources: SourcesJson;
  readonly email: EmailJson;
  readonly sentry: SentryJson;
  readonly monitorList: readonly ListEntryJson[];
  readonly approverList: readonly ListEntryJson[];
}
