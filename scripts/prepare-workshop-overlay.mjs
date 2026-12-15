/** Add Workshop modules to a freshly reviewed deployed route; preserve its existing engine code. */
import { createHash } from 'node:crypto';
export function patchWorkshopRoute(source, expected) {
  const hash = createHash('sha256').update(source).digest('hex');
  if (!/^[a-f0-9]{64}$/.test(expected) || hash !== expected)
    throw Error('Deployed route changed; review a fresh snapshot.');
  if (source.includes('registerSim2RealWorkshopRoutes'))
    throw Error('Workshop routes already installed.');
  const anchor = '    registerSim2RealExperimentRoutes(router,';
  if (source.split(anchor).length !== 2) throw Error('Expected one experiment registration.');
  if (
    source.indexOf('if (enforceMutationAccess(request, response, auth))') < 0 ||
    source.indexOf('if (enforceMutationAccess(request, response, auth))') > source.indexOf(anchor)
  )
    throw Error('Shared access guard must precede Workshop routes.');
  return (
    "import { registerSim2RealWorkshopRoutes } from './sim2real-workshop-routes.js';\n" +
    source.replace(
      anchor,
      '    registerSim2RealWorkshopRoutes(router, { requestOwner: (request, response) => requestOwner(request, response, auth) }, { prefix });\n' +
        anchor,
    )
  );
}
/**
 * Retired: Workshop pages now ship in every standard release
 * (scripts/deploy-sim2real-production.sh). The old overlay bundled the
 * retired workshop-page.mjs and missed workshop-entry-page.mjs and the
 * originman-reference* pages, so applying it would publish a broken
 * Workshop. Refuse instead of producing a partial bundle.
 */
export async function prepareWorkshopOverlay() {
  throw Error(
    'The Workshop overlay is retired: deploy a full release with scripts/deploy-sim2real-production.sh.',
  );
}
