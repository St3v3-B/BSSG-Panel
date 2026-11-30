/** English texts of the size input (RAM, swap, disk in GB or MB). `size-units-nl.ts` must match. */
export const sizeUnitsEn = {
  unitGroup: (field: string) => `Unit for ${field}`,
  gbLong: "gigabytes",
  mbLong: "megabytes",
  max: (v: string) => `max ${v}`,
  min: (v: string) => `min ${v}`,
  range: (min: string, max: string) => `${min} to ${max}`,
  exact: (mb: string) => `= ${mb} MB`,
  unlimited: "unlimited",
  none: "none",
};
