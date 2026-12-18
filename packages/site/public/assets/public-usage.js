// Public pages only. Keep the path, query string and fragment out of the counter.
(() => {
  const pages = new Map([
    ["/", "landing"],
    ["/docs", "docs"],
  ]);
  const surface = pages.get(location.pathname);
  const eligible = () =>
    location.origin === "https://gate.bitblocks.network" &&
    !location.search &&
    pages.get(location.pathname) === surface;
  if (surface && eligible()) {
    window.BitPulseUsage?.install({ app: "bitgate", surface, eligible });
  }
})();
