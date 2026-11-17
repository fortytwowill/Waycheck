# A Company's own Resend key, for mail sent on its behalf

This amends `0009-resend-over-smtp-for-email.md`. A Company may save its own Resend API key and From address in Settings. They are used only for mail sent on that Company's behalf: a test email today, invitations later.

Three kinds of mail stay on the operator's transport, held in the environment as 0009 decided: Undelivered Alerts, Degraded Mode notices, and sign-in links.

Alerts and Degraded Mode notices stay because 0009's reason still holds. They exist for the case where a Company's own setup has already failed, and a Company's own key is part of that setup. Sign-in links stay for a different reason. A link sent through a key the Company controls lets whoever administers that key read the link, and a link is a login. The iCTRL project found exactly that: an organisation's admin could receive another account's sign-in link. A tenant-controlled key must never carry one.

The Company's key is stored the way every other Company secret is (`0001`): sealed with `WAYCHECK_CREDENTIALS_KEY`, never returned by the API, never logged. The From address is stored in the clear. It is not a secret.

Resend is reached through SMTP (`smtp.resend.com`, port 465, user `resend`, password the key), through the same `SmtpMailer` as 0009, so no dependency is added.

Enrolment invitations and welcome emails use this key when it is saved, and the operator transport otherwise.
