/* Who stands behind a thing, where that is not you.
 *
 * Almost everything in Connect is yours: your key, your machine, your model.
 * A few things come from an Enclavis Account instead, and every list that
 * shows one says so in the same quiet word, in the same place, wearing the
 * same weight.
 *
 * It is deliberately small. A hosted model is a model, in the models list,
 * beside the local ones. Making the label loud would be the first step to a
 * hosted section, and a hosted section is two places to look for a model. */
export function Authority({ of }: { of?: string }) {
  if (!of) return null;
  return <span className="by" title={`Provided by ${of}`}>{of}</span>;
}
