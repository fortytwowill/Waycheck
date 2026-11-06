# Independent Watchdog, and Journeys fail closed

A separate Watchdog process, with its own database read and its own Twilio and email path, watches the worker and tells Travellers when monitoring is down. Journeys refuse to start while a Company's messaging is failing. We chose this over trusting the job queue to report its own death, because a stalled queue looks the same as everyone being safe. The cost is a second process to deploy and operate, and a Journey can be blocked by a Company's expired Twilio credentials.
