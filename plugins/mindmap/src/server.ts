import type { Harness, Plugin } from '@harness/plugin-api';
import { type Content, type IdeaEdit, type MindMap, type NewIdea, COLORS, EMPTY, KEY, SHAPES, STATUSES, add, connect, edit, news, outline, remove } from './map.ts';

/** The map as the node last saw it (in the node's own data, so a branch goes on from what its parent saw). */
const SEEN = 'seen';

const looks = (nullable: boolean) => {
  const oneOf = (values: readonly string[], description: string) =>
    ({ enum: nullable ? [...values, null] : [...values], description: nullable ? `${description} null takes it away.` : description });
  return {
    status: oneOf(STATUSES, 'chosen: decided on. rejected: ruled out (shown struck through; better than removing it, so nobody tries it again).'),
    color: oneOf(COLORS, 'To tell kinds of ideas apart. Use sparingly.'),
    shape: oneOf(SHAPES, 'Default rounded. diamond: a question or decision; text: no box.'),
  };
};

let last: Promise<unknown> = Promise.resolve();
/** One after the other: calls a model makes at the same time would take each other's changes for someone else's. */
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = last.then(work);
  last = mine.catch(() => {});
  return mine;
}

const saw = (harness: Harness, { ideas, links }: Content) => harness.storage.update<Content>(SEEN, () => ({ ideas, links }));

/**
 * Change the project's map for a node's model. The map is the user's, so nodes aren't told when it
 * changes. This is where they find out: if it isn't as the node last saw it, nothing is changed and
 * the model gets the differences, to fit its change to them.
 */
function change(harness: Harness, by: (map: MindMap) => MindMap, answer: () => string): Promise<string> {
  return inTurn(async () => {
    const seen = await harness.storage.get<Content>(SEEN);
    let missed = null as string | null;
    const map = await harness.projectStorage.update<MindMap>(KEY, (current) => {
      const now = current ?? EMPTY;
      missed = news(seen, now);
      return missed ? now : by(now);
    });
    await saw(harness, map);
    return missed ? `Nothing was changed yet, because the mindmap is not as you last saw it. Make your change again so that it fits.\n${missed}` : answer();
  });
}

const author = ({ node }: Harness) => ({ id: node.id, title: node.title });

export default {
  tools: {
    read: {
      description: `Read the project's mindmap: the user's overview of the ideas in the whole project, in a tab next to the chat. The user and the models of all the project's conversations change it. It is an indented list with the id of each idea.
Read it when the user refers to it, or before changing it. You aren't told when it changes.`,
      input: { type: 'object', properties: {} },
      readOnly: true,
      run: (_args: unknown, harness: Harness) => inTurn(async () => {
        const map = (await harness.projectStorage.get<MindMap>(KEY)) ?? EMPTY;
        if (!harness.asked) await saw(harness, map);
        return outline(map);
      }),
    },
    add: {
      description: `Add ideas to the project's mindmap; they are laid out automatically. The map is for the user, one for the whole project: it shows them the state of the thinking at a glance, which ideas there are, how they relate, which are chosen or ruled out. It is not a place for your own notes.
Use it when the user asks for it; once they have in this conversation, keep it up to date as you go, without asking. Put ideas where they belong among those that are there, and leave the parts other conversations work on alone. Each idea is a short phrase (a few words); the reasoning stays in the chat. Start from the question or topic, with approaches under it and their objections and sub-ideas under those.
Add everything in one call: give an idea a ref to put later ones in the same call under it.`,
      input: {
        type: 'object',
        required: ['ideas'],
        properties: {
          ideas: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['text'],
              additionalProperties: false,
              properties: {
                text: { type: 'string', description: 'A short phrase.' },
                parent: { type: 'string', description: 'The id of the idea it goes under, or the ref of an earlier one in this call. Left out: it stands on its own.' },
                ref: { type: 'string', description: 'A name for this idea, for parent in the same call.' },
                ...looks(false),
              },
            },
          },
        },
      },
      async run({ ideas }: { ideas: NewIdea[] }, harness: Harness) {
        let ids: string[] = [];
        return change(harness, (map) => {
          const added = add(map, ideas.map((i) => ({ ...i, by: author(harness) })));
          ids = added.ids;
          return added.map;
        }, () => `Added:\n${ids.map((id, i) => `- [${id}] ${ideas[i].text}`).join('\n')}`);
      },
    },
    edit: {
      description: 'Change ideas on the mindmap: their text, what they are under, status, colour or shape. Leave out what stays as it is.',
      input: {
        type: 'object',
        required: ['ideas'],
        properties: {
          ideas: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['id'],
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                text: { type: 'string' },
                parent: { type: ['string', 'null'], description: 'The idea to move it under (with everything under it); null: on its own.' },
                ...looks(true),
              },
            },
          },
        },
      },
      async run({ ideas }: { ideas: IdeaEdit[] }, harness: Harness) {
        // Moved to another place in the tree, an idea is laid out there again.
        const edits = ideas.map((i) => ({ ...i, by: author(harness), ...(i.parent !== undefined && { x: null, y: null }) }));
        return change(harness, (map) => edit(map, edits), () => 'Changed.');
      },
    },
    remove: {
      description: 'Remove ideas from the mindmap, with everything under them, or links. For an idea that was ruled out, set its status to rejected instead.',
      input: {
        type: 'object',
        required: ['ids'],
        properties: { ids: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Ids of ideas (i1) or links (l2).' } },
      },
      async run({ ids }: { ids: string[] }, harness: Harness) {
        return change(harness, (map) => remove(map, ids), () => 'Removed.');
      },
    },
    connect: {
      description: 'Draw labelled arrows between ideas on the mindmap, for relations the tree does not show ("implies", "contradicts", "needs"). An arrow that is there already gets the new label.',
      input: {
        type: 'object',
        required: ['links'],
        properties: {
          links: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['from', 'to'],
              additionalProperties: false,
              properties: { from: { type: 'string' }, to: { type: 'string' }, label: { type: 'string', description: 'One to three words.' } },
            },
          },
        },
      },
      async run({ links }: { links: { from: string; to: string; label?: string }[] }, harness: Harness) {
        let ids: string[] = [];
        return change(harness, (map) => {
          const linked = connect(map, links);
          ids = linked.ids;
          return linked.map;
        }, () => `Linked: ${ids.join(', ')}.`);
      },
    },
  },
} satisfies Plugin;
