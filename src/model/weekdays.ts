/**
 * The days of the week in the vendor's own bit order — Sunday first, at bit 0 of every weekday mask its devices
 * carry: a robot vacuum timer's `Cycle.week_bits` and a keypad code's weekday byte.
 *
 * Written out rather than derived from a locale so the mapping is the wire's and not the reader's.
 */
export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

/** A day of the week, in lower-case English. */
export type Weekday = "sunday" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday";
