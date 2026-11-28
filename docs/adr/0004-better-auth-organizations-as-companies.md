# Better Auth organizations are Companies

Authentication uses Better Auth with magic-link login. Each Company is one Better Auth organization, and Admin, Monitor and Approver are its roles. Tenant isolation therefore follows the same boundary as access control. Better Auth is also used in iCTRL, so the team already knows it. Swapping it later would touch every route. Waycheck manages organization and membership rows through its own enrolment code; it does not expose Better Auth's organization-management API.
