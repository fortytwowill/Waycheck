# Resend over SMTP for transactional email

Waycheck sends email for Undelivered Alerts, the messaging health check, Degraded Mode notices to Admins and, later, console invitations. The provider is Resend, reached through its SMTP endpoint rather than its HTTP SDK, so the `Mailer` interface in `docs/DEVTOOLS.md` stays as it is: Mailpit in development and Resend in production through the same four settings. No dependency is added and no code changes when the provider does.

The Resend credential is held by the platform operator in the environment, not per Company. This narrows `0001-companies-supply-their-own-service-keys.md` rather than reversing it. That decision stands for the services carrying a Company's own traffic and cost: Twilio, Google Maps, weather and Road Conditions. Email is different. An Undelivered Alert exists for the case where a Company's own messaging has already failed, so sending it through a credential that same Company supplied would fail in exactly the case it is needed. The volume is alerts, not traffic, so the operator can carry the cost.

A Company still chooses where its email goes: the operator email address under Reliability in `SPEC.md` is per Company. A Company-supplied sending domain is possible later and is not decided here.
