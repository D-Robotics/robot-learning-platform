export function renderModelHubLink(document, runId, canShare) {
  const hubShare = document.getElementById('run-hub-share');
  if (hubShare) {
    hubShare.hidden = !canShare;
    if (!hubShare.hidden) hubShare.href = './model-hub.html?runId=' + encodeURIComponent(runId);
    else hubShare.removeAttribute('href');
  }
}
