import {
  mountOriginmanReference,
  originmanReferenceRedirect,
} from './originman-reference-workbench.mjs?v=3';

window.OriginmanReferenceWorkbench = {
  mount: mountOriginmanReference,
  redirectUrl: originmanReferenceRedirect,
};

if (typeof window.__rdkOnOriginmanReferenceReady === 'function') {
  window.__rdkOnOriginmanReferenceReady(window.OriginmanReferenceWorkbench);
}
window.dispatchEvent(new CustomEvent('rdk:originman-reference-ready'));
