# Escalation timers live in Postgres

Every Check-in reply window, Voice Confirmation, Arrival alert and Fallback timeout is a durable scheduled job in Postgres, not an in-memory timer or a browser-side SDK. A restart must never lose a pending safety alert. Puter.js was considered and rejected: it targets browser apps with user-signed-in storage, and Waycheck needs inbound Twilio webhooks, per-Company data and an append-only audit log.
