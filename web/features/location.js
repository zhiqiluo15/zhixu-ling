(() => {
  'use strict';
  const ui = window.ZhixuLingUI;
  if (!ui) return;
  const { request } = ui;

  let autoRequested = false;

  // Location no longer takes a sidebar tab: when enabled, fetch the system
  // location once on hello (silent; failures are non-fatal, locationContext sees none).
  ui.onHello(msg => {
    if (msg.locationEnabled !== true || autoRequested) return;
    autoRequested = true;
    void request('location.detect').catch(() => {});
  });
})();
