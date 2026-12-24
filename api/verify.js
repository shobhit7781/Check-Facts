// POST { claim, context?, about? }
//   -> { verdict, explanation, correctFact, caveat, sources: [{ url, title, quote, stance, confirmed }] }
import { checkClaim } from './_check.js';
import { optionalText, requireText, route } from './_groq.js';

export const config = { maxDuration: 60 };

export default route(3, (body) => checkClaim({
  claim: requireText(body.claim, 'claim', 500),
  context: optionalText(body.context, 'context', 1000),
  about: optionalText(body.about, 'about', 800),
}));
