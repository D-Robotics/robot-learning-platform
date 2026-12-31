import {
  mountOriginmanReference,
  originmanReferenceRedirect,
  renderReferenceWorker,
  sortedReferenceWorkers,
} from './originman-reference-workbench.mjs?v=9';

window.OriginmanReferenceWorkbench = {
  mount: mountOriginmanReference,
  renderWorker: renderReferenceWorker,
  sortedWorkers: sortedReferenceWorkers,
  redirectUrl: originmanReferenceRedirect,
};

if (typeof window.__rdkOnOriginmanReferenceReady === 'function') {
  window.__rdkOnOriginmanReferenceReady(window.OriginmanReferenceWorkbench);
}
window.dispatchEvent(new CustomEvent('rdk:originman-reference-ready'));
