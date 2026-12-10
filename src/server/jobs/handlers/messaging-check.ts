import { saveMessagingHealth } from '../../db/repo/messaging-health';
import { listAdminEmails } from '../../db/repo/console-member';
import { findCompanyById, listCompanies } from '../../db/repo/person';
import type { Company } from '../../db/schema';
import type { Deps } from '../../deps';
import { messagingDownEmail, messagingRestoredEmail, type EmailBody } from '../../domain/messages';
import { assessMessaging } from '../../domain/messaging-health';
import { sendToAll } from '../../mail/send-to-all';
import { QUEUE_PAYLOADS } from '../queues';

/**
 * The messaging health check: asks the provider whether each Company can still
 * send, stores the verdict, and mails the Company's Admins only when the verdict
 * changes. A failing check is what makes START refuse (`journey-flow.ts`), so a
 * Journey is never started for a Company that could not be alerted.
 */

export async function runMessagingCheck(deps: Deps, payload: unknown): Promise<void> {
  const { companyId } = QUEUE_PAYLOADS['messaging.check'].parse(payload);
  for (const company of await companiesToCheck(deps, companyId)) {
    await checkCompany(deps, company);
  }
}

async function companiesToCheck(
  deps: Deps,
  companyId: string | undefined,
): Promise<readonly Company[]> {
  if (companyId === undefined) return listCompanies(deps.db);
  const company = await findCompanyById(deps.db, companyId);
  return company ? [company] : [];
}

async function checkCompany(deps: Deps, company: Company): Promise<void> {
  const probe = await deps.gateway.probe({ companyId: company.id, from: company.smsNumber });
  const { previous, current } = await saveMessagingHealth(
    deps.db,
    company.id,
    assessMessaging(probe),
    deps.clock.now(),
  );

  if (!current.ok && (!previous || previous.ok)) {
    deps.log.error('messaging health check failed: Journeys cannot start for this Company', {
      companyId: company.id,
      detail: current.detail,
    });
    await mailAdmins(
      deps,
      company.id,
      messagingDownEmail({ companyName: company.name, detail: current.detail }),
    );
  } else if (current.ok && previous && !previous.ok) {
    await mailAdmins(
      deps,
      company.id,
      messagingRestoredEmail({
        companyName: company.name,
        since: previous.failingSince ?? current.checkedAt,
      }),
    );
  }
}

async function mailAdmins(deps: Deps, companyId: string, email: EmailBody): Promise<void> {
  const recipients = await listAdminEmails(deps.db, companyId);
  if (recipients.length === 0) {
    deps.log.error('messaging health alert has no Admin to email', { companyId });
    return;
  }
  await sendToAll(deps, recipients, email, 'messaging health', { companyId });
}
