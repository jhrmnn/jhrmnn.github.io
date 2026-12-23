// POST /inbox. Verifies the HTTP signature, ignores activities it has seen
// before, and handles the few that change state:
//
//   Follow (of us)        -> store the follower, reply with Accept; the next
//                            sync sends the posts if the server is new
//   Undo (of a Follow)    -> remove the follower
//   Delete (of an actor)  -> remove the follower
//
// Everything else (likes, boosts, replies) is acknowledged and ignored.

import { deliverDue, queue } from './delivery';
import { VerifyError, fetchDocument, verifyRequest } from './httpsig';
import { AS_CONTEXT, Env, Json, getSelf, idOf } from './types';

const MAX_BODY_BYTES = 1 << 20;

function accepted(): Response {
  return new Response(null, { status: 202 });
}

async function isGone(env: Env, actor: string): Promise<boolean> {
  try {
    await fetchDocument(env, actor);
    return false;
  } catch (e) {
    return e instanceof VerifyError && e.gone;
  }
}

export async function inbox(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) {
    return new Response('Payload Too Large', { status: 413 });
  }
  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) return new Response('Payload Too Large', { status: 413 });

  let activity: Json;
  try {
    activity = JSON.parse(body);
    if (!activity || typeof activity !== 'object') throw new Error();
  } catch {
    return new Response('Bad Request', { status: 400 });
  }
  const actorId = idOf(activity.actor);

  let signer: string;
  let signerDoc: Json;
  try {
    ({ actor: signer, doc: signerDoc } = await verifyRequest(env, request, body));
  } catch (e) {
    // A deleted account can't sign its own Delete verifiably: its key document
    // is gone. If the actor's own server confirms the account is gone (404/410
    // on the actor id itself, not on whatever keyId the request names), that's
    // proof enough to forget the follower.
    if (e instanceof VerifyError && activity.type === 'Delete' && actorId
        && idOf(activity.object) === actorId && (await isGone(env, actorId))) {
      await env.DB.prepare('DELETE FROM followers WHERE actor = ?1').bind(actorId).run();
      return accepted();
    }
    console.log(`inbox: rejected ${activity.type} from ${actorId}: ${(e as Error).message}`);
    return new Response('Unauthorized', { status: 401 });
  }

  // Only the actor itself may send its activities (no relayed/forwarded ones).
  if (actorId !== signer) {
    console.log(`inbox: ${activity.type} for ${actorId} signed by ${signer}`);
    return new Response('Actor does not match signature', { status: 401 });
  }

  const now = Date.now();
  if (typeof activity.id === 'string') {
    const fresh = await env.DB.prepare('INSERT OR IGNORE INTO seen (id, at) VALUES (?1, ?2)')
      .bind(activity.id, now).run();
    if (fresh.meta.changes === 0) return accepted();
  }

  const self = await getSelf(env);
  switch (activity.type) {
    case 'Follow': {
      if (idOf(activity.object) !== self.actor) return accepted();
      const personal = signerDoc.inbox;
      const target = signerDoc.endpoints?.sharedInbox ?? personal;
      if (typeof target !== 'string' || !target.startsWith('https://')
          || typeof personal !== 'string' || !personal.startsWith('https://')) {
        return new Response('Follower has no https inbox', { status: 422 });
      }
      const accept = {
        '@context': AS_CONTEXT,
        id: `${self.actor}#accepts/${crypto.randomUUID()}`,
        type: 'Accept',
        actor: self.actor,
        object: activity,
      };
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO followers (actor, inbox, since) VALUES (?1, ?2, ?3)
           ON CONFLICT (actor) DO UPDATE SET inbox = ?2`,
        ).bind(signer, target, now),
        ...queue(env, [accept], [{ activity: accept.id, inbox: personal }], now),
      ]);
      ctx.waitUntil(deliverDue(env));
      console.log(`inbox: ${signer} follows`);
      return accepted();
    }

    case 'Undo': {
      const inner = activity.object;
      const innerType = typeof inner === 'object' ? inner?.type : undefined;
      if (innerType === 'Follow' || innerType === undefined) {
        await env.DB.prepare('DELETE FROM followers WHERE actor = ?1').bind(signer).run();
        console.log(`inbox: ${signer} unfollows`);
      }
      return accepted();
    }

    case 'Delete': {
      if (idOf(activity.object) === signer) {
        await env.DB.prepare('DELETE FROM followers WHERE actor = ?1').bind(signer).run();
      }
      return accepted();
    }

    default:
      return accepted();
  }
}
