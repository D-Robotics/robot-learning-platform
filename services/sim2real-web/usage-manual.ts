import { readFile } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import MarkdownIt from 'markdown-it';

const REPOSITORY_DOCS = 'https://github.com/D-Robotics/robot-learning-platform/blob/main/docs/';
const IMAGE_PREFIX = 'assets/user-guide/';
const ORIGINMAN_WORKSHOP = 'https://rdkstudio.d-robotics.cc/robotics-learning/workshop.html';
// Contextual help articles served to the workbench. The default manual keeps
// its historical `/help/user-guide.json` route; panels use `/help/article.json`
// with a whitelisted doc key so no arbitrary path can be read.
const HELP_ARTICLES: Record<string, string> = {
  'user-guide': 'user-guide.md',
  'workbench-help': 'workbench-help.md',
  'start-here': 'start-here.md',
  'quick-reference': 'quick-reference.md',
  'engine-selection-guide': 'engine-selection-guide.md',
  faq: 'faq.md',
  'classroom-guide': 'classroom-guide.md',
};

export function createUsageManualRouter(
  docsRoot: string,
  publicPath: (pathname: string) => string,
) {
  const router = express.Router();
  const markdown = new MarkdownIt({ html: false });
  const renderImage = markdown.renderer.rules.image;

  markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
    const image = tokens[index];
    const source = String(image.attrGet('src') ?? '');
    if (source.startsWith(IMAGE_PREFIX)) {
      image.attrSet(
        'src',
        publicPath('/help/user-guide-images/' + source.slice(IMAGE_PREFIX.length)),
      );
    }
    image.attrSet('loading', 'lazy');
    return renderImage?.(tokens, index, options, env, renderer) ?? '';
  };
  markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
    const link = tokens[index];
    const href = String(link.attrGet('href') ?? '');
    if (href === ORIGINMAN_WORKSHOP) {
      link.attrSet('href', publicPath('/workshop.html'));
    } else if (href && !href.startsWith('#')) {
      // Whitelisted repository docs keep an in-app doc key so the manual
      // drawer can swap documents without leaving the workbench; the href
      // stays a real GitHub link for new-tab / no-JS readers.
      const docKey = href.replace(/\.md(?:#.*)?$/i, '');
      if (Object.hasOwn(HELP_ARTICLES, docKey)) link.attrSet('data-help-doc', docKey);
      link.attrSet('href', new URL(href, REPOSITORY_DOCS).href);
      link.attrSet('target', '_blank');
      link.attrSet('rel', 'noopener noreferrer');
    }
    return renderer.renderToken(tokens, index, options);
  };

  router.use('/user-guide-images', express.static(path.join(docsRoot, IMAGE_PREFIX)));
  async function renderArticle(response: express.Response, file: string) {
    response.set('Cache-Control', 'no-cache');
    try {
      const source = await readFile(path.join(docsRoot, file), 'utf8');
      // The panel header provides the document title in the workbench.
      response.json({ html: markdown.render(source.replace(/^# [^\n]+\r?\n/, '')) });
    } catch {
      response.status(503).json({ error: 'SIM2REAL_USAGE_MANUAL_UNAVAILABLE' });
    }
  }

  router.get('/user-guide.json', async (_request, response) => {
    await renderArticle(response, 'user-guide.md');
  });
  router.get('/article.json', async (request, response) => {
    const key = typeof request.query.doc === 'string' ? request.query.doc : 'user-guide';
    const file = HELP_ARTICLES[key];
    if (!file) {
      response.status(404).json({ error: 'SIM2REAL_USAGE_MANUAL_UNKNOWN' });
      return;
    }
    await renderArticle(response, file);
  });
  return router;
}
