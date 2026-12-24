import { zValidator } from '@hono/zod-validator';
import { type KnowledgeBase, type KnowledgePageContent, type Project, acceptSuggestionSchema, movePageSchema, newFolderSchema, newPageSchema, savePageSchema } from '@harness/shared';
import { Hono } from 'hono';
import type { RouteDeps } from '../app.ts';
import { EditorNotFoundError } from '../system/editor.ts';
import { HttpError, notFound } from './errors.ts';

/** A project's knowledge base: its pages, and the changes the model suggested. Mounted under /projects. */
export function knowledgeRoutes({ repo, knowledge, openInEditor }: RouteDeps) {
  const requireProject = (id: string): Project => {
    const project = repo.getProject(id);
    if (!project) throw notFound('Project');
    return project;
  };
  return new Hono()
    .get('/:projectId/knowledge', (c) => c.json<KnowledgeBase>(knowledge.overview(requireProject(c.req.param('projectId')))))

    .get('/:projectId/knowledge/page', (c) => {
      const project = requireProject(c.req.param('projectId'));
      const page = knowledge.find(project, c.req.query('path') ?? '');
      if (!page) throw notFound('Page');
      return c.json<KnowledgePageContent>(knowledge.read(project, page));
    })
    .put('/:projectId/knowledge/page', zValidator('json', savePageSchema), async (c) => {
      const { path, content, base } = c.req.valid('json');
      return c.json<KnowledgePageContent>(await knowledge.save(requireProject(c.req.param('projectId')), path, content, base));
    })
    .post('/:projectId/knowledge/page', zValidator('json', newPageSchema), async (c) => {
      const { title, folder } = c.req.valid('json');
      return c.json<KnowledgePageContent>(await knowledge.create(requireProject(c.req.param('projectId')), title, folder), 201);
    })
    .delete('/:projectId/knowledge/page', async (c) => {
      await knowledge.remove(requireProject(c.req.param('projectId')), c.req.query('path') ?? '');
      return c.json({ ok: true });
    })

    .post('/:projectId/knowledge/folder', zValidator('json', newFolderSchema), async (c) => {
      const { name, folder } = c.req.valid('json');
      return c.json({ path: await knowledge.createFolder(requireProject(c.req.param('projectId')), folder, name) }, 201);
    })
    .delete('/:projectId/knowledge/folder', async (c) => {
      await knowledge.removeFolder(requireProject(c.req.param('projectId')), c.req.query('path') ?? '');
      return c.json({ ok: true });
    })
    // Move and/or rename a page or folder; links to it are updated.
    .post('/:projectId/knowledge/move', zValidator('json', movePageSchema), async (c) => {
      const { from, ...to } = c.req.valid('json');
      return c.json({ path: await knowledge.place(requireProject(c.req.param('projectId')), from, to) });
    })

    .post('/:projectId/knowledge/suggestions/:id/accept', zValidator('json', acceptSuggestionSchema), async (c) =>
      c.json<KnowledgePageContent | null>(
        await knowledge.accept(requireProject(c.req.param('projectId')), c.req.param('id'), c.req.valid('json')),
      ))
    .post('/:projectId/knowledge/suggestions/:id/reject', async (c) => {
      await knowledge.reject(requireProject(c.req.param('projectId')), c.req.param('id'));
      return c.json({ ok: true });
    })

    // The pages are plain files: edit them in VS Code.
    .post('/:projectId/knowledge/open-in-editor', async (c) => {
      const folder = knowledge.prepareFolder(requireProject(c.req.param('projectId')));
      try {
        await openInEditor(folder);
      } catch (err) {
        throw new HttpError(err instanceof EditorNotFoundError ? 404 : 500, err instanceof Error ? err.message : 'Could not start VS Code.');
      }
      return c.json({ ok: true });
    });
}
