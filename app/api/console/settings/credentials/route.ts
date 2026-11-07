// Re-exported so `PUT /api/console/settings/credentials` is a valid alias of
// the Settings PUT (`SPEC.md` credentials are saved through the same gate);
// tests import the module directly as well.
export { PUT } from '../route';
