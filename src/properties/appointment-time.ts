export function parseAppointmentTime(value: string): Date | null {
  const match = /^(20\d{2}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.exec(value);
  if (!match) return null;
  const day = new Date(`${match[1]}T00:00:00Z`);
  const instant = new Date(value);
  return Number.isFinite(+day) && day.toISOString().slice(0, 10) === match[1] && Number.isFinite(+instant)
    ? instant : null;
}
