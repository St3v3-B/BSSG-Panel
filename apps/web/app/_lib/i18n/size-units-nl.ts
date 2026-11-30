/** Nederlandse teksten van het grootteveld (RAM, swap, schijf in GB of MB). Moet passen bij `size-units-en.ts`. */
import type { sizeUnitsEn } from "./size-units-en";

export const sizeUnitsNl: typeof sizeUnitsEn = {
  unitGroup: (field: string) => `Eenheid voor ${field}`,
  gbLong: "gigabyte",
  mbLong: "megabyte",
  max: (v: string) => `max ${v}`,
  min: (v: string) => `min ${v}`,
  range: (min: string, max: string) => `${min} tot ${max}`,
  exact: (mb: string) => `= ${mb} MB`,
  unlimited: "onbeperkt",
  none: "geen",
};
