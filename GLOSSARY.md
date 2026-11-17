# Waycheck

Journey management for companies whose employees travel by road. A Traveller declares a Journey, checks in at a set frequency while on the road, and the company escalates when a Check-in is missed or Arrival is not reported.

## Language

**Journey**:
One road trip by one Traveller from a starting point to a destination, inside one Daylight Window. A multi-day trip is one new Journey per day.
_Avoid_: Trip, travel

**Traveller**:
The employee making the Journey and sending Check-ins.
_Avoid_: Employee, driver, user

**Enrolment**:
How a person becomes a Traveller, Monitor or Approver: an Admin invites them by number or email, they fill in their details (a Traveller adds an emergency contact; a Monitor or Approver accepts the role's duties), and an Admin approves. Only approved Travellers can declare a Journey. Approving a Monitor or Approver adds them to the bottom of their list and gives them a Console login.
_Avoid_: Sign-up, registration

**Monitor**:
The person at the top of the company's Monitor list, who is notified when a Check-in or Arrival is missed, or an Incident is reported, and who then calls the Traveller. Set in company configuration by moving someone to the top.
_Avoid_: Manager, supervisor, contact point

**Route**:
One of the road options returned for a Journey, with its estimated duration. The Traveller confirms exactly one before departure.
_Avoid_: Path, itinerary

**Estimated Duration**:
The Route's driving time plus a Break Allowance, used to derive the expected arrival time and Check-in Frequency.
_Avoid_: ETA, trip time

**Break Allowance**:
Time added to a Route's driving time for fuel, meals and rest.
_Avoid_: Buffer, padding

**Check-in**:
A Traveller's confirmation, due at the Check-in Frequency, that they are safe and still on the road. Sent by SMS reply, or by keypress on a Voice Confirmation.
_Avoid_: Ping, heartbeat, status update

**Check-in Frequency**:
How often a Check-in is due during a Journey, derived from Estimated Duration and Risk Score using a company-configured table.
_Avoid_: Cadence, interval

**Voice Confirmation**:
An automated call to the Traveller, placed when an SMS Check-in is not received in time, asking for a keypress.
_Avoid_: Robocall, escalation call

**Arrival**:
The Traveller's answer YES to the Arrival Confirmation, or the Monitor closing the Journey with a written reason.
_Avoid_: Completion, finish

**Daylight Window**:
The span between sunrise and sunset, looked up by API for the starting point and destination and shown to the Traveller. A Journey must fit inside it unless an Approver approves.
_Avoid_: Daytime, sun hours

**Declared Weather**:
The Traveller's own answer about driving conditions, given during declaration as one number from a fixed set of seven: 1 clear, 2 rain, 3 snow, 4 fog or smoke, 5 ice or freezing rain, 6 strong wind, 7 other hazard. Answer 1 is not a hazard; 2 to 7 are. Separate from Fetched Weather, the reading from the Company's weather source for the same Journey.
_Avoid_: Conditions, forecast, cloudy

**Risk Score**:
A number computed from the Traveller's own answers only: sleep, physical and mental condition, weather along the route, road conditions, driving in the dark, phone coverage and the Journey's length. Outside sources are stored for audit and never add points. Above the company threshold, the Journey needs Approval.
_Avoid_: Rating, risk level

**Approval**:
Sign-off by an Approver. Required when the Risk Score is above threshold, when any part of the Journey is outside the Daylight Window, or when phone coverage is not full.
_Avoid_: Authorization, permission

**Approver**:
The senior person (for example a VP) designated in company configuration to grant Approval.
_Avoid_: Authorizer, VP

**Incident**:
An unplanned event the Traveller reports during a Journey (breakdown, road closure, accident, sudden weather change). The Monitor contacts the Traveller to investigate.
_Avoid_: Emergency, problem, alert

**Flagged Check-in**:
A Check-in that went unanswered through the Voice Confirmation. It stays flagged until the Traveller confirms or the Monitor closes it with a written description of the call.
_Avoid_: Missed ping, alarm

**Arrival Confirmation**:
The system's question to the Traveller at the expected arrival time, "Have you arrived?", answered YES or NO by text or voice. NO makes the Monitor call.
_Avoid_: Arrival check, arrival ping

**Arrival Extension**:
A new expected arrival time set by the Monitor from the Console after calling the Traveller, with a written justification. It applies at once. Needs Approval when it raises the Risk Score above the threshold; an Approver is asked by text and a denial alerts the Monitor.
_Avoid_: Delay, postponement

**Fallback**:
A person below the top of the Monitor or Approver list, tried in order when the person above does not respond. A Fallback is not a role of its own: it is a person enrolled with the `monitor` (or `approver`) role plus a row in the `fallback` list that gives their position. Position 1 is the Monitor (or Approver) themselves, which is why `bun run seed` enrols Morgan at 1 and Frankie at 2.
_Avoid_: Backup, deputy

**Company**:
An organisation using Waycheck, with its own Travellers, Monitor, Approver, Fallbacks, settings and service credentials, fully separate from every other Company.
_Avoid_: Tenant, account, organisation

**Road Conditions**:
Official reports of closures and hazards along a Route, fetched from regional sources such as 511 Alberta and DriveBC.
_Avoid_: Traffic, road status

**Report**:
A summary of a Company's finished Journeys, Check-ins, Flagged Check-ins, Arrival Extensions and Approvals over a period the user chooses, with a timeline per Journey and a download as an Excel workbook.
_Avoid_: Export, log, dashboard

**Undelivered Alert**:
A Monitor or Approver alert whose texts, calls and Fallbacks all failed to reach anyone.
_Avoid_: Failed alert, lost message

**Watchdog**:
An independent process that detects stalled timers or an unhealthy system and raises its own alarm through channels the job queue does not use.
_Avoid_: Health check, monitor process

**Degraded Mode**:
The state in which the Watchdog has found Waycheck unhealthy and has told Travellers, Monitors and Admins that monitoring is interrupted.
_Avoid_: Outage, downtime

**Live Board**:
The console page listing every Journey underway with its Check-in status and system health, a countdown to the Watchdog's next check, and, for each Traveller, a risk evaluation: their answers beside what the outside sources said.
_Avoid_: Dashboard, tracker
