import {
  mountOriginmanReference,
  originmanReferenceRedirect,
} from './originman-reference-workbench.mjs?v=1';

if (document.getElementById('reference-redirect-only')) {
  const destination = originmanReferenceRedirect(location.href);
  const link = document.getElementById('reference-redirect-link');
  if (link) link.href = destination;
  if (typeof window !== 'undefined' && typeof location.replace === 'function') {
    location.replace(destination);
  }
} else {
  const controller = mountOriginmanReference();
  await controller?.ready;
}
