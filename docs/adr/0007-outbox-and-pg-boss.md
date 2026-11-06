# Outgoing texts go through a database outbox, run by pg-boss

A state change and the text that announces it are written in one transaction (a `pending` row in `message_log`), and a separate `message.send` job delivers it. `pg-boss` runs all jobs from the same Postgres. We chose this over sending inside the handler because a crash between "state changed" and "text sent" would lose a safety alert with no trace. We chose pg-boss over a hand-rolled jobs table to avoid owning retry and scheduling code. The cost is one extra hop per message and a dependency on pg-boss's schema.
