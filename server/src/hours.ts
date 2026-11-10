function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function toHhMm(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// start/end are "HH:MM" 24-hour strings. Returns hours as a number rounded to 2 decimals.
export function computeHours(startTime: string, endTime: string): number {
  const diff = toMinutes(endTime) - toMinutes(startTime);
  if (diff <= 0) {
    throw new Error("End time must be after start time");
  }
  return Math.round((diff / 60) * 100) / 100;
}

// Billing splits every day into three blocks - 7:00 AM-7:00 PM, 7:00 PM-12:00 AM, and
// 12:00 AM-7:00 AM. An entry spanning more than one block is split into one segment per
// block at these boundaries, so each piece can be billed to the right block.
const BILLING_BOUNDARY_MINUTES = [7 * 60, 19 * 60];

export interface TimeSegment {
  startTime: string;
  endTime: string;
  hours: number;
}

export function splitIntoBillingSegments(startTime: string, endTime: string): TimeSegment[] {
  const startMin = toMinutes(startTime);
  const endMin = toMinutes(endTime);
  if (endMin <= startMin) {
    throw new Error("End time must be after start time");
  }

  const cutPoints = BILLING_BOUNDARY_MINUTES.filter((b) => b > startMin && b < endMin).sort(
    (a, b) => a - b
  );
  const points = [startMin, ...cutPoints, endMin];

  const segments: TimeSegment[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const segStart = points[i];
    const segEnd = points[i + 1];
    segments.push({
      startTime: toHhMm(segStart),
      endTime: toHhMm(segEnd),
      hours: Math.round(((segEnd - segStart) / 60) * 100) / 100,
    });
  }
  return segments;
}
