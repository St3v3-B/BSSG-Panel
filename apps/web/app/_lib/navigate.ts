/** Volledige paginanavigatie (bv. naar Discord). Als object, zodat tests hem kunnen vervangen. */
export const browserNav = {
  assign(url: string): void {
    window.location.assign(url);
  },
};
