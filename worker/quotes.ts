// Quotes of the notes on the Fediverse (FEP-044f,
// https://fediverse.codeberg.page/fep/fep/044f/). Servers that follow it, like
// Mastodon, only show a quote that the quoted author approved. The Notes say that
// anyone may quote them (`interactionPolicy`, activitypub.py), but each quote
// still has to be asked for:
//
//   QuoteRequest arrives     -> reply with an Accept that names an approval
//   GET /janh/quotes/<id>    -> the approval, which other servers check
//
// Approvals are stored, rather than made up when asked for, so that only quotes
// their author's server asked about have one.

import { queue } from './delivery';
import { sha256, toHex } from './keys';
import { wake } from './sender';
import { AS_CONTEXT, Env, Json, apJson, getSelf, idOf, readAsset, sameHost } from './types';

const FEP = 'https://w3id.org/fep/044f#';
const REQUEST_CONTEXT = [AS_CONTEXT, { QuoteRequest: `${FEP}QuoteRequest` }];
const APPROVAL_CONTEXT = [
  AS_CONTEXT,
  {
    gts: 'https://gotosocial.org/ns#',
    QuoteAuthorization: `${FEP}QuoteAuthorization`,
    interactingObject: { '@id': 'gts:interactingObject', '@type': '@id' },
    interactionTarget: { '@id': 'gts:interactionTarget', '@type': '@id' },
  },
];

const approvalUrl = (actor: string, id: string) => new URL(`/janh/quotes/${id}`, actor).href;

// A QuoteRequest sent by `signer` (whose actor document is `actor`; the signature
// is already checked): `object` is the post to quote, `instrument` the quote.
export async function receiveQuoteRequest(env: Env, ctx: ExecutionContext, request: Json, signer: string, actor: Json): Promise<void> {
  const note = idOf(request.object);
  const quote = idOf(request.instrument);
  if (!note || !sameHost(request.id, signer) || !sameHost(quote, signer) || !sameHost(actor.inbox, signer)) return;
  const author = idOf(request.instrument.attributedTo);
  if (author && author !== signer) return;
  const feed = await readAsset(env, '/feed.json');
  if (!feed?.items?.some((r: Json) => r._activitypub?.note === note)) return;

  const self = await getSelf(env);
  const now = Date.now();
  // The same for the same quote, however often it's asked for.
  const id = toHex(await sha256(`${quote} ${note}`)).slice(0, 32);
  const accept = {
    '@context': REQUEST_CONTEXT,
    id: `${self.actor}#quotes/${crypto.randomUUID()}`,
    type: 'Accept',
    actor: self.actor,
    to: signer,
    object: { id: request.id, type: 'QuoteRequest', actor: signer, object: note, instrument: quote },
    result: approvalUrl(self.actor, id),
  };
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO quotes (id, quote, note, author, at) VALUES (?1, ?2, ?3, ?4, ?5)')
      .bind(id, quote, note, signer, now),
    ...queue(env, [accept], [{ activity: accept.id, inbox: actor.inbox }], now),
  ]);
  ctx.waitUntil(wake(env));
  console.log(`quotes: ${quote} of ${note}`);
}

export async function deleteQuote(env: Env, quote: string, author: string): Promise<void> {
  await env.DB.prepare('DELETE FROM quotes WHERE quote = ?1 AND author = ?2').bind(quote, author).run();
}

// GET /janh/quotes/<id>
export async function quoteApproval(env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare('SELECT quote, note FROM quotes WHERE id = ?1').bind(id).first<{ quote: string; note: string }>();
  if (!row) return new Response('Not Found', { status: 404 });
  const { actor } = await getSelf(env);
  return apJson({
    '@context': APPROVAL_CONTEXT,
    id: approvalUrl(actor, id),
    type: 'QuoteAuthorization',
    attributedTo: actor,
    interactingObject: row.quote,
    interactionTarget: row.note,
  });
}
