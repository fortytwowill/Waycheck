# The Risk Score counts only what the Traveller texts

The Risk Score is the sum of one weight per answer the Traveller sends: sleep, physical and mental condition, weather along the route, road conditions, driving in the dark, phone coverage, and a declared Journey over four hours. The weights are in `SPEC.md` Risk Score and `src/server/domain/risk-score.ts`; the default threshold is 5, so green is 0 to 3, yellow 4 to 5 and red 6 to 16.

The Traveller is asked, one question at a time and with reply instructions, to check the things the outside sources cover: the forecast for the worst weather along the route, 511 or DriveBC for the roads, and sunrise and sunset for the dark. Weather, Road Conditions, daylight and driving time from the outside sources are fetched once, by the `sources.check` job when a declaration completes, and stored in `source_check` for audit. They are never added to the score.

A Monitor or Approver compares the two in the risk evaluation dialog, opened from the icon beside a Traveller's name on the Live Board. Each row shows what the Traveller said, the points it earned, and what the sources said, with a flag where they disagree.

## Why

- A score that mixes a person's answers with a source's guess cannot be explained to the person. When a source is down, wrong or slow the number moves for a reason nobody texted, and `SPEC.md` Reliability 9 had to invent "unverified" points to cover it. Counting only answers removes that case: a failing source is recorded as failed and changes nothing.
- Each answer is weighted on its own, so snow on snowy roads (4) stays yellow and ice on icy roads (6) is red. One point per rule could not tell them apart.
- The sources are still worth keeping. When a Traveller answers "clear" and the sources report snow, the Monitor should see both, and the record should show what was known at declaration time.

## Consequences

- This amends `0008-declared-weather-answer-set.md`: the weather answers are now weighted (clear 0; rain, wind, other 1; snow, fog or smoke 2; ice 3) and `7 other` takes a few words, kept in `journey.declared_weather_note`. The road answers follow the same rule with `6 other`.
- It supersedes `SPEC.md` Reliability 9's rule that a failing weather or Road Conditions source is a hazard worth one point.
- `journey.fetched_weather` and `journey.weather_verified` are dropped, and scores computed under the old rules are cleared: they lacked the two new answers and counted unverified sources, so the Live Board shows "—" for them.
- The source check runs once and is never retried on a schedule. Current weather at the start and destination is the weather at that moment, and road events count when they lie within 25 km of the straight line between the places. Both are known simplifications, recorded in the code with the upgrade path.
- Approvers may open the Live Board, read-only, to reach the evaluation.
